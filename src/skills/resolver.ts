import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { makeBundle, MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, type SkillBundle, type SkillFile } from "./bundle.js";
import { remoteLocation, skillPath, type RemoteSkill } from "./catalog.js";

const runFile = promisify(execFile);
const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

async function git(directory: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<Buffer> {
  try {
    const { stdout } = await runFile("/usr/bin/git", [
      "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false", ...args,
    ], {
      cwd: directory, encoding: "buffer", maxBuffer, timeout: 120_000, killSignal: "SIGKILL",
      env: {
        PATH: "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_LITERAL_PATHSPECS: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout;
  } catch {
    throw new Error(`Could not ${args[0]} the skill Git object or repository.`);
  }
}

const decodeTree = (output: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(output).split("\0").filter(Boolean);

export async function readGitSkill(repository: string, commit: string, directory: string): Promise<SkillBundle> {
  skillPath(directory);
  if (!fullCommit.test(commit)) throw new Error("Skills require a full Git commit SHA.");
  // Address the directory as a tree; the supplied path is never a revision or pathspec option.
  const tree = directory === "." ? `${commit}^{tree}` : `${commit}:${directory}`;
  const entries = decodeTree(await git(repository, ["ls-tree", "-r", "-z", "-l", tree]));
  if (entries.length > MAX_BUNDLE_FILES) throw new Error("The skill bundle contains too many files.");
  const files: SkillFile[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const [mode, type, object, size] = entry.slice(0, tab).trim().split(/\s+/u);
    const path = skillPath(entry.slice(tab + 1));
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      throw new Error("Skill bundles cannot contain links, submodules, or special files.");
    }
    bytes += Number(size);
    if (!Number.isSafeInteger(bytes) || bytes > MAX_BUNDLE_BYTES) throw new Error("The skill bundle is too large.");
    files.push({ path, mode, content: await git(repository, ["cat-file", "blob", object], MAX_BUNDLE_BYTES) });
  }
  return makeBundle(files, directory);
}

export async function fetchRemoteSkill(source: RemoteSkill, pinnedCommit?: string) {
  const location = remoteLocation(source);
  const directory = await mkdtemp(join(tmpdir(), "autoworker-skill-"));
  try {
    const ref = pinnedCommit ?? (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(source.ref) ? source.ref.toLowerCase() : source.ref);
    if (pinnedCommit && !fullCommit.test(pinnedCommit)) throw new Error("Invalid locked skill commit.");
    const target = fullCommit.test(ref) ? ref : ref === "latest" ? "HEAD" : `refs/tags/${ref}`;
    if (target.startsWith("refs/")) await git(directory, ["check-ref-format", target]);
    await git(directory, ["init", "--bare", "--template=", ...(ref.length === 64 && fullCommit.test(ref)
      ? ["--object-format=sha256"] : []), "."]);
    await git(directory, ["fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--",
      `https://github.com/${location.repository}.git`, target]);
    const commit = (await git(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString().trim();
    if (!fullCommit.test(commit) || (fullCommit.test(ref) && ref !== commit)) throw new Error("Unexpected skill commit.");
    let selected = location.directory;
    if (selected === undefined) {
      const files = decodeTree(await git(directory, ["ls-tree", "-r", "-z", "--name-only", commit]));
      const candidates = files.filter(path => basename(path) === "SKILL.md")
        .map(path => dirname(path)).filter(path => basename(path) === location.name ||
          (path === "." && basename(location.repository) === location.name));
      if (candidates.length !== 1) throw new Error("The skills.sh directory is missing or ambiguous in its repository.");
      [selected] = candidates;
    }
    const bundle = await readGitSkill(directory, commit, selected);
    if (location.name !== undefined && location.name !== bundle.name) throw new Error("Unexpected skills.sh skill name.");
    return { repository: location.repository, directory: selected, commit, bundle };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
