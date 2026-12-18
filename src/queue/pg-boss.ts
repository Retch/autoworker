import type { JobResult, PgBoss, QueueOptions } from "pg-boss";
import { DEFAULT_LIMITS, type PilotLimits } from "../config/schema.js";
import {
  wrapBossTransaction, type AttemptRef, type InboxDelivery, type JobOutcome, type RuntimeStore, type RuntimeTransaction,
  type SettledPublicationHandler,
} from "../db/store.js";

export const EVENT_QUEUE = "autoworker-events";
export const FAILED_EVENT_QUEUE = "autoworker-events-failed";
export const RUN_QUEUE = "autoworker-runs";

interface EventPayload {
  deliveryId: string;
}

interface RunPayload {
  jobId: string;
}

export interface QueueRetention {
  /** Queue backlog lifetime, measured from eligibility (including retries). */
  pendingSeconds: number;
  /** Lifetime of completed and failed pg-boss metadata. */
  terminalSeconds: number;
}

export type EventDisposition = { state: "processed" } | { state: "ignored" | "failed"; reasonCode: string };
export type EventHandler = (
  tx: RuntimeTransaction,
  delivery: InboxDelivery & { rawPayload: Buffer },
  signal: AbortSignal,
) => Promise<EventDisposition>;

export interface RunAttempt {
  queueJobId: string;
  retryCount: number;
  retryLimit: number;
  signal: AbortSignal;
  ownership: AttemptRef;
}

/** Return the durable application outcome; this queue owns its mapping to pg-boss results. */
export type RunHandler = (jobId: string, attempt: RunAttempt) => Promise<JobOutcome>;

export function runOutcomeToQueueResult(jobId: string, outcome: JobOutcome | undefined): JobResult {
  switch (outcome) {
    case "retry":
      return { id: jobId, status: "failed" };
    case "failed":
    case "needs_attention":
      return { id: jobId, status: "deadletter" };
    case "succeeded":
    case "cancelled":
    case undefined:
      return { id: jobId, status: "completed" };
  }
}

const retryOptions = {
  retryLimit: 3,
  retryDelay: 5,
  retryDelayMax: 60,
  retryBackoff: true,
};

function timeLimits(limits: Pick<PilotLimits, "queueExpirySeconds" | "queueHeartbeatSeconds">): QueueOptions {
  return { expireInSeconds: limits.queueExpirySeconds, heartbeatSeconds: limits.queueHeartbeatSeconds };
}

export class RuntimeQueue {
  private registeringRun = false;
  private readonly queueSchema: string;

