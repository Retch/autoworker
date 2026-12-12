import { basename } from "node:path/posix";
import { parseConfigDocument, pointerSegment, type ConfigDiagnostic, type ProfileConfig } from "../config/schema.js";

type LocalSkill = { source: "local"; path: string };
export type RemoteSkill =
  | { source: "github"; repository: string; path: string; ref: string }
  | { source: "skills.sh"; url: string; ref: string };
export type SkillSource = LocalSkill | RemoteSkill;
export interface SkillCatalog { skills: Record<string, SkillSource> }
export interface LockedSkill {
  source: RemoteSkill;
  repository: string;
  directory: string;
  commit: string;
  sha256: string;
}
export interface SkillLock { skills: Record<string, LockedSkill> }

export function skillPath(path: string): string {
  if (path === ".") return path;
  if (!path || path.split("/").some(part => !part || part === "." || part === ".." ||
      part.toLowerCase() === ".git" || /[\u0000-\u001f\u007f\\]/u.test(part))) {
    throw new Error("Invalid skill directory or bundle path.");
  }
  return path;
}

export function remoteLocation(source: RemoteSkill): { repository: string; directory?: string; name?: string } {
  if (source.source === "skills.sh" &&
      !/^https:\/\/skills\.sh\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/[a-z0-9-]+$/u.test(source.url)) {
    throw new Error("Use a canonical skills.sh listing URL.");
  }
  const [owner, repo, name] = source.source === "github"
    ? source.repository.split("/") : new URL(source.url).pathname.slice(1).split("/");
  if (!owner || !repo || [owner, repo].some(part => !/^[a-zA-Z0-9_.-]+$/u.test(part) || /^\.+$/u.test(part))) {
    throw new Error("Use a canonical GitHub owner/repository.");
  }
  return {
    repository: `${owner}/${repo}`.toLowerCase(),
    ...(source.source === "github" ? { directory: skillPath(source.path) } : { name }),
  };
}

export function matchesLock(source: RemoteSkill, entry: LockedSkill): boolean {
  const original = entry.source;
  if (original.source !== source.source || original.ref !== source.ref) return false;
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(source.ref) && source.ref.toLowerCase() !== entry.commit) return false;
  if (source.source === "github" && (original.source !== "github" ||
      original.repository !== source.repository || original.path !== source.path)) return false;
  if (source.source === "skills.sh" && (original.source !== "skills.sh" || original.url !== source.url)) return false;
  const location = remoteLocation(source);
  return entry.repository === location.repository && (location.directory === undefined
    ? (entry.directory === "." ? basename(location.repository) : basename(skillPath(entry.directory))) === location.name
    : skillPath(entry.directory) === location.directory);
}

export function validateSkills(
  files: ReadonlyMap<string, string>, profiles: Iterable<{ file: string; config: ProfileConfig }>,
  diagnostics: ConfigDiagnostic[],
): { catalog: SkillCatalog; lock: SkillLock } {
  const catalogFile = "skills/catalog.yaml";
  const lockFile = "skills.lock.yaml";
  const catalogText = files.get(catalogFile);
  const lockText = files.get(lockFile);
  const catalog = (catalogText === undefined ? undefined
    : parseConfigDocument("skillCatalog", catalogFile, catalogText, diagnostics)) ?? { skills: {} };
  const lock = (lockText === undefined ? undefined
    : parseConfigDocument("skillLock", lockFile, lockText, diagnostics)) ?? { skills: {} };
  for (const [id, source] of Object.entries(catalog.skills)) {
    try {
      if (source.source === "local") skillPath(source.path);
      else remoteLocation(source);
    } catch {
      diagnostics.push({ code: "INVALID_SKILL_SOURCE", file: catalogFile, fieldPath: `/skills/${pointerSegment(id)}`,
        message: "The skill repository or directory is invalid." });
    }
  }
  for (const [id, entry] of Object.entries(lock.skills)) {
    const source = Object.hasOwn(catalog.skills, id) ? catalog.skills[id] : undefined;
    try {
      if (source && source.source !== "local" && matchesLock(source, entry)) continue;
    } catch {
      // Report malformed and mismatched entries at the lock field.
    }
    diagnostics.push({ code: "SKILL_LOCK_MISMATCH", file: lockFile, fieldPath: `/skills/${pointerSegment(id)}`,
      message: "The lock entry must match a remote catalog source." });
  }
  for (const { file, config } of profiles) {
    const seen = new Set<string>();
    for (const kind of ["required", "optional"] as const) {
      for (const [index, id] of (config.skills?.[kind] ?? []).entries()) {
        const fieldPath = `/skills/${kind}/${index}`;
        const source = Object.hasOwn(catalog.skills, id) ? catalog.skills[id] : undefined;
        if (seen.has(id)) diagnostics.push({ code: "DUPLICATE_PROFILE_SKILL", file, fieldPath,
          message: "A skill cannot be both required and optional." });
        if (!source) diagnostics.push({ code: "SKILL_NOT_FOUND", file, fieldPath, message: "The skill is not in the catalog." });
        else if (source.source !== "local" && !Object.hasOwn(lock.skills, id)) {
          diagnostics.push({ code: "SKILL_LOCK_MISSING", file, fieldPath, message: "The remote skill needs a committed lock entry." });
        }
        seen.add(id);
      }
    }
  }
  return { catalog, lock };
}
