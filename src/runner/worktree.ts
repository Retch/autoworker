import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lchown, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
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
export const ACP_GID = 12001;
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

export async function assignAgentOwnership(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const entry of await readdir(path)) await assignAgentOwnership(join(path, entry));
  }
  await lchown(path, ACP_UID, ACP_GID);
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

/** Trusted Git only. Do not execute repository code or configured checks through this function. */
export async function workerGit(directory: string, args: string[], credential?: GitCredential): Promise<Buffer> {
  try {
    const { stdout } = await exec("/usr/bin/git", [
      "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false", "-c", "core.fsmonitor=false", ...args,
    ], {
      cwd: directory, encoding: "buffer", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: {
        PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", ...(credential && credentialEnvironment(credential)),
      },
    });
    return stdout;
  } catch {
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
    await workerGit(cache, ["fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--",
      credential.remoteUrl, remoteRef], credential);
    const sha = (await workerGit(cache, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString().trim();
    if (!COMMIT_SHA.test(sha) || ("reviewIid" in ref && sha !== ref.expectedSha)) {
      throw new Error("The fetched target head does not match the requested commit.");
    }
    return { sha, defaultBranch };
  }

  async prepareWorktree(repository: RepositoryRef, baseSha: string, jobId: string): Promise<JobWorktree> {
    if (!COMMIT_SHA.test(baseSha) || !new RegExp(`^${uuid}$`, "u").test(jobId)) throw new Error("Invalid worktree identity.");
    const cache = await this.repositoryDirectory(repository);
    const runtimePath = join(this.jobs, `${this.repositoryHash(repository)}-${jobId}`);
    const path = join(runtimePath, "checkout");
    await mkdir(runtimePath, { mode: 0o711 });
    try {
      await workerGit(cache, ["worktree", "add", "--detach", "--", path, baseSha]);
      await assertAbsent(path, [...configFiles, ...configDirectories, ".npmrc", "node_modules"]);
      for (const entry of await readdir(path)) {
        if (entry !== ".git") await assignAgentOwnership(join(path, entry));
      }
      for (const name of configDirectories) await mkdir(join(path, name), { mode: 0o555 });
      for (const name of configFiles) await writeFile(join(path, name), "{}\n", { flag: "wx", mode: 0o444 });
      // Protect .git and the blocked discovery entries, while allowing normal repository edits.
      await chmod(path, 0o1777);
      return { jobId, path, runtimePath, baseSha };
    } catch (error) {
      await this.remove(runtimePath);
      throw error;
    }
  }

  /** Only after child cleanup. Remove isolation sentinels before the trusted worker stages changes. */
  async finishEditing(worktree: JobWorktree): Promise<void> {
    await chmod(worktree.runtimePath, 0o700);
    await chmod(worktree.path, 0o755);
    for (const name of [...configFiles, ...configDirectories]) {
      await rm(join(worktree.path, name), { recursive: true, force: true });
    }
    for (const name of ["home", "managed"]) await rm(join(worktree.runtimePath, name), { recursive: true, force: true });
  }

  async remove(runtimePath: string): Promise<void> {
    const name = runtimePath.slice(this.jobs.length + 1);
    const match = jobDirectory.exec(name);
    if (!match || runtimePath !== join(this.jobs, name)) throw new Error("Invalid managed worktree path.");
    const cache = join(this.repositories, match[1]);
    await assertTrustedDirectory(runtimePath);
    const checkout = join(runtimePath, "checkout");
    const listed = (await workerGit(cache, ["worktree", "list", "--porcelain", "-z"])).toString().split("\0");
    try {
      if (listed.includes(`worktree ${checkout}`)) {
        await workerGit(cache, ["worktree", "remove", "--force", "--", checkout]);
      }
    } finally {
      await rm(runtimePath, { recursive: true, force: true });
      await workerGit(cache, ["worktree", "prune", "--expire", "now"]);
    }
  }

  /** Call after recovering publication intents, before claiming another run. */
  async reconcile(keep: (jobId: string) => Promise<boolean>): Promise<void> {
    await this.initialize();
    for (const name of await readdir(this.jobs)) {
      const match = jobDirectory.exec(name);
      if (match && !await keep(match[2])) await this.remove(join(this.jobs, name));
    }
    for (const hash of await readdir(this.repositories)) {
      if (/^[a-f0-9]{64}$/u.test(hash)) await workerGit(join(this.repositories, hash), ["worktree", "prune", "--expire", "now"]);
    }
  }
}
