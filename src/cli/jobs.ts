import { setTimeout as delay } from "node:timers/promises";
import { readPublication } from "../db/publication.js";
import type { RuntimeStore } from "../db/store.js";
import type { ConfigRepository } from "../config/revisions.js";
import { createProviderRegistry } from "../providers/registry.js";
import { RunControl } from "../worker/control.js";
import { CliError } from "./errors.js";

function jobId(id: string): string {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id)) {
    throw new CliError("INVALID_JOB_ID", "Specify an Autoworker job UUID.");
  }
  return id.toLowerCase();
}

export async function listJobs(store: RuntimeStore, before?: string) {
  const cursor = before === undefined ? undefined : jobId(before);
  if (cursor && !await store.getJob(cursor)) throw new CliError("JOB_CURSOR_NOT_FOUND", "The cursor job no longer exists.");
  const jobs = await store.listJobs(cursor);
  const more = jobs.length === 51;
  if (more) jobs.pop();
  return { jobs, nextCursor: more ? jobs.at(-1)?.id : null };
}

export async function getJob(store: RuntimeStore, id: string) {
  id = jobId(id);
  return store.transaction(async tx => {
    // Both records should describe one moment, without locking the runner out of its job.
    await tx.executeSql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const job = await store.getJob(id, tx, false);
    if (!job) throw new CliError("JOB_NOT_FOUND", "The job does not exist.");
    return { job, publication: await readPublication(tx, id) };
  });
}

export async function waitForJob(store: RuntimeStore, id: string, timeout: number) {
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 86400) {
    throw new CliError("INVALID_TIMEOUT", "Wait timeout must be a whole number from 0 to 86400 seconds.");
  }
  const deadline = performance.now() + timeout * 1000;
  for (;;) {
    const current = await getJob(store, id);
    if (current.job.terminalAt) return { ...current, timedOut: false };
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { ...current, timedOut: true };
    await delay(Math.min(remaining, 1000));
  }
}

export async function cancelJob(store: RuntimeStore, repo: ConfigRepository, id: string) {
  const changed = await new RunControl(store, repo, createProviderRegistry()).requestCancellation(jobId(id));
  return { ...await getJob(store, id), cancellationChanged: changed };
}
