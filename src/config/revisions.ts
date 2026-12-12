import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitLabTokenTrust } from "./credential-trust.js";
import { resolveConfig, type ResolvedConfig } from "./resolve.js";
import type { ConfigDiagnostic } from "./schema.js";
import type { ActiveRevisionChange } from "../db/store.js";
import { revokeOnRevisionChange } from "../workflows/approval.js";
import { stageRevisionSkills } from "../skills/lock.js";
import { readGitSkill } from "../skills/resolver.js";
import type { SkillBundle } from "../skills/bundle.js";

export interface ConfigSnapshot {
  readonly revision: string;
  readonly files: ReadonlyMap<string, string>;
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly skillStore?: string;
  readonly readSkill?: (directory: string) => Promise<SkillBundle>;
}

export interface RevisionPointerStore {
  getActiveRevision(): Promise<string | null>;
  compareAndSetActiveRevision(expected: string | null, revision: string, onChange?: ActiveRevisionChange): Promise<boolean>;
}

export const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export const configPath = /^(?:autoworker\.yaml|skills\.lock\.yaml|skills\/catalog\.yaml|(?:sources|profiles|workflows|bindings)\/[^/]+\.yaml)$/u;
const runFile = promisify(execFile);

async function git(directory: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<Buffer> {
  const { stdout } = await runFile("git", args, {
    cwd: directory,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "buffer",
    maxBuffer,
  });
  return stdout;
}

export class ConfigRepository {
  constructor(readonly directory: string, readonly skillStore?: string) {}

  async assertAvailable(): Promise<void> {
    await git(this.directory, ["rev-parse", "--git-dir"]);
  }

  async loadConfig(revision: string): Promise<ConfigSnapshot> {
    if (!revision || revision.startsWith("-") || revision.includes("\0")) {
      throw new Error("An explicit Git commit or ref is required.");
    }
    const sha = (await git(this.directory, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]))
      .toString("utf8").trim();
    if (!COMMIT_SHA.test(sha) || !await git(this.directory, ["for-each-ref", "--count=1", `--contains=${sha}`, "--format=%(refname)"])
      .then(ref => ref.length > 0)) {
      throw new Error(`Configuration commit ${sha} is not reachable from a Git ref.`);
    }
    const tree = (await git(this.directory, ["ls-tree", "-r", "-z", sha, "--",
      "autoworker.yaml", "sources", "profiles", "workflows", "bindings", "skills/catalog.yaml", "skills.lock.yaml"]))
      .toString("utf8");
    const files = new Map<string, string>();
    const diagnostics: ConfigDiagnostic[] = [];
    for (const entry of tree.split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const file = entry.slice(tab + 1);
      if (!configPath.test(file)) continue;
      const [mode, type, object] = entry.slice(0, tab).split(" ");
      if ((mode !== "100644" && mode !== "100755") || type !== "blob") {
        diagnostics.push({ code: "CONFIG_NOT_REGULAR_FILE", file, fieldPath: "", message: "Configuration must be a regular Git file." });
        continue;
      }
      const blob = await git(this.directory, ["cat-file", "blob", object], 1024 * 1024);
      try {
        files.set(file, new TextDecoder("utf-8", { fatal: true }).decode(blob));
      } catch {
        diagnostics.push({ code: "INVALID_UTF8", file, fieldPath: "", message: "Configuration must be UTF-8." });
      }
    }
    return { revision: sha, files, diagnostics, skillStore: this.skillStore,
      readSkill: directory => readGitSkill(this.directory, sha, directory) };
  }

  async applyRevision(
    revision: string,
    expected: string,
    store: RevisionPointerStore,
    trust: GitLabTokenTrust,
    prepare?: (snapshot: ConfigSnapshot, resolved: ResolvedConfig) => Promise<void>,
  ): Promise<ConfigSnapshot> {
    if (expected !== "none" && !COMMIT_SHA.test(expected)) {
      throw new Error("The expected active revision must be a full Git commit SHA or 'none'.");
    }
    const snapshot = await this.loadConfig(revision);
    const resolved = resolveConfig(snapshot);
    trust.assertConfig(resolved);
    await stageRevisionSkills(snapshot, resolved);
    await prepare?.(snapshot, resolved);

    // Pin before publishing the pointer. A losing CAS may leave a harmless Git ref.
    await git(this.directory, ["update-ref", `refs/autoworker/revisions/${snapshot.revision}`, snapshot.revision]);
    if (!await store.compareAndSetActiveRevision(
      expected === "none" ? null : expected, snapshot.revision, revokeOnRevisionChange(this),
    )) {
      throw new ActiveRevisionConflict();
    }
    return snapshot;
  }
}

export class ActiveRevisionConflict extends Error {
  constructor() {
    super("The active configuration revision changed; no revision was activated by this request.");
    this.name = "ActiveRevisionConflict";
  }
}

export function loadConfig(revision: string): Promise<ConfigSnapshot> {
  return new ConfigRepository(process.cwd()).loadConfig(revision);
}
