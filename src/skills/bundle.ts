import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { parseDocument } from "yaml";
import { skillPath } from "./catalog.js";

export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 1024;

export interface SkillFile {
  path: string;
  mode: "100644" | "100755";
  content: Buffer;
}

export interface SkillBundle {
  name: string;
  instructions: string;
  sha256: string;
  files: SkillFile[];
}

export function makeBundle(files: SkillFile[], directory: string): SkillBundle {
  if (files.length > MAX_BUNDLE_FILES || files.reduce((total, file) => total + file.content.length, 0) > MAX_BUNDLE_BYTES) {
    throw new Error("The skill bundle exceeds its file or byte limit.");
  }
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const seen = new Set<string>();
  const hash = createHash("sha256").update("autoworker-skill-bundle-v1\0");
  for (const file of sorted) {
    if (skillPath(file.path) === "." || seen.has(file.path)) throw new Error("Invalid or duplicate skill file.");
    seen.add(file.path);
    hash.update(`${file.mode} ${file.content.length} ${file.path}\0`).update(file.content);
  }
  const skill = sorted.find(file => file.path === "SKILL.md");
  if (!skill) throw new Error("The skill directory must contain SKILL.md.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(skill.content);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (!frontmatter) throw new Error("SKILL.md must contain YAML frontmatter.");
  const doc = parseDocument(frontmatter[1], { strict: true, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length) throw new Error("SKILL.md has invalid YAML frontmatter.");
  const metadata = doc.toJS({ maxAliasCount: 0 });
  const name = metadata?.name;
  const description = metadata?.description;
  if (typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) ||
      (directory !== "." && name !== basename(directory)) ||
      typeof description !== "string" || !description.trim() || description.length > 1024) {
    throw new Error("SKILL.md has an invalid name or description.");
  }
  return { name, instructions: text.slice(frontmatter[0].length).trim(), sha256: hash.digest("hex"), files: sorted };
}

/** Destination and its parents must be controlled by the trusted process. Never copy links. */
export async function materializeBundle(
  directory: string, bundle: SkillBundle, publicReadOnly = false,
): Promise<void> {
  await mkdir(directory, { mode: 0o700 });
  const folders = new Set([directory]);
  for (const file of bundle.files) {
    if (skillPath(file.path) === ".") throw new Error("Invalid skill file path.");
    const target = join(directory, file.path);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    for (let folder = parent; folder !== directory; folder = dirname(folder)) folders.add(folder);
    const mode = publicReadOnly ? (file.mode === "100755" ? 0o555 : 0o444) : (file.mode === "100755" ? 0o700 : 0o600);
    await writeFile(target, file.content, { flag: "wx", mode });
    await chmod(target, mode);
  }
  if (publicReadOnly) for (const folder of folders) await chmod(folder, 0o555);
}

async function loadFiles(root: string): Promise<SkillFile[]> {
  const files: SkillFile[] = [];
  let bytes = 0;
  let entries = 0;
  async function walk(directory: string): Promise<void> {
    if (!(await lstat(directory)).isDirectory()) throw new Error("The staged bundle is not a real directory.");
    for (const name of await readdir(directory)) {
      if (++entries > 2 * MAX_BUNDLE_FILES) throw new Error("The staged bundle exceeds its entry limit.");
      const file = join(directory, name);
      const path = skillPath(relative(root, file));
      const info = await lstat(file);
      if (info.isDirectory()) await walk(file);
      else if (info.isFile() && info.nlink === 1) {
        bytes += info.size;
        if (bytes > MAX_BUNDLE_BYTES || files.length >= MAX_BUNDLE_FILES) throw new Error("The staged bundle is too large.");
        files.push({ path, mode: info.mode & 0o100 ? "100755" : "100644", content: await readFile(file) });
      } else throw new Error("The staged bundle contains a link or unsupported file.");
    }
  }
  await walk(root);
  return files;
}

export async function readStagedBundle(root: string, hash: string, sourceDirectory: string): Promise<SkillBundle> {
  if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid skill bundle hash.");
  await assertPrivateStore(root);
  const bundle = makeBundle(await loadFiles(join(root, hash)), sourceDirectory);
  if (bundle.sha256 !== hash) throw new Error("Staged skill bundle hash mismatch.");
  return bundle;
}

async function assertPrivateStore(root: string): Promise<void> {
  const info = await lstat(root);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error("The skill store must be private and worker-owned.");
  }
}

export async function stageBundle(root: string, bundle: SkillBundle): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertPrivateStore(root);
  try {
    await readStagedBundle(root, bundle.sha256, ".");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = await mkdtemp(join(root, ".stage-"));
  try {
    const candidate = join(temp, "bundle");
    await materializeBundle(candidate, bundle);
    try {
      await rename(candidate, join(root, bundle.sha256));
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    await readStagedBundle(root, bundle.sha256, ".");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
