import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { ConfigValidationError } from "../config/resolve.js";
import { parseConfigDocument, pointerSegment, type ConfigDiagnostic } from "../config/schema.js";
import { resolveSkillLock } from "../skills/lock.js";
import { workingSnapshot } from "./config.js";
import { CliError } from "./errors.js";

const catalogFile = "skills/catalog.yaml";
const lockFile = "skills.lock.yaml";

export async function lockSkills(directory: string, update: boolean) {
  const { files, diagnostics: snapshotDiagnostics } = await workingSnapshot(directory);
  const diagnostics: ConfigDiagnostic[] = snapshotDiagnostics.filter(({ file }) =>
    file === catalogFile || file === lockFile || file === "skills");
  const catalog = parseConfigDocument("skillCatalog", catalogFile, files.get(catalogFile) ?? "skills: {}", diagnostics);
  const previous = parseConfigDocument("skillLock", lockFile, files.get(lockFile) ?? "skills: {}", diagnostics);
  if (!catalog || !previous || diagnostics.length) throw new ConfigValidationError(diagnostics);
  // Resolve independently so failures report the particular catalog entry.
  const entries = [];
  for (const [id, source] of Object.entries(catalog.skills).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)) {
    try {
      const selected = await resolveSkillLock({ skills: { [id]: source } }, previous, { update });
      if (Object.hasOwn(selected.skills, id)) entries.push([id, selected.skills[id]] as const);
    } catch {
      diagnostics.push({ code: "SKILL_RESOLUTION_FAILED", file: catalogFile, fieldPath: `/skills/${pointerSegment(id)}`,
        message: "The remote skill could not be resolved. Check its location, ref, and bundle." });
    }
  }
  if (diagnostics.length) throw new ConfigValidationError(diagnostics);
  const text = stringify({ skills: Object.fromEntries(entries) });
  const changed = text !== files.get(lockFile);
  if (changed) {
    const temporary = await mkdtemp(join(directory, ".autoworker-lock-"));
    try {
      const candidate = join(temporary, lockFile);
      await writeFile(candidate, text, { flag: "wx" });
      const current = await workingSnapshot(directory);
      if ([lockFile, catalogFile].some(file => current.files.get(file) !== files.get(file)) ||
          current.diagnostics.some(({ file }) => [lockFile, catalogFile, "skills"].includes(file))) {
        throw new CliError("SKILL_CONFIG_CHANGED", "The catalog or lock changed during resolution; run the command again.");
      }
      await rename(candidate, join(directory, lockFile));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  return { path: lockFile, changed, skills: Object.fromEntries(entries.map(([id, entry]) => [id, entry.commit])) };
}
