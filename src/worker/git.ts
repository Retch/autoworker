import { lstat } from "node:fs/promises";
import { COMMIT_SHA } from "../config/revisions.js";
import type { DispatchWrite, GitCredential } from "../providers/contracts.js";
import type { JobWorktree } from "../runner/contracts.js";
import { assertTrustedDirectory, workerGit } from "../runner/worktree.js";

export async function commitChanges(worktree: JobWorktree): Promise<string | null> {
  const git = (args: string[]) => workerGit(worktree.path, ["-c", "core.fsync=loose-object", ...args]);
  const parentTree = (await git(["rev-parse", `${worktree.baseSha}^{tree}`])).toString().trim();
  await git(["add", "--all", "--", "."]);
  const tree = (await git(["write-tree"])).toString().trim();
  if (tree === parentTree) return null;
  await git([
    "-c", "user.name=Autoworker", "-c", "user.email=autoworker@localhost",
    "-c", "commit.gpgSign=false", "commit", "--no-verify", "-m", "Implement Autoworker task",
  ]);
  const sha = (await git(["rev-parse", "HEAD"])).toString().trim();
  const [commitTree, parent, extra] = (await git(["show", "-s", "--no-show-signature", "--format=%T %P", sha]))
    .toString().trim().split(" ");
  if (!COMMIT_SHA.test(sha) || commitTree !== tree || parent !== worktree.baseSha || extra) {
    throw new Error("The candidate commit does not match the prepared changes and base.");
  }
  return sha;
}

export async function remoteHead(cache: string, credential: GitCredential, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  await workerGit(cache, ["check-ref-format", ref]);
  const output = (await workerGit(cache, ["ls-remote", "--refs", "--", credential.remoteUrl, ref], credential)).toString().trim();
  if (!output) return null;
  const [sha, found, extra] = output.split(/\s+/u);
  if (!COMMIT_SHA.test(sha) || found !== ref || extra) throw new Error("Git returned an unexpected remote ref.");
  return sha;
}

/** Git's normal push stays non-forced; the trusted hook also checks its exact advertised old OID. */
export async function pushCandidate(
  cache: string, credential: GitCredential, branch: string, expectedSha: string | null, candidate: string,
  rejectionPath: string, dispatch: DispatchWrite,
): Promise<void> {
  const hooks = "/usr/local/libexec/autoworker-hooks";
  await assertTrustedDirectory(hooks);
  const hook = await lstat(`${hooks}/pre-push`);
  if (!hook.isFile() || hook.uid !== 0 || (hook.mode & 0o122) !== 0o100) {
    throw new Error("The trusted Git push hook is unavailable.");
  }
  const ref = `refs/heads/${branch}`;
  await workerGit(cache, ["check-ref-format", ref]);
  if (!COMMIT_SHA.test(candidate) || (expectedSha !== null && !COMMIT_SHA.test(expectedSha))) {
    throw new Error("Invalid publication commit.");
  }
  if (expectedSha) {
    const parents = (await workerGit(cache, ["show", "-s", "--format=%P", candidate])).toString().trim();
    if (parents !== expectedSha) throw new Error("The candidate does not extend the expected branch head.");
  }
  await dispatch(() => workerGit(cache, ["push", "--no-follow-tags", "--no-recurse-submodules", "--",
    credential.remoteUrl, `${candidate}:${ref}`], credential, { ref, expectedSha, rejectionPath }));
}
