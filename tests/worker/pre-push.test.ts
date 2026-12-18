import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { createProviderRegistry } from "../../src/providers/registry.js";
import { Worktrees } from "../../src/runner/worktree.js";
import { job, source } from "../support/fixtures.js";

it("records local non-fast-forward refusals but not successful or remotely rejected updates", async () => {
  const root = await mkdtemp(join(tmpdir(), "autoworker-push-"));
  try {
    const worktrees = new Worktrees(root, createProviderRegistry());
    const repository = { source };
    const id = job().id;
    const marker = worktrees.pushRejectionPath(repository, id);
    await mkdir(dirname(marker), { recursive: true });
    const remote = join(root, "remote.git");
    const ref = "refs/heads/autoworker/test";
    const env = {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      AUTOWORKER_PUSH_REF: ref, AUTOWORKER_PUSH_REJECTION: marker, AUTOWORKER_EXPECTED_SHA: "",
    };
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=Worker", "-c", "user.email=worker@example.test", ...args,
    ], { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "--template=", "--bare", remote);
    git("init", "--template=");
    const hook = join(root, ".git/hooks/pre-push");
    await mkdir(dirname(hook), { recursive: true });
    await copyFile(new URL("../../containers/git-hooks/pre-push", import.meta.url), hook);
    await chmod(hook, 0o755);
    git("commit", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("push", remote, `${base}:${ref}`);
    env.AUTOWORKER_EXPECTED_SHA = base;
    const candidate = git("commit-tree", "HEAD^{tree}", "-p", base, "-m", "candidate");
    const pushCandidate = () => git("push", remote, `${candidate}:${ref}`);

    const serverHook = join(remote, "hooks/pre-receive");
    await mkdir(dirname(serverHook), { recursive: true });
    await writeFile(serverHook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(pushCandidate).toThrow();
    expect(await worktrees.pushRejectedBeforeUpdate(repository, id)).toBe(false);
    await rm(serverHook);

    git("commit", "--allow-empty", "-m", "concurrent change");
    const other = git("rev-parse", "HEAD");
    git("push", remote, `${other}:${ref}`);
    expect(await worktrees.pushRejectedBeforeUpdate(repository, id)).toBe(false);
    expect(pushCandidate).toThrow();
    expect(git("--git-dir", remote, "rev-parse", ref)).toBe(other);
    expect(await worktrees.pushRejectedBeforeUpdate(repository, id)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
