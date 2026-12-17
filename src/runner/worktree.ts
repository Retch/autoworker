import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, cp, lchown, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { repositoryKey } from "../config/resolve.js";
import { COMMIT_SHA } from "../config/revisions.js";
import type { GitCredential } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { JobWorktree, RepositoryRef } from "./contracts.js";

const exec = promisify(execFile);
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const jobDirectory = new RegExp(`^([a-f0-9]{64})-(${uuid})$`, "u");
export const ACP_UID = 12001;
export const CHECK_UID = 12002;
export type RunnerUid = typeof ACP_UID | typeof CHECK_UID;
const configFiles = ["opencode.json", "opencode.jsonc"];
const configDirectories = [".opencode", ".agents", ".claude"];

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function assertTrustedDirectory(path: string): Promise<void> {
  if (!isAbsolute(path) || path !== resolve(path) || process.getuid?.() !== 0) {
    throw new Error("The worker needs an absolute, normalized runtime path and container UID 0.");
  }
  for (let parent = path; ; parent = dirname(parent)) {
    const info = await lstat(parent);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error("A worker directory or ancestor is not exclusively controlled by container UID 0.");
    }
    if (parent === "/") break;
  }
}

async function assertAbsent(root: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    try {
      await lstat(join(root, name));
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    throw new Error(`The checkout or its ancestor contains reserved runner path ${name}.`);
  }
}

export async function assignOwnership(path: string, uid: RunnerUid): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) await assignOwnership(join(path, entry), uid);
  }
  await lchown(path, uid, uid);
}

async function assignCheckoutFiles(path: string, uid: RunnerUid): Promise<void> {
  for (const entry of await readdir(path)) {
    if (entry !== ".git") await assignOwnership(join(path, entry), uid);
  }
}

/** Hide project configuration from OpenCode without changing the later Git diff. */
async function prepareDiscovery(checkout: string, originals: string): Promise<void> {
  await mkdir(originals, { mode: 0o700 });
  const entries = await readdir(checkout);
  for (const name of [...configFiles, ...configDirectories]) {
    if (entries.includes(name)) await rename(join(checkout, name), join(originals, name));
  }
  await assignCheckoutFiles(checkout, ACP_UID);
  for (const name of configFiles) await writeFile(join(checkout, name), "{}\n", { flag: "wx", mode: 0o444 });
  for (const name of configDirectories) {
    const directory = join(checkout, name);
    await mkdir(directory, { mode: 0o755 });
    if (!entries.includes(name)) continue;
    const original = join(originals, name);
    if (!(await lstat(original)).isDirectory()) throw new Error(`Invalid skill discovery directory: ${name}`);
    if (!(await readdir(original)).includes("skills")) continue;
    await cp(join(original, "skills"), join(directory, "skills"), {
      recursive: true,
      filter: async source => {
        const info = await lstat(source);
        if (!info.isDirectory() && !info.isFile()) throw new Error("Repository skills cannot contain links or special files.");
        return true;
      },
    });
  }
}

function credentialEnvironment(credential: GitCredential): NodeJS.ProcessEnv {
  const url = new URL(credential.remoteUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith(".git") || !/^[\x21-\x7e]+$/u.test(credential.username) ||
      !/^[\x21-\x7e]+$/u.test(credential.password)) throw new Error("Invalid trusted Git credential.");
  return {
    AUTOWORKER_GIT_REMOTE: url.href,
    AUTOWORKER_GIT_USERNAME: credential.username,
    AUTOWORKER_GIT_PASSWORD: credential.password,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.useHttpPath", GIT_CONFIG_VALUE_1: "true",
    GIT_CONFIG_KEY_2: `credential.${url.href}.helper`, GIT_CONFIG_VALUE_2: "/usr/local/libexec/autoworker-git-credential",
  };
}

const pushHttp403Hint = "GIT_PUSH_HTTP_403\n";

function pushDiagnosticPath(rejectionPath: string): string {
  return join(dirname(rejectionPath), "push-diagnostic");
}

