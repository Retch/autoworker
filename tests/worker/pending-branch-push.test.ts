import { beforeEach, describe, expect, it, vi } from "vitest";
import { lstat } from "node:fs/promises";
import { workerGit, assertTrustedDirectory } from "../../src/runner/worktree.js";
import { pushCandidate } from "../../src/worker/git.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: vi.fn(async () => ({ uid: 0, mode: 0o100755, isFile: () => true })),
  };
});

vi.mock("../../src/runner/worktree.js", () => ({
  assertTrustedDirectory: vi.fn(async () => undefined),
  workerGit: vi.fn(),
}));

const expectedSha = "a".repeat(40);
const candidateSha = "b".repeat(40);
const credential = {
  remoteUrl: "https://gitlab.example.com/project.git",
  username: "bot",
  password: "secret",
};

describe("pending-branch push fencing", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses an ordinary exact-old-OID push and never adds a force option", async () => {
    vi.mocked(workerGit).mockImplementation(async (_directory, args) =>
      args.includes("show") ? Buffer.from(`${expectedSha}\n`) : Buffer.from(""));
    const dispatch = vi.fn(async (begin: () => Promise<Buffer>) => begin());

    await pushCandidate(
      "/private/repository-cache",
      credential,
      "autoworker/project/42",
      expectedSha,
      candidateSha,
      "/private/job/push-rejected",
      dispatch as never,
    );

    const pushCall = vi.mocked(workerGit).mock.calls.find(([, args]) => args[0] === "push");
    expect(pushCall?.[1]).toEqual([
      "push", "--no-follow-tags", "--no-recurse-submodules", "--",
      credential.remoteUrl, `${candidateSha}:refs/heads/autoworker/project/42`,
    ]);
    expect(pushCall?.[3]).toEqual({
      ref: "refs/heads/autoworker/project/42",
      expectedSha,
      rejectionPath: "/private/job/push-rejected",
    });
    expect(pushCall?.[1].some(argument => /(^|-)force($|-)/u.test(argument))).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(lstat).toHaveBeenCalledWith("/usr/local/libexec/autoworker-hooks/pre-push");
    expect(assertTrustedDirectory).toHaveBeenCalledWith("/usr/local/libexec/autoworker-hooks");
  });

  it("does not submit a candidate whose parent is not the expected old SHA", async () => {
    vi.mocked(workerGit).mockResolvedValue(Buffer.from(`${"c".repeat(40)}\n`));
    const dispatch = vi.fn(async (begin: () => Promise<Buffer>) => begin());

    await expect(pushCandidate(
      "/private/repository-cache",
      credential,
      "autoworker/project/42",
      expectedSha,
      candidateSha,
      "/private/job/push-rejected",
      dispatch as never,
    )).rejects.toThrow("The candidate does not extend the expected branch head.");

    expect(dispatch).not.toHaveBeenCalled();
    expect(vi.mocked(workerGit)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(assertTrustedDirectory)).toHaveBeenCalledTimes(1);
  });
});
