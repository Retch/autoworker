import { spawnSync } from "node:child_process";
import { expect } from "vitest";

export const cliEnv = {
  PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};

export function runCli(args: string[], { status = 0, git = false } = {}) {
  // Working-tree commands must succeed without network, writes or child processes.
  const permissions = git ? [] : ["--permission", "--allow-fs-read=*"];
  const result = spawnSync(process.execPath, [
    ...permissions, "dist/src/cli/main.js", ...args, "--output", "json", "--non-interactive",
  ], { env: cliEnv, encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  expect(result.stderr).toBe("");
  expect(result.status, result.stdout).toBe(status);
  return JSON.parse(result.stdout);
}
