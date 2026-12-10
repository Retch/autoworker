import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ActiveRevisionConflict, COMMIT_SHA, configPath, type ConfigRepository, type ConfigSnapshot } from "../config/revisions.js";
import { ConfigValidationError, validateConfig } from "../config/resolve.js";
import type { ConfigDiagnostic } from "../config/schema.js";
import { RuntimeStore } from "../db/store.js";
import { databasePool, loadTrust } from "../runtime/settings.js";
import { CliError } from "./errors.js";

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function workingSnapshot(directory: string): Promise<ConfigSnapshot> {
  const diagnostics: ConfigDiagnostic[] = [];
  const files = new Map<string, string>();
  const invalidFile = (file: string) => diagnostics.push({
    code: "CONFIG_NOT_REGULAR_FILE", file, fieldPath: "", message: "Configuration must use regular files and directories.",
  });
  async function add(file: string) {
    const path = join(directory, file);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) return invalidFile(file);
      if (info.size > 1024 * 1024) {
        diagnostics.push({ code: "CONFIG_FILE_TOO_LARGE", file, fieldPath: "", message: "Configuration exceeds 1 MiB." });
        return;
      }
      const contents = await readFile(path);
      try {
        files.set(file, new TextDecoder("utf-8", { fatal: true }).decode(contents));
      } catch {
        diagnostics.push({ code: "INVALID_UTF8", file, fieldPath: "", message: "Configuration must be UTF-8." });
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  await add("autoworker.yaml");
  await add("skills.lock.yaml");
  for (const folder of ["bindings", "profiles", "skills", "sources", "workflows"]) {
    const path = join(directory, folder);
    try {
      if (!(await lstat(path)).isDirectory()) {
        invalidFile(folder);
        continue;
      }
      for (const name of (await readdir(path)).sort()) {
        const file = `${folder}/${name}`;
        if (configPath.test(file)) await add(file);
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return { revision: "working-tree", files, diagnostics };
}

export async function readSnapshot(repo: ConfigRepository, revision?: string): Promise<ConfigSnapshot> {
  if (revision === undefined) return workingSnapshot(repo.directory);
  if (!revision) throw new CliError("INVALID_REVISION", "Pass a Git commit or ref.");
  try {
    return await repo.loadConfig(revision);
  } catch {
    throw new CliError("REVISION_UNREADABLE", "The configuration revision could not be read from this repository.");
  }
}

export async function validate(repo: ConfigRepository, revision?: string) {
  const snapshot = await readSnapshot(repo, revision);
  const diagnostics = validateConfig(snapshot);
  if (diagnostics.length) throw new ConfigValidationError(diagnostics);
  return { revision: snapshot.revision };
}

export async function diff(repo: ConfigRepository, revision?: string, base = "HEAD") {
  const before = base === "none" ? { revision: null, files: new Map<string, string>(), diagnostics: [] }
    : await readSnapshot(repo, base);
  const after = await readSnapshot(repo, revision);
  if (before.diagnostics.length || after.diagnostics.length) {
    throw new ConfigValidationError([...before.diagnostics, ...after.diagnostics]);
  }
  const paths = [...new Set([...before.files.keys(), ...after.files.keys()])].sort();
  return {
    baseRevision: before.revision,
    revision: after.revision,
    changes: paths.flatMap(path => {
      const oldText = before.files.get(path) ?? null;
      const newText = after.files.get(path) ?? null;
      return oldText === newText ? [] : [{ path, before: oldText, after: newText }];
    }),
  };
}

export async function apply(repo: ConfigRepository, revision: string, expected: string) {
  if (!COMMIT_SHA.test(revision) || (expected !== "none" && !COMMIT_SHA.test(expected))) {
    throw new CliError("INVALID_REVISION", "Activation needs full commit SHAs; use 'none' for an unset active revision.");
  }
  let trust;
  try {
    trust = await loadTrust();
  } catch {
    throw new CliError("GITLAB_TRUST_UNAVAILABLE", "A valid deployment GitLab PAT origin map is required to activate configuration.");
  }
  const snapshot = await readSnapshot(repo, revision);
  if (snapshot.revision !== revision) throw new CliError("INVALID_REVISION", "The revision must identify the commit itself.");
  const pool = await databasePool();
  try {
    const active = await repo.applyRevision(revision, expected, new RuntimeStore(pool), trust);
    return { previousRevision: expected === "none" ? null : expected, revision: active.revision };
  } catch (error) {
    if (error instanceof ConfigValidationError || error instanceof ActiveRevisionConflict) throw error;
    throw new CliError("CONFIG_APPLY_FAILED",
      "Check database access, writable configuration pins, and the availability of the locked skill bundles.");
  } finally {
    await pool.end();
  }
}