function gitReportedHttp403(error: unknown, remoteUrl: string): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== 128 ||
      !("stderr" in error) || !Buffer.isBuffer(error.stderr)) return false;
  // Match Git's final diagnostic, not a server message prefixed with "remote:".
  const output = error.stderr.toString("utf8").trimEnd();
  const lastLine = output.slice(output.lastIndexOf("\n") + 1);
  return [remoteUrl, `${remoteUrl}/`].some(url =>
    lastLine === `fatal: unable to access '${url}': The requested URL returned error: 403`);
}

/** Trusted Git only. Do not execute repository code or configured checks through this function. */
export async function workerGit(
  directory: string, args: string[], credential?: GitCredential,
  push?: { ref: string; expectedSha: string | null; rejectionPath: string },
): Promise<Buffer> {
  try {
    const { stdout } = await exec("/usr/bin/git", [
      "-c", `core.hooksPath=${push ? "/usr/local/libexec/autoworker-hooks" : "/dev/null"}`,
      "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false", "-c", "core.fsmonitor=false", ...args,
    ], {
      cwd: directory, encoding: "buffer", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: {
        PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", ...(credential && credentialEnvironment(credential)),
        ...(push && {
          AUTOWORKER_PUSH_REF: push.ref, AUTOWORKER_EXPECTED_SHA: push.expectedSha ?? "",
          AUTOWORKER_PUSH_REJECTION: push.rejectionPath,
        }),
      },
    });
    return stdout;
  } catch (error) {
    if (push && credential && args[0] === "push" && gitReportedHttp403(error, credential.remoteUrl)) {
      // Best-effort diagnostic only. Never replace the hook's proof of a local refusal.
      await writeFile(pushDiagnosticPath(push.rejectionPath), pushHttp403Hint, { flag: "wx", mode: 0o600 }).catch(() => {});
    }
    // Child errors can include raw Git arguments and output; do not propagate them.
    throw new Error("Trusted Git operation failed.");
  }
}

export class Worktrees {
  constructor(private readonly root: string, private readonly providers: ProviderRegistry) {}

  private get jobs(): string { return join(this.root, "jobs"); }
  private get repositories(): string { return join(this.root, "repositories"); }

  async initialize(): Promise<void> {
    await assertTrustedDirectory(this.root);
    await mkdir(this.jobs, { recursive: true, mode: 0o711 });
    await mkdir(this.repositories, { recursive: true, mode: 0o700 });
    await assertTrustedDirectory(this.jobs);
    await assertTrustedDirectory(this.repositories);
    if ((await lstat(this.repositories)).mode & 0o077) throw new Error("The repository cache must be private.");
    for (let parent = this.jobs; ; parent = dirname(parent)) {
      await assertAbsent(parent, [...configFiles, ...configDirectories, ".npmrc", "node_modules"]);
      if (parent === "/") break;
    }
  }

  private repositoryHash(repository: RepositoryRef): string {
    return createHash("sha256").update(repositoryKey(repository.source)).digest("hex");
  }

  async repositoryDirectory(repository: RepositoryRef): Promise<string> {
    await this.initialize();
    const path = join(this.repositories, this.repositoryHash(repository));
    await mkdir(path, { mode: 0o700, recursive: true });
    await assertTrustedDirectory(path);
    // `git init` is safe to repeat and no remote URL or credentials are persisted.
    await workerGit(path, ["init", "--bare", "--template=", "."]);
    return path;
  }

