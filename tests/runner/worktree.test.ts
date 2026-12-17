import { createHash } from "node:crypto";
import { lstat, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { source } from "../support/fixtures.js";
import { workerGit, Worktrees } from "../../src/runner/worktree.js";

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const trustedLstat = vi.fn(async (path: Parameters<typeof actual.lstat>[0]) => {
    const stat = await actual.lstat(path);
    return new Proxy(stat, {
      get(target, property, receiver) {
        if (property === "uid") return 0;
        if (property === "mode") return (target.mode & 0o170000) | 0o700;
        return Reflect.get(target, property, receiver);
      },
    });
  });
  return { ...actual, lstat: trustedLstat, lchown: vi.fn() };
});

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: (...args: unknown[]) => execFileMock(...args) };
});

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const repository = { source };
const jobA = "00000000-0000-4000-8000-000000000001";
const jobB = "00000000-0000-4000-8000-000000000002";

let root: string;
let fetchedSha: string;
let populateCheckout: (path: string) => Promise<void>;
let listedWorktrees: Set<string>;
let fetchCalls: string[][];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "autoworker-worktrees-"));
  fetchedSha = shaA;
  populateCheckout = async () => {};
  listedWorktrees = new Set();
  fetchCalls = [];
  execFileMock.mockClear();
  vi.spyOn(process, "getuid").mockReturnValue(0);
  execFileMock.mockImplementation((
    _command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, result?: { stdout: Buffer }) => void,
  ) => {
    let stdout = Buffer.alloc(0);
    const commandIndex = args.findIndex((value, index) =>
      index > 0 && ["fetch", "rev-parse", "worktree", "check-ref-format", "update-ref"].includes(value));
    const command = args[commandIndex];
    const commandArgs = args.slice(commandIndex);
    if (command === "fetch") {
      fetchCalls.push(commandArgs);
      callback(null, { stdout });
    } else if (command === "rev-parse") {
      stdout = Buffer.from(fetchedSha);
      callback(null, { stdout });
    } else if (command === "worktree" && commandArgs[1] === "add") {
      const path = commandArgs.at(-2)!;
      void mkdir(path, { recursive: true }).then(async () => {
        await populateCheckout(path);
        listedWorktrees.add(path);
        callback(null, { stdout });
      });
      return;
    } else if (command === "worktree" && commandArgs[1] === "list") {
      stdout = Buffer.from([...listedWorktrees].map(path => `worktree ${path}\0`).join(""));
      callback(null, { stdout });
    } else if (command === "worktree" && commandArgs[1] === "remove") {
      const path = commandArgs.at(-1)!;
      listedWorktrees.delete(path);
      void rm(path, { recursive: true, force: true }).then(() => callback(null, { stdout }));
      return;
    } else {
      callback(null, { stdout });
    }
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function providerRegistry() {
  return {
    get: () => ({
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: {
          remoteUrl: "https://gitlab.example.test/project.git",
          username: "bot",
          password: "secret",
        },
      })),
    }),
  };
}