  /** Use the same PostgreSQL schema as the PgBoss instance. */
  constructor(private readonly boss: PgBoss, queueSchema = "pgboss") {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(queueSchema)) throw new Error("Invalid pg-boss schema.");
    this.queueSchema = `"${queueSchema}"`;
  }

  /** Call after pg-boss schema setup, from the deployment's migration owner. */
  async configureQueues(retention: QueueRetention): Promise<void> {
    if ([retention.pendingSeconds, retention.terminalSeconds].some(value =>
      !Number.isSafeInteger(value) || value < 1 || value > 2147483647
    )) throw new Error("Queue retention must use positive seconds.");
    const options = {
      ...retryOptions,
      ...timeLimits(DEFAULT_LIMITS),
      retentionSeconds: retention.pendingSeconds,
      deleteAfterSeconds: retention.terminalSeconds,
    };
    const definitions = [
      { name: FAILED_EVENT_QUEUE, policy: "standard", options },
      { name: EVENT_QUEUE, policy: "standard", options: { ...options, deadLetter: FAILED_EVENT_QUEUE } },
      { name: RUN_QUEUE, policy: "singleton", options },
    ] as const;
    for (const queue of definitions) {
      await this.boss.createQueue(queue.name, { ...queue.options, policy: queue.policy });
      if ((await this.boss.getQueue(queue.name))?.policy !== queue.policy) {
        throw new Error(`Queue ${queue.name} has an incompatible policy.`);
      }
      await this.boss.updateQueue(queue.name, {
        ...queue.options,
        deadLetter: "deadLetter" in queue.options ? queue.options.deadLetter : null,
      });
    }
  }

  async enqueueEvent(tx: RuntimeTransaction, deliveryId: string): Promise<void> {
    const data: EventPayload = { deliveryId };
    if (!await this.boss.send(EVENT_QUEUE, data, { id: deliveryId, db: tx })) {
      throw new Error("pg-boss did not insert the event job.");
    }
  }

  async enqueueRun(
    tx: RuntimeTransaction,
    jobId: string,
    notBefore: Date,
    repositoryKey: string,
    limits: Pick<PilotLimits, "queueExpirySeconds" | "queueHeartbeatSeconds"> = DEFAULT_LIMITS,
  ): Promise<void> {
    if (!repositoryKey || !Number.isFinite(notBefore.getTime())) {
      throw new Error("Run jobs require an eligible time and a canonical repository key.");
    }
    const stored = await tx.executeSql(`
      SELECT id FROM autoworker.jobs
      WHERE id = $1 AND not_before = $2 AND repository_key = $3 AND state = 'waiting'
    `, [jobId, notBefore, repositoryKey]);
    if (stored.rows.length !== 1) throw new Error("Run scheduling must match the persisted job.");
    const data: RunPayload = { jobId };
    const id = await this.boss.send(RUN_QUEUE, data, {
      ...timeLimits(limits),
      id: jobId,
      db: tx,
      startAfter: notBefore,
      group: { id: repositoryKey },
      singletonKey: repositoryKey,
    });
    if (!id) throw new Error("pg-boss did not insert the run job.");
  }

  /** Run independently of coding jobs, in a trusted process with provider read access. */
  registerEventConsumer(store: RuntimeStore, handle: EventHandler): Promise<string> {
    const options = { batchSize: 1, localConcurrency: 1, transactional: true } as const;
    return this.boss.work<EventPayload, void, typeof options>(EVENT_QUEUE, options, async ([job], db) => {
      const tx = wrapBossTransaction(db);
      try {
        await store.getActiveRevision(tx);
        const delivery = await store.lockDelivery(tx, job.data.deliveryId);
        if (!delivery?.rawPayload || delivery.state !== "pending") return;
        const outcome = await handle(tx, { ...delivery, rawPayload: delivery.rawPayload }, job.signal);
        await store.finishDelivery(tx, delivery.id, outcome.state, "reasonCode" in outcome ? outcome.reasonCode : undefined);
      } catch {
        // pg-boss persists handler failures; never include payload or provider errors there.
        throw new Error("Autoworker event processing failed.");
      }
    });
  }

  /** Register alongside the event consumer to scrub raw payload after exhausted retries. */
  registerFailedEventConsumer(store: RuntimeStore): Promise<string> {
    const options = { batchSize: 1, localConcurrency: 1, transactional: true } as const;
    return this.boss.work<EventPayload, void, typeof options>(FAILED_EVENT_QUEUE, options, async ([job], db) => {
      await store.finishDelivery(wrapBossTransaction(db), job.data.deliveryId, "failed", "EVENT_RETRIES_EXHAUSTED");
    });
  }

  /**
   * Reconcile a bounded page after outages or queue TTL expiry. Run periodically,
   * following nextCursor until absent, including when a page repairs zero rows.
   */
  async reconcilePendingEvents(
    store: RuntimeStore,
    after?: string,
  ): Promise<{ repaired: number; nextCursor?: string }> {
    if (!await this.boss.getQueue(EVENT_QUEUE)) throw new Error("The event queue is not configured.");
    return store.transaction(async tx => {
      const { rows } = await tx.executeSql<{ id: string }>(`
        SELECT id FROM autoworker.deliveries
        WHERE state = 'pending' AND ($1::uuid IS NULL OR id > $1)
        ORDER BY id LIMIT 100
      `, [after ?? null]);
      let repaired = 0;
      for (const { id } of rows) {
        const delivery = await store.lockDelivery(tx, id);
        if (delivery?.state !== "pending") continue;
        const [job] = await this.boss.findJobs<EventPayload>(EVENT_QUEUE, { id, db: tx });
        if (!job || job.state === "failed" || job.state === "cancelled" || job.state === "completed") {
          await store.finishDelivery(tx, id, "failed", job?.state === "failed" ? "EVENT_RETRIES_EXHAUSTED" : "EVENT_QUEUE_TERMINATED");
          repaired++;
        }
      }
      return { repaired, nextCursor: rows.length === 100 ? rows.at(-1)?.id : undefined };
    });
  }

  /**
   * Sweep a page of app runs after pg-boss has settled or expired them.
   * Follow nextCursor to exhaustion, then start a fresh sweep on the next tick.
   */
  async reconcileRuns(
    store: RuntimeStore, after?: string, reconcilePublication?: SettledPublicationHandler,
  ): Promise<{ repaired: number; nextCursor?: string }> {
    if (!await this.boss.getQueue(RUN_QUEUE)) throw new Error("The run queue is not configured.");
    const ids = await store.listNonterminalRunIds(after);
    let repaired = 0;
    for (const id of ids) {
      const changed = await store.reconcileRun(id, async tx => {
        const [job] = await this.boss.findJobs<RunPayload>(RUN_QUEUE, { id, db: tx });
        if (!job) return "missing";
        if (job.state === "completed" || job.state === "cancelled" || job.state === "failed") return job.state;
        return null;
      }, reconcilePublication);
      if (changed) repaired++;
    }
    return { repaired, nextCursor: ids.length === 100 ? ids.at(-1) : undefined };
  }

  /** Register exactly once per worker. The singleton key adds a database constraint per repository. */
  async registerRunConsumer(store: RuntimeStore, handle: RunHandler): Promise<string> {
    if (this.registeringRun) throw new Error("This worker already has a coding consumer.");
    this.registeringRun = true;
    try {
      const options = {
        batchSize: 1,
        localConcurrency: 1,
        groupConcurrency: 1,
        includeMetadata: true,
        perJobResults: true,
      } as const;
      return await this.boss.work<RunPayload, void, typeof options>(RUN_QUEUE, options, async ([job]): Promise<JobResult[]> => {
        let outcome: JobOutcome | undefined;
        try {
          if (job.id !== job.data.jobId) throw new Error("The run queue job does not match the runtime job.");
          const run = await store.getJob(job.id);
          if (!run || run.terminalAt) return [runOutcomeToQueueResult(job.id, undefined)];
          const lease = await store.withRunLease(job.id, async session => {
            const signal = AbortSignal.any([job.signal, session.signal]);
            let startedToken: string | null = null;
            const assertQueueClaim = async (tx: RuntimeTransaction): Promise<void> => {
              signal.throwIfAborted();
              // pg-boss 12.41 updates this row on claim, timeout, heartbeat expiry and settlement.
              // Retain full timestamp precision after matching the handler's millisecond metadata.
              const { rows: [current] } = await tx.executeSql<{ started: string }>(`
                SELECT started_on::text AS started FROM ${this.queueSchema}.job
                WHERE name = $1 AND id = $2 AND state = 'active' AND retry_count = $3
                  AND date_trunc('milliseconds', started_on) = $4::timestamptz
                  AND ($5::timestamptz IS NULL OR started_on = $5)
                  AND started_on + expire_seconds * interval '1 second' > clock_timestamp()
                  AND (heartbeat_seconds IS NULL OR
                    heartbeat_on + heartbeat_seconds * interval '1 second' > clock_timestamp())
                FOR UPDATE
              `, [RUN_QUEUE, job.id, job.retryCount, job.startedOn, startedToken]);
              if (!current) throw new Error("The pg-boss run claim is no longer current.");
              startedToken = current.started;
              signal.throwIfAborted();
            };
            const transaction: AttemptRef["transaction"] = action => session.transaction(async tx => {
              await assertQueueClaim(tx);
              return action(tx);
            });
            const claimed = await transaction(async tx => {
              const attemptId = await store.claimRun(tx, job.id);
              if (attemptId) return { attemptId };
              const run = await store.getJob(job.id, tx);
              return run && !run.terminalAt ? "retry" : undefined;
            });
            if (!claimed || claimed === "retry") return claimed;
            const ownership: AttemptRef = {
              jobId: job.id, attemptId: claimed.attemptId, signal, transaction, assertQueueClaim,
              settlementTransaction: session.transaction,
            };
            return handle(job.id, {
              queueJobId: job.id, retryCount: job.retryCount, retryLimit: job.retryLimit, signal, ownership,
            });
          }, run.repositoryKey);
          outcome = lease.acquired ? lease.value : "retry";
        } catch {
          // Neither output nor error messages from the trusted runner go into pg-boss.
          outcome = "retry";
        }
        return [runOutcomeToQueueResult(job.id, outcome)];
      });
    } catch (error) {
      this.registeringRun = false;
      throw error;
    }
  }
}
