import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { cp, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRequest } from "./contracts.js";
import { ACP_UID, assertTrustedDirectory, assignOwnership, type RunnerUid } from "./worktree.js";

const pinnedPackage = "--package=@opencode/cli@2.5.1";
const npmSeed = "/opt/autoworker/npm-seed";
const home = "/var/lib/opencode/home";
const managed = "/etc/opencode";

export class RunnerError extends Error {
  constructor(readonly code: string) { super(code); }
}

let cleanupUnconfirmed = false;
let policyInstalled = false;

export function assertRunnerAvailable(): void {
  if (cleanupUnconfirmed) throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
}

export function spawnUnprivileged(uid: RunnerUid, command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  assertRunnerAvailable();
  const child = spawn("/usr/bin/setpriv", [
    `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all",
    "--bounding-set=-all", "--no-new-privs", "--", command, ...args,
  ], {
    cwd, detached: true, shell: false, stdio: ["pipe", "pipe", "pipe"], env,
  }) as ChildProcessWithoutNullStreams;
  return child;
}

export async function spawnAgent(request: AgentRequest, signal: AbortSignal) {
  assertRunnerAvailable();
  const { runner, worktree } = request;
  const args = ["--yes", pinnedPackage, "--", "opencode", "acp"];
  if (runner.command !== "npx" || runner.transport !== "acp-stdio" ||
      args.length !== runner.args.length || args.some((value, i) => value !== runner.args[i])) {
    throw new RunnerError("ACP_PACKAGE_NOT_INSTALLED");
  }
  await assertTrustedDirectory(worktree.runtimePath);
  await assertTrustedDirectory(npmSeed);
  await assertTrustedDirectory(managed);
  if ((await readdir(managed)).some(name => !policyInstalled || name !== "opencode.json")) {
    throw new RunnerError("ACP_UNEXPECTED_SYSTEM_CONFIG");
  }
  const owner = await lstat(home);
  if (!owner.isDirectory() || owner.uid !== ACP_UID || owner.gid !== ACP_UID || (owner.mode & 0o7777) !== 0o700) {
    throw new RunnerError("ACP_HOME_NOT_PRIVATE");
  }
  if (worktree.path !== join(worktree.runtimePath, "checkout")) throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
  const checkout = await lstat(worktree.path);
  if (!checkout.isDirectory() || checkout.uid !== 0 || (checkout.mode & 0o7777) !== 0o1777) {
    throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
  }
  // Only the worker can replace the filtered discovery paths.
  for (const name of [".opencode", ".agents", ".claude", "opencode.json", "opencode.jsonc", ".git"]) {
    const info = await lstat(join(worktree.path, name));
    if ((!info.isFile() && !info.isDirectory()) || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new RunnerError("ACP_WORKTREE_NOT_ISOLATED");
    }
  }
  const cache = join(worktree.runtimePath, "npm-cache");
  const tmp = join(worktree.runtimePath, "tmp");
  await cp(npmSeed, cache, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  await assignOwnership(cache, ACP_UID);
  await mkdir(tmp, { mode: 0o700 });
  await assignOwnership(tmp, ACP_UID);
  // One ACP process per container. Replace its system policy on root-only writable tmpfs
  // before each launch; this layer outranks the persistent global and project configs.
  const policy = join(managed, "opencode.json");
  if (policyInstalled) await rm(policy, { force: true });
  const localTools = ["read", "glob", "grep", "skill", ...(request.mode === "code" ? ["edit", "shell"] : [])];
  await writeFile(policy, JSON.stringify({
    snapshots: false,
    update: "disable",
    formatter: false,
    lsp: false,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...localTools.map(action => ({ action, resource: "*", effect: "allow" })),
    ],
    policies: [
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      { action: "websearch.use", resource: "*", effect: "deny" },
      { action: "integration.connect", resource: "*", effect: "deny" },
      ...(request.mode === "answer" ? [
        { action: "tool.use", resource: "edit:*", effect: "deny" },
        { action: "tool.use", resource: "shell:*", effect: "deny" },
      ] : []),
    ],
  }), { flag: "wx", mode: 0o444 });
  policyInstalled = true;
  signal.throwIfAborted();
  return spawnUnprivileged(ACP_UID, "/usr/bin/npx", args, worktree.path, {
    PATH: "/usr/bin:/bin",
    HOME: home,
    USER: "autoworker-acp",
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_cache: cache,
    npm_config_offline: "true",
    npm_config_userconfig: "/dev/null",
    npm_config_globalconfig: join(managed, "npmrc"),
  });
}

function exited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcessWithoutNullStreams, milliseconds: number): Promise<boolean> {
  if (exited(child)) return true;
  const timeout = new AbortController();
  let onExit: (() => void) | undefined;
  try {
    return await Promise.race([
      new Promise<boolean>(resolve => {
        onExit = () => resolve(true);
        child.once("exit", onExit);
        if (exited(child)) resolve(true);
      }),
      delay(milliseconds, false, { signal: timeout.signal }),
    ]);
  } finally {
    timeout.abort();
    if (onExit) child.off("exit", onExit);
  }
}

function signalProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
    }
  }
}

/** Best-effort process-group cleanup; an unresponsive runner requires replacing the worker container. */
export async function stopAgent(child: ChildProcessWithoutNullStreams): Promise<void> {
  child.stdin.end();
  try {
    if (!child.pid) return;
    signalProcessGroup(child, "SIGTERM");
    await waitForExit(child, 1_000);
    signalProcessGroup(child, "SIGKILL");
    if (await waitForExit(child, 2_000)) return;
    throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
  } catch (error) {
    cleanupUnconfirmed = true;
    throw error;
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