describe("Git push diagnostics", () => {
  const remoteUrl = "https://gitlab.example.test/project.git";
  const credential = { remoteUrl, username: "bot", password: "sentinel-token" };
  const denied = `fatal: unable to access '${remoteUrl}/': The requested URL returned error: 403\n`;

  async function failedGit(worktrees: Worktrees, command: string, stderr: string, code: number | null = 128) {
    const ref = "refs/heads/autoworker/test";
    const push = command === "push"
      ? { ref, expectedSha: null, rejectionPath: worktrees.pushRejectionPath(repository, jobA) }
      : undefined;
    execFileMock.mockImplementationOnce((_command, _args, _options, callback) => {
      callback(Object.assign(new Error(`Git failed: ${credential.password}`), {
        code, signal: code === null ? "SIGKILL" : null, stderr: Buffer.from(stderr),
      }));
    });
    await expect(workerGit(root, [command, "--", remoteUrl, `${shaA}:${ref}`], credential, push))
      .rejects.toEqual(new Error("Trusted Git operation failed."));
  }

  it("keeps only a private job-scoped hint across a restart and removes it with the job", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const tree = await worktrees.prepareWorktree(repository, shaA, jobA);
    await failedGit(worktrees, "push", `remote: ${credential.password}\n${denied}`);

    const hint = join(tree.runtimePath, "push-diagnostic");
    expect(await readFile(hint, "utf8")).toBe("GIT_PUSH_HTTP_403\n");
    expect((await stat(hint)).mode & 0o777).toBe(0o600);
    const restarted = new Worktrees(root, providerRegistry() as never);
    expect(await restarted.pushReportedHttp403(repository, jobA)).toBe(true);
    expect(await restarted.pushRejectedBeforeUpdate(repository, jobA)).toBe(false);
    expect(await restarted.pushReportedHttp403(repository, jobB)).toBe(false);
    expect(await restarted.pushReportedHttp403({ source: { ...source, projectId: 6 } }, jobA)).toBe(false);
    await restarted.removeJob(repository, jobA);
    expect(await restarted.pushReportedHttp403(repository, jobA)).toBe(false);
  });

  it("ignores reads, remote text, unrelated errors and interrupted pushes", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const tree = await worktrees.prepareWorktree(repository, shaA, jobA);
    await failedGit(worktrees, "fetch", denied);
    await failedGit(worktrees, "ls-remote", denied);
    await failedGit(worktrees, "push", `remote: ${denied}`);
    await failedGit(worktrees, "push", denied.replace("project.git", "other.git"));
    await failedGit(worktrees, "push", denied.replace("403", "401"));
    await failedGit(worktrees, "push", "403\n");
    await failedGit(worktrees, "push", "remote: 403\n! [remote rejected] (pre-receive hook declined)\n", 1);
    await failedGit(worktrees, "push", denied, null);
    await expect(lstat(join(tree.runtimePath, "push-diagnostic"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("tolerates invalid or inaccessible hints without replacing hook evidence", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const tree = await worktrees.prepareWorktree(repository, shaA, jobA);
    const hint = join(tree.runtimePath, "push-diagnostic");
    await writeFile(worktrees.pushRejectionPath(repository, jobA), "remote-head-changed\n");
    await writeFile(hint, "partial");
    expect(await worktrees.pushReportedHttp403(repository, jobA)).toBe(false);
    await rm(hint);
    await mkdir(hint);
    await failedGit(worktrees, "push", denied);
    expect(await worktrees.pushReportedHttp403(repository, jobA)).toBe(false);
    expect(await worktrees.pushRejectedBeforeUpdate(repository, jobA)).toBe(true);
  });
});

describe("managed Git worktrees", () => {
  it("checks out the requested target branch SHA and the exact current MR head", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const targetBase = await worktrees.fetchBase(repository, { branch: "release" });
    const target = await worktrees.prepareWorktree(repository, targetBase.sha, jobA);
    expect(fetchCalls[0].some(arg => arg.startsWith("refs/heads/release:refs/autoworker/fetch/"))).toBe(true);
    expect(target).toMatchObject({ baseSha: shaA });

    fetchedSha = shaB;
    const reviewBase = await worktrees.fetchBase(repository, { reviewIid: 13, expectedSha: shaB });
    const followUp = await worktrees.prepareWorktree(repository, reviewBase.sha, jobB);
    expect(fetchCalls[1].some(arg => arg.startsWith("refs/merge-requests/13/head:refs/autoworker/fetch/"))).toBe(true);
    expect(followUp).toMatchObject({ baseSha: shaB });
    expect(execFileMock.mock.calls.filter(([, args]) => args.includes("worktree") && args.includes("add"))
      .map(([, args]) => args.at(-1))).toEqual([shaA, shaB]);
  });

  it("exposes native skills and AGENTS.md but shields project settings and restores tracked files before diffing", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const roots = [".opencode", ".agents", ".claude"];
    const settings = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/plugins/hook.ts",
      ".opencode/agents/build.md", ".claude/settings.json", ".agents/notes.md"];
    populateCheckout = async path => {
      await writeFile(join(path, "AGENTS.md"), "Project instructions");
      for (const dir of roots) {
        const skill = join(path, dir, "skills", "review");
        await mkdir(skill, { recursive: true });
        await writeFile(join(skill, "SKILL.md"), `Review with ${dir}`);
        await writeFile(join(skill, "guide.md"), "Reference");
      }
      await mkdir(join(path, ".opencode/plugins"));
      await mkdir(join(path, ".opencode/agents"));
      for (const file of settings) await writeFile(join(path, file), `Original ${file}`);
    };

    const tree = await worktrees.prepareWorktree(repository, shaA, jobA);
    const read = (file: string) => readFile(join(tree.path, file), "utf8");
    expect(await read("AGENTS.md")).toBe("Project instructions");
    for (const dir of roots) {
      expect(await readdir(join(tree.path, dir))).toEqual(["skills"]);
      expect(await read(`${dir}/skills/review/SKILL.md`)).toBe(`Review with ${dir}`);
      expect(await read(`${dir}/skills/review/guide.md`)).toBe("Reference");
    }
    expect(JSON.parse(await read("opencode.json"))).toEqual({});
    expect(JSON.parse(await read("opencode.jsonc"))).toEqual({});
    await writeFile(join(tree.path, "change.ts"), "New code");
    await worktrees.finishEditing(tree);
    for (const file of settings) expect(await read(file)).toBe(`Original ${file}`);
    for (const dir of roots) expect(await read(`${dir}/skills/review/SKILL.md`)).toBe(`Review with ${dir}`);
    expect(await read("change.ts")).toBe("New code");
  });

  it("leaves no discovery placeholders in a repository without skills", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const tree = await worktrees.prepareWorktree(repository, shaA, jobA);
    await worktrees.finishEditing(tree);
    expect(await readdir(tree.path)).toEqual([]);
  });

  it.each([".agents", ".opencode/skills", ".claude/skills/review"])("rejects symlinks at %s before discovery", async file => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    populateCheckout = async path => {
      await mkdir(join(path, file, ".."), { recursive: true });
      await symlink(root, join(path, file));
    };

    await expect(worktrees.prepareWorktree(repository, shaA, jobA))
      .rejects.toThrow(/skill/i);

    expect(listedWorktrees.size).toBe(0);
    expect(await readdir(join(root, "jobs"))).toHaveLength(0);
  });

  it("removes the job checkout after cancellation cleanup", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    const prepared = await worktrees.prepareWorktree(repository, shaA, jobA);

    await worktrees.removeJob(repository, jobA);

    await expect(lstat(prepared.runtimePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(listedWorktrees.size).toBe(0);
  });

  it("reconciles and removes an abandoned job directory by its exact managed identity", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    await worktrees.initialize();
    const repositoryHash = createHash("sha256").update("gitlab:https://gitlab.example.test:5").digest("hex");
    const staleId = "00000000-0000-4000-8000-000000000003";
    const stalePath = join(root, "jobs", `${repositoryHash}-${staleId}`);
    await mkdir(stalePath);
    const cleanup = vi.fn(async (_id: string, remove: () => Promise<void>) => remove());

    await worktrees.reconcile(cleanup);

    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledWith(staleId, expect.any(Function));
    await expect(lstat(stalePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