  async fetchBase(repository: RepositoryRef, ref: { reviewIid: number; expectedSha: string } | { branch?: string } = {}) {
    const { source } = repository;
    const cache = await this.repositoryDirectory(repository);
    const { defaultBranch, credential } = await this.providers.get(source.provider).repositoryAccess(source);
    if ("reviewIid" in ref && (!Number.isSafeInteger(ref.reviewIid) || ref.reviewIid < 1 || !COMMIT_SHA.test(ref.expectedSha))) {
      throw new Error("Invalid merge request head.");
    }
    const branch = "reviewIid" in ref ? defaultBranch : ref.branch ?? defaultBranch;
    const remoteRef = "reviewIid" in ref ? `refs/merge-requests/${ref.reviewIid}/head` : `refs/heads/${branch}`;
    await workerGit(cache, ["check-ref-format", remoteRef]);
    const localRef = `refs/autoworker/fetch/${randomUUID()}`;
    try {
      await workerGit(cache, ["fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance",
        "--no-write-fetch-head", "--", credential.remoteUrl, `${remoteRef}:${localRef}`], credential);
      const sha = (await workerGit(cache, ["rev-parse", "--verify", `${localRef}^{commit}`])).toString().trim();
      if (!COMMIT_SHA.test(sha)) throw new Error("Git returned an invalid fetched commit.");
      if ("reviewIid" in ref && sha !== ref.expectedSha) throw new ReviewHeadChanged();
      return { sha, defaultBranch };
    } finally {
      await workerGit(cache, ["update-ref", "-d", localRef]);
    }
  }

  private jobPath(repository: RepositoryRef, jobId: string): string {
    if (!new RegExp(`^${uuid}$`, "u").test(jobId)) throw new Error("Invalid worktree identity.");
    return join(this.jobs, `${this.repositoryHash(repository)}-${jobId}`);
  }

