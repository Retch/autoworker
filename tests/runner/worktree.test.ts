import { createHash } from "node:crypto";
import { lstat, mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { source } from "../support/fixtures.js";
import { Worktrees } from "../../src/runner/worktree.js";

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
  return { ...actual, lstat: trustedLstat };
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
let injectCheckoutSkill = false;
let listedWorktrees: Set<string>;
let fetchCalls: string[][];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "autoworker-worktrees-"));
  fetchedSha = shaA;
  injectCheckoutSkill = false;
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
        if (injectCheckoutSkill) {
          await mkdir(join(path, ".opencode"));
          injectCheckoutSkill = false;
        }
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

  it("rejects a checkout whose repository shadows managed OpenCode skill discovery", async () => {
    const worktrees = new Worktrees(root, providerRegistry() as never);
    injectCheckoutSkill = true;

    await expect(worktrees.prepareWorktree(repository, shaA, jobA))
      .rejects.toThrow("reserved runner path .opencode");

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
