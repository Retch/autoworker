import { join } from "node:path";
import { resolveConfig, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigSnapshot } from "../config/revisions.js";
import { readStagedBundle, stageBundle, type SkillBundle } from "./bundle.js";
import { matchesLock, remoteLocation, type LockedSkill, type SkillCatalog, type SkillLock } from "./catalog.js";
import { fetchRemoteSkill, readGitSkill } from "./resolver.js";

export interface SkillLockOptions {
  update?: boolean;
}

export async function resolveSkillLock(catalog: SkillCatalog, previousLock: SkillLock, options: SkillLockOptions = {}): Promise<SkillLock> {
  const entries: [string, LockedSkill][] = [];
  for (const id of Object.keys(catalog.skills).sort()) {
    const source = catalog.skills[id];
    if (source.source === "local") continue;
    const previous = Object.hasOwn(previousLock.skills, id) ? previousLock.skills[id] : undefined;
    if (previous && matchesLock(source, previous) && (!options.update || source.ref.toLowerCase() === previous.commit)) {
      entries.push([id, previous]);
      continue;
    }
    const { repository, directory, commit, bundle } = await fetchRemoteSkill(source);
    entries.push([id, { source, repository, directory, commit, sha256: bundle.sha256 }]);
  }
  return { skills: Object.fromEntries(entries) };
}

export interface PreparedSkill {
  id: string;
  name: string;
  commit: string;
  sha256: string;
  repository?: string;
  directory: string;
  bundle: SkillBundle;
}

export interface PreparedSkills {
  required: PreparedSkill[];
  optional: PreparedSkill[];
}

async function prepareSkill(snapshot: ConfigSnapshot, config: ResolvedConfig, id: string, activate: boolean): Promise<PreparedSkill> {
  try {
    const source = config.catalog.skills[id];
    const root = snapshot.skillStore;
    if (!root) throw new Error("A persistent skill store is required.");
    if (source.source === "local") {
      if (!snapshot.readSkill) throw new Error("Local skills require a Git-backed configuration snapshot.");
      const bundle = await snapshot.readSkill(source.path);
      await stageBundle(root, bundle);
      return { id, name: bundle.name, commit: snapshot.revision, directory: join(root, bundle.sha256), sha256: bundle.sha256, bundle };
    }
    const locked = config.lock.skills[id];
    let bundle: SkillBundle;
    try {
      bundle = await readStagedBundle(root, locked.sha256, locked.directory);
    } catch (error) {
      if (!activate || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const fetched = await fetchRemoteSkill(source, locked.commit);
      if (fetched.repository !== locked.repository || fetched.directory !== locked.directory || fetched.bundle.sha256 !== locked.sha256) {
        throw new Error("Locked skill location or bundle hash mismatch.");
      }
      await stageBundle(root, fetched.bundle);
      bundle = fetched.bundle;
    }
    const { name } = remoteLocation(source);
    if (name && bundle.name !== name) throw new Error("Locked skill name mismatch.");
    return {
      id, name: bundle.name, commit: locked.commit, repository: locked.repository,
      directory: join(root, locked.sha256), sha256: locked.sha256, bundle,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Skill preparation failed.";
    throw new Error(`Could not prepare skill ${id}: ${message}`);
  }
}

function assertUniqueNames(skills: PreparedSkill[]): void {
  const names = new Set<string>();
  for (const skill of skills) {
    if (names.has(skill.name)) throw new Error(`More than one selected skill declares the name ${skill.name}.`);
    names.add(skill.name);
  }
}

export async function stageRevisionSkills(snapshot: ConfigSnapshot, config: ResolvedConfig): Promise<void> {
  const staged = new Map<string, PreparedSkill>();
  for (const [id, source] of Object.entries(config.catalog.skills)) {
    if (source.source === "local") staged.set(id, await prepareSkill(snapshot, config, id, true));
  }
  for (const profile of config.profiles.values()) {
    const selected = [];
    for (const id of [...(profile.skills?.required ?? []), ...(profile.skills?.optional ?? [])]) {
      let skill = staged.get(id);
      if (!skill) {
        skill = await prepareSkill(snapshot, config, id, true);
        staged.set(id, skill);
      }
      selected.push(skill);
    }
    assertUniqueNames(selected);
  }
}

export async function prepareProfileSkills(snapshot: ConfigSnapshot, profileId: string): Promise<PreparedSkills> {
  const config = resolveConfig(snapshot);
  const profile = config.profiles.get(profileId);
  if (!profile) throw new Error(`Unknown profile ${profileId}.`);
  const required = [];
  const optional = [];
  for (const id of profile.skills?.required ?? []) required.push(await prepareSkill(snapshot, config, id, false));
  for (const id of profile.skills?.optional ?? []) optional.push(await prepareSkill(snapshot, config, id, false));
  assertUniqueNames([...required, ...optional]);
  return { required, optional };
}