  async removeJob(repository: RepositoryRef, jobId: string): Promise<void> {
    const path = this.jobPath(repository, jobId);
    try {
      await lstat(path);
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    await this.remove(path);
  }

  async prepareWorktree(repository: RepositoryRef, baseSha: string, jobId: string): Promise<JobWorktree> {
    if (!COMMIT_SHA.test(baseSha)) throw new Error("Invalid worktree base.");
    const cache = await this.repositoryDirectory(repository);
    const runtimePath = this.jobPath(repository, jobId);
    const path = join(runtimePath, "checkout");
    await mkdir(runtimePath, { mode: 0o711 });
    try {
      await workerGit(cache, ["worktree", "add", "--detach", "--", path, baseSha]);
      await assertAbsent(path, [".npmrc", "node_modules"]);
      await prepareDiscovery(path, join(runtimePath, "originals"));
      // Sticky checkout protects .git and the worker-owned discovery paths.
      await chmod(path, 0o1777);
      return { jobId, path, runtimePath, baseSha };
    } catch (error) {
      await this.remove(runtimePath);
      throw error;
    }
  }

  private replyPath(repository: RepositoryRef, jobId: string): string {
    return join(this.jobPath(repository, jobId), "reply");
  }

  async stageReply(repository: RepositoryRef, jobId: string, body: string): Promise<void> {
    if (Buffer.byteLength(body) > 128 * 1024) throw new Error("The reply artifact exceeds the worker limit.");
    await this.repositoryDirectory(repository);
    const path = this.jobPath(repository, jobId);
    await mkdir(path, { mode: 0o711, recursive: true });
    await assertTrustedDirectory(path);
    await writeFile(this.replyPath(repository, jobId), body, { flag: "wx", mode: 0o600, flush: true });
  }

  async readReply(repository: RepositoryRef, jobId: string): Promise<string> {
    await assertTrustedDirectory(this.jobPath(repository, jobId));
    const file = await open(this.replyPath(repository, jobId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) || stat.size === 0 || stat.size > 128 * 1024) {
        throw new Error("Invalid prepared reply.");
      }
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  }

  async pinCandidate(repository: RepositoryRef, jobId: string, sha: string): Promise<void> {
    this.jobPath(repository, jobId); // Validate the ID before using it as a ref component.
    const cache = await this.repositoryDirectory(repository);
    if (!COMMIT_SHA.test(sha)) throw new Error("Invalid candidate commit.");
    await workerGit(cache, ["-c", "core.fsync=reference", "update-ref", `refs/autoworker/candidates/${jobId}`, sha]);
  }

  async candidateAvailable(cache: string, repository: RepositoryRef, jobId: string, sha: string): Promise<boolean> {
    this.jobPath(repository, jobId);
    return workerGit(cache, ["rev-parse", "--verify", `refs/autoworker/candidates/${jobId}^{commit}`])
      .then(result => result.toString().trim() === sha, () => false);
  }

  pushRejectionPath(repository: RepositoryRef, jobId: string): string {
    return join(this.jobPath(repository, jobId), "push-rejected");
  }

  async pushReportedHttp403(repository: RepositoryRef, jobId: string): Promise<boolean> {
    const path = pushDiagnosticPath(this.pushRejectionPath(repository, jobId));
    const hint = await readFile(path, "utf8").catch(() => null);
    return hint === pushHttp403Hint;
  }

  async pushRejectedBeforeUpdate(repository: RepositoryRef, jobId: string): Promise<boolean> {
    try {
      return await readFile(this.pushRejectionPath(repository, jobId), "utf8") === "remote-head-changed\n";
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  /** Discard job scratch, then restore the tracked files before computing the candidate. */
  async finishEditing(worktree: JobWorktree): Promise<void> {
    for (const name of ["tmp", "npm-cache"]) {
      await rm(join(worktree.runtimePath, name), { recursive: true, force: true });
    }
    for (const name of [...configFiles, ...configDirectories]) {
      await rm(join(worktree.path, name), { recursive: true, force: true });
    }
    const originals = join(worktree.runtimePath, "originals");
    for (const name of await readdir(originals)) {
      await rename(join(originals, name), join(worktree.path, name));
    }
  }

  async prepareCheckCheckout(repository: RepositoryRef, worktree: JobWorktree, candidateSha: string): Promise<JobWorktree> {
    if (!COMMIT_SHA.test(candidateSha)) throw new Error("Invalid check candidate.");
    await assertTrustedDirectory(worktree.runtimePath);
    // Checks should not read ignored/scratch files left by the ACP user.
    await chmod(worktree.path, 0o700);
    const cache = await this.repositoryDirectory(repository);
    const path = join(worktree.runtimePath, "check-checkout");
    await workerGit(cache, ["worktree", "add", "--detach", "--", path, candidateSha]);
    await assignCheckoutFiles(path, CHECK_UID);
    await chmod(path, 0o1777);
    return { ...worktree, path, baseSha: candidateSha };
  }

  async remove(runtimePath: string): Promise<void> {
    const name = runtimePath.slice(this.jobs.length + 1);
    const match = jobDirectory.exec(name);
    if (!match || runtimePath !== join(this.jobs, name)) throw new Error("Invalid managed worktree path.");
    const cache = join(this.repositories, match[1]);
    await assertTrustedDirectory(runtimePath);
    const listed = (await workerGit(cache, ["worktree", "list", "--porcelain", "-z"])).toString().split("\0");
    try {
      for (const name of ["checkout", "check-checkout"]) {
        const checkout = join(runtimePath, name);
        if (listed.includes(`worktree ${checkout}`)) {
          await workerGit(cache, ["worktree", "remove", "--force", "--", checkout]);
        }
      }
    } finally {
      await workerGit(cache, ["update-ref", "-d", `refs/autoworker/candidates/${match[2]}`]);
      await rm(runtimePath, { recursive: true, force: true });
      await workerGit(cache, ["worktree", "prune", "--expire", "now"]);
    }
  }

  /** The caller holds the job lease around the entire removal decision. */
  async reconcile(cleanup: (jobId: string, remove: () => Promise<void>) => Promise<void>): Promise<void> {
    await this.initialize();
    for (const name of await readdir(this.jobs)) {
      const match = jobDirectory.exec(name);
      if (match) await cleanup(match[2], () => this.remove(join(this.jobs, name)));
    }
  }
}

export class ReviewHeadChanged extends Error {
  constructor() { super("The fetched merge request head changed."); }
}
