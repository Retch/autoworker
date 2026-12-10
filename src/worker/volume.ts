import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { assertTrustedDirectory } from "../runner/worktree.js";

async function assertPrivateFile(file: FileHandle): Promise<void> {
  const stat = await file.stat();
  if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error("The worker volume identity and lock must be private, worker-owned files.");
  }
}

async function readOrCreateId(root: string): Promise<string> {
  const path = join(root, ".worker-volume-id");
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const id = randomUUID();
    const temporary = join(root, `.worker-volume-id-${id}`);
    await writeFile(temporary, `${id}\n`, { flag: "wx", mode: 0o600, flush: true });
    try {
      await rename(temporary, path);
      const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
    return id;
  }
  try {
    await assertPrivateFile(file);
    if ((await file.stat()).size !== 37) throw new Error("Invalid worker volume identity.");
    const id = (await file.readFile("utf8")).trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id)) throw new Error("Invalid worker volume identity.");
    return id;
  } finally {
    await file.close();
  }
}

/** Linux flock is attached to the inherited open file description, which the worker retains until exit. */
export async function claimWorkerVolume(root: string): Promise<{ id: string; lock: FileHandle }> {
  await assertTrustedDirectory(root);
  const lock = await open(join(root, ".worker.lock"),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    await assertPrivateFile(lock);
    const child = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "ignore", lock.fd],
    });
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error("Could not lock the persistent worker volume; only one worker may use it.");
    return { id: await readOrCreateId(root), lock };
  } catch (error) {
    await lock.close();
    throw error;
  }
}
