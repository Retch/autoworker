import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { JobWorktree } from "../runner/contracts.js";
import { RunnerError, spawnUnprivileged, stopAgent } from "../runner/process.js";
import { assignAgentOwnership } from "../runner/worktree.js";

/** Checks use the same containment as ACP but receive no credentials, including model credentials. */
export async function runCheck(
  worktree: JobWorktree, [command, ...args]: [string, ...string[]], signal: AbortSignal,
): Promise<boolean> {
  const home = join(worktree.runtimePath, "check-home");
  const tmp = join(home, "tmp");
  await mkdir(home, { mode: 0o700 });
  await mkdir(tmp, { mode: 0o700 });
  await assignAgentOwnership(home);
  signal.throwIfAborted();
  const child = spawnUnprivileged(command.includes("/") ? command : `/usr/bin/${command}`, args, worktree.path, {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    LANG: "C.UTF-8",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stdin.end();
  child.stdout.resume();
  child.stderr.resume();
  try {
    const [code] = await once(child, "exit", { signal });
    if (code === 126) throw new RunnerError("CHECK_SUPERVISOR_OR_COMMAND_UNAVAILABLE");
    return code === 0;
  } finally {
    await stopAgent(child);
  }
}
