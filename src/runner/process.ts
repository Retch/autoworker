import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, cp, lstat, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { makeBundle, materializeBundle } from "../skills/bundle.js";
import type { AgentRequest } from "./contracts.js";
import { ACP_GID, ACP_UID, assertTrustedDirectory, assignAgentOwnership } from "./worktree.js";

const pinnedPackage = "--package=@opencode/cli@2.5.1";
const npmSeed = "/opt/autoworker/npm-seed";
const credentialsByProvider = new Map([
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["google", "GOOGLE_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["opencode", "OPENCODE_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
]);

export class RunnerError extends Error {
  constructor(readonly code: string) { super(code); }
}

let cleanupUnconfirmed = false;

export function assertRunnerAvailable(): void {
  if (cleanupUnconfirmed) throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
}

export function spawnUnprivileged(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  assertRunnerAvailable();
  const child = spawn("/usr/local/libexec/autoworker-agent-supervisor", ["/usr/bin/setpriv",
    `--reuid=${ACP_UID}`, `--regid=${ACP_GID}`, "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all",
    "--bounding-set=-all", "--no-new-privs", "--", command, ...args,
  ], {
    cwd, detached: true, shell: false, stdio: ["pipe", "pipe", "pipe", "pipe"], env,
  }) as ChildProcessWithoutNullStreams;
  child.stdio[3]?.on("error", () => child.stdio[3]?.destroy());
  return child;
}

export async function spawnAgent(request: AgentRequest, signal: AbortSignal) {
  assertRunnerAvailable();
  const { runner, skills, worktree } = request;
  const args = ["--yes", pinnedPackage, "--", "opencode", "acp"];
  if (runner.command !== "npx" || runner.transport !== "acp-stdio" ||
      args.length !== runner.args.length || args.some((value, i) => value !== runner.args[i])) {
    throw new RunnerError("ACP_PACKAGE_NOT_INSTALLED");
  }
  const provider = request.model.split("/")[0];
  const keyName = credentialsByProvider.get(provider);
  if (!keyName) throw new RunnerError("ACP_PROVIDER_UNSUPPORTED");
  if (!request.modelApiKey) throw new RunnerError("ACP_AUTH_REQUIRED");
  await assertTrustedDirectory(worktree.runtimePath);
  await assertTrustedDirectory(npmSeed);
  try {
    await lstat("/etc/opencode");
    throw new RunnerError("ACP_UNEXPECTED_SYSTEM_CONFIG");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (worktree.path !== join(worktree.runtimePath, "checkout")) throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
  const checkout = await lstat(worktree.path);
  if (!checkout.isDirectory() || checkout.uid !== 0 || (checkout.mode & 0o7777) !== 0o1777) {
    throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
  }
  // The trusted worktree reserves discovery paths before the unprivileged user can write.
  for (const name of [".opencode", ".agents", ".claude", "opencode.json", "opencode.jsonc", ".git"]) {
    const info = await lstat(join(worktree.path, name));
    if ((!info.isFile() && !info.isDirectory()) || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
    }
  }
  const home = join(worktree.runtimePath, "home");
  const managed = join(worktree.runtimePath, "managed");
  const cwdSkills = join(managed, "skills");
  const required = join(managed, "required");
  const configHome = join(managed, "config");
  const cache = join(home, "npm-cache");
  const tmp = join(home, "tmp");
  await mkdir(home, { mode: 0o755 });
  await cp(npmSeed, cache, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  await assignAgentOwnership(cache);
  for (const directory of [tmp, join(home, "data"), join(home, "cache"), join(home, "state")]) {
    await mkdir(directory, { mode: 0o700 });
    await assignAgentOwnership(directory);
  }
  await mkdir(cwdSkills, { recursive: true, mode: 0o755 });
  await mkdir(required, { mode: 0o755 });
  await mkdir(join(configHome, "opencode"), { recursive: true, mode: 0o755 });
  await symlink(configHome, join(home, ".config"), "dir");
  const names = new Set<string>();
  for (const [directory, selected] of [[required, skills.required], [cwdSkills, skills.optional]] as const) {
    for (const skill of selected) {
      const verified = makeBundle(skill.bundle.files, skill.name);
      if (verified.sha256 !== skill.sha256 || verified.name !== skill.name ||
          verified.instructions !== skill.bundle.instructions || names.has(skill.name)) {
        throw new RunnerError("ACP_SKILL_INTEGRITY_ERROR");
      }
      names.add(skill.name);
      await materializeBundle(join(directory, skill.name), verified, true);
    }
  }
  const localTools = ["read", "glob", "grep", "skill", ...(request.mode === "code" ? ["edit", "shell"] : [])];
  await writeFile(join(configHome, "opencode", "opencode.json"), JSON.stringify({
    snapshots: false,
    update: "disable",
    formatter: false,
    lsp: false,
    skills: [cwdSkills],
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...localTools.map(action => ({ action, resource: "*", effect: "allow" })),
      { action: "external_directory", resource: `${managed}/*`, effect: "allow" },
    ],
    policies: [
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      { action: "websearch.use", resource: "*", effect: "deny" },
      { action: "integration.connect", resource: "*", effect: "deny" },
      { action: "integration.use", resource: "*", effect: "deny" },
      { action: "integration.use", resource: provider, effect: "allow" },
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: provider, effect: "allow" },
      { action: "skill.use", resource: "*", effect: "deny" },
      ...skills.optional.map(skill => ({ action: "skill.use", resource: skill.name, effect: "allow" })),
      ...(request.mode === "answer" ? [
        { action: "tool.use", resource: "edit:*", effect: "deny" },
        { action: "tool.use", resource: "shell:*", effect: "deny" },
      ] : []),
    ],
  }), { flag: "wx", mode: 0o444 });
  await chmod(managed, 0o555);
  signal.throwIfAborted();
  const subprocess = spawnUnprivileged("/usr/bin/npx", args, worktree.path, {
    PATH: "/usr/bin:/bin",
    HOME: home,
    USER: "autoworker-acp",
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_cache: cache,
    npm_config_offline: "true",
    npm_config_userconfig: "/dev/null",
    npm_config_globalconfig: join(configHome, "npmrc"),
    [keyName]: request.modelApiKey,
  });
  return { subprocess, managed, required };
}

/** The supervisor exits normally only after Linux reaps the private PID namespace. */
export async function stopAgent(child: ChildProcessWithoutNullStreams): Promise<void> {
  child.stdin.end();
  child.stdio[3]?.destroy();
  const timeout = new AbortController();
  let onExit: ((code: number | null) => void) | undefined;
  try {
    if (!child.pid) return;
    if (!child.signalCode && child.exitCode !== null && child.exitCode !== 125) return;
    if (child.signalCode || child.exitCode === 125) throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
    const exited = new Promise<boolean>(resolve => {
      onExit = code => resolve(code !== null && code !== 125);
      child.once("exit", onExit);
    });
    if (await Promise.race([exited, delay(3_000, false, { signal: timeout.signal })])) return;
    throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
  } catch (error) {
    cleanupUnconfirmed = true;
    throw error;
  } finally {
    timeout.abort();
    if (onExit) child.off("exit", onExit);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
