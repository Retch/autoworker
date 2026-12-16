import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Db } from "pg-boss";
import { COMMIT_SHA, type RevisionPointerStore } from "../config/revisions.js";
import type { EventType } from "../config/schema.js";

export interface RuntimeTransaction extends Db {
  executeSql<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

export function wrapBossTransaction(tx: Db): RuntimeTransaction {
  return {
    async executeSql<Row>(text: string, values?: unknown[]): Promise<{ rows: Row[] }> {
      return tx.executeSql(text, values);
    },
  };
}

export async function inTransaction<T>(pool: Pool, action: (tx: RuntimeTransaction) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    return await transactionOn(client, action, error => { releaseError = error; });
  } finally {
    client.release(releaseError);
  }
}

async function transactionOn<T>(
  client: PoolClient, action: (tx: RuntimeTransaction) => Promise<T>, discard: (error: Error) => void,
): Promise<T> {
  const tx: RuntimeTransaction = {
    async executeSql<Row>(text: string, values?: unknown[]): Promise<{ rows: Row[] }> {
      const result = await client.query(text, values);
      return { rows: Array.isArray(result) ? [] : result.rows };
    },
  };
  try {
    await client.query("BEGIN");
    const result = await action(tx);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard(new Error("Could not roll back runtime transaction."));
    }
    throw error;
  }
}

export type DeliveryState = "pending" | "processed" | "ignored" | "failed";
export type TerminalDeliveryState = Exclude<DeliveryState, "pending">;

export interface InboxDelivery {
  id: string;
  sourceId: string;
  providerDeliveryId: string;
  configRevision: string;
  receivedAt: Date;
  eventType: EventType | null;
  state: DeliveryState;
  rawPayload: Buffer | null;
}

interface AcceptedDeliveryMetadata {
  sourceId: string;
  providerDeliveryId: string;
  configRevision: string;
}

export type NewDelivery = AcceptedDeliveryMetadata & (
  | { eventType: EventType; body: Buffer }
  | { ignoredReason: string }
);

export interface NewJob {
  /** Accepted action route, including the comment workflow for follow-ups. */
  bindingId: string;
  /** Separate implementation approval scope, referenced by generation ID. */
  approvalId?: string;
  workItemSourceId: string;
  workItemProjectKey: string;
  workItemIid: number;
  repositorySourceId: string;
  repositoryKey: string;
  reviewIid?: number;
  comment?: { subject: "work_item" | "review"; noteId: number; actorId: number; bodySha: string };
  action: "implement" | "follow_up" | "reply";
  notBefore: Date;
}

export type JobState =
  | "waiting" | "running" | "publishing" | "succeeded"
  | "cancel_requested" | "cancelled" | "failed" | "needs_attention";

export type TerminalState = Extract<JobState, "succeeded" | "cancelled" | "failed" | "needs_attention">;
export type JobOutcome = TerminalState | "retry";

type TerminalRunQueueState = "cancelled" | "completed" | "failed" | "missing";
type RunLeaseResult<T> = { acquired: false } | { acquired: true; value: T };
export type SettledPublicationHandler = (tx: RuntimeTransaction, job: JobRecord) => Promise<void>;

export interface RunLease {
  signal: AbortSignal;
  transaction<T>(action: (tx: RuntimeTransaction) => Promise<T>): Promise<T>;
}

export interface AttemptRef extends RunLease {
  jobId: string;
  attemptId: string;
  /** Recheck pg-boss within the current lease transaction, including expiry. */
  assertQueueClaim(tx: RuntimeTransaction): Promise<void>;
  /** Job and repository lease still held; only for recording observations or finishing after queue expiry. */
  settlementTransaction<T>(action: (tx: RuntimeTransaction) => Promise<T>): Promise<T>;
}

export interface ApprovalRecord {
  bindingId: string;
  configRevision: string;
  workItemSourceId: string;
  workItemProjectKey: string;
  workItemIid: number;
  repositoryKey: string;
}

// Session and transaction advisory locks use the same PostgreSQL key space.
const runLockKey = "hashtextextended(($1::uuid)::text, 52499714)";
const repositoryLockKey = "hashtextextended($1::text, 52499716)";

export interface JobRecord extends Omit<NewJob, "approvalId" | "reviewIid" | "comment" | "action"> {
  /** Previously queued clarification jobs run with reply-only permissions. */
  action: NewJob["action"] | "clarify";
  id: string;
  configRevision: string;
  deliveryId: string | null;
  approvalId: string | null;
  reviewIid: number | null;
  commentSubject: "work_item" | "review" | null;
  noteId: number | null;
  commentActorId: number | null;
  commentBodySha: string | null;
  state: JobState;
  reasonCode: string | null;
  attemptId: string | null;
  startedAt: Date | null;
  runnerStartedAt: Date | null;
  cancelRequestedAt: Date | null;
  cancelReasonCode: string | null;
  runnerStoppedAt: Date | null;
  completedSteps: string[];
  checkResult: "passed" | "failed" | "not_run" | null;
  createdAt: Date;
  terminalAt: Date | null;
}

interface JobRow extends Omit<JobRecord, "workItemIid" | "reviewIid" | "noteId" | "commentActorId"> {
  workItemIid: string;
  reviewIid: string | null;
  noteId: string | null;
  commentActorId: string | null;
}

const jobColumns = `
  id, config_revision AS "configRevision", delivery_id AS "deliveryId",
  approval_id AS "approvalId", binding_id AS "bindingId",
  work_item_source_id AS "workItemSourceId", work_item_project_key AS "workItemProjectKey",
  work_item_iid::text AS "workItemIid", repository_source_id AS "repositorySourceId",
  repository_key AS "repositoryKey", review_iid::text AS "reviewIid",
  comment_subject AS "commentSubject", note_id::text AS "noteId", action,
  comment_actor_id::text AS "commentActorId", comment_body_sha AS "commentBodySha",
  not_before AS "notBefore", state, reason_code AS "reasonCode", attempt_id AS "attemptId",
  started_at AS "startedAt", runner_started_at AS "runnerStartedAt",
  cancel_requested_at AS "cancelRequestedAt", cancel_reason_code AS "cancelReasonCode",
  runner_stopped_at AS "runnerStoppedAt", completed_steps AS "completedSteps",
  check_result AS "checkResult", created_at AS "createdAt", terminal_at AS "terminalAt"
`;

export function providerId(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid stored provider ID.");
  return value;
}

function jobRecord(row: JobRow): JobRecord {
  return {
    ...row,
    workItemIid: providerId(row.workItemIid),
    reviewIid: row.reviewIid === null ? null : providerId(row.reviewIid),
    noteId: row.noteId === null ? null : providerId(row.noteId),
    commentActorId: row.commentActorId === null ? null : providerId(row.commentActorId),
  };
}

function retentionSeconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
    throw new Error("Runtime retention must be a positive number of seconds.");
  }
  return value;
}

export interface RuntimeRetention {
  /** After terminal processing; deleting a delivery ends its deduplication window. */
  deliveryDedupSeconds: number;
  /** Resolved terminal jobs and their publication intents; needs_attention and work links survive. */
  jobHistorySeconds: number;
}

export type ActiveRevisionChange = (
  tx: RuntimeTransaction,
  previous: string | null,
  next: string,
) => Promise<void>;

export class RuntimeStore implements RevisionPointerStore {
  constructor(
    private readonly pool: Pool,
    private readonly onActiveRevisionChange?: ActiveRevisionChange,
  ) {}

  transaction<T>(action: (tx: RuntimeTransaction) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, action);
  }

  /** One persistent worker volume is bound to this runtime database. Never rebind implicitly. */
  async bindWorkerVolume(id: string): Promise<void> {
    await this.transaction(async tx => {
      await tx.executeSql("INSERT INTO autoworker.worker_volume (id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
      const { rows: [volume] } = await tx.executeSql<{ id: string }>("SELECT id FROM autoworker.worker_volume WHERE singleton");
      if (volume?.id !== id) throw new Error("This database is bound to a different persistent worker volume.");
    });
  }

  async getActiveRevision(tx?: RuntimeTransaction): Promise<string | null> {
    const statement = "SELECT revision FROM autoworker.active_revision WHERE singleton";
    const locked = tx ? await tx.executeSql<{ revision: string | null }>(`${statement} FOR SHARE`) : undefined;
    const result = locked ?? await this.pool.query<{ revision: string | null }>(statement);
    if (!result.rows[0]) throw new Error("The active revision pointer is missing.");
    return result.rows[0].revision;
  }

  async compareAndSetActiveRevision(expected: string | null, revision: string, onChange?: ActiveRevisionChange): Promise<boolean> {
    if (!COMMIT_SHA.test(revision) || (expected !== null && !COMMIT_SHA.test(expected))) {
      throw new Error("The revision pointer requires full Git commit SHAs.");
    }
    return this.transaction(async tx => {
      const { rows } = await tx.executeSql(`
        UPDATE autoworker.active_revision
        SET revision = $2
        WHERE singleton AND revision IS NOT DISTINCT FROM $1
        RETURNING revision
      `, [expected, revision]);
      if (rows.length === 0) return false;
      if (expected !== revision) {
        await onChange?.(tx, expected, revision);
        if (this.onActiveRevisionChange !== onChange) await this.onActiveRevisionChange?.(tx, expected, revision);
      }
      return true;
    });
  }

  async insertDelivery(tx: RuntimeTransaction, input: NewDelivery): Promise<string | null> {
    const id = randomUUID();
    const ignored = "ignoredReason" in input;
    const result = await tx.executeSql<{ id: string }>(`
      INSERT INTO autoworker.deliveries
        (id, source_id, provider_delivery_id, config_revision, event_type, state, reason_code, raw_payload, terminal_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $6 = 'ignored' THEN clock_timestamp() END)
      ON CONFLICT (source_id, provider_delivery_id) DO NOTHING
      RETURNING id
    `, [
      id, input.sourceId, input.providerDeliveryId, input.configRevision,
      ignored ? null : input.eventType, ignored ? "ignored" : "pending",
      ignored ? input.ignoredReason : null, ignored ? null : input.body,
    ]);
    return result.rows[0]?.id ?? null;
  }

  async lockDelivery(tx: RuntimeTransaction, id: string): Promise<InboxDelivery | null> {
    const result = await tx.executeSql<InboxDelivery>(`
      SELECT id, source_id AS "sourceId", provider_delivery_id AS "providerDeliveryId",
             config_revision AS "configRevision", received_at AS "receivedAt",
             event_type AS "eventType", state, raw_payload AS "rawPayload"
      FROM autoworker.deliveries WHERE id = $1 FOR UPDATE
    `, [id]);
    return result.rows[0] ?? null;
  }

  async finishDelivery(tx: RuntimeTransaction, id: string, state: TerminalDeliveryState, reasonCode?: string): Promise<void> {
    await tx.executeSql(`
      UPDATE autoworker.deliveries
      SET state = $2, reason_code = $3, raw_payload = NULL, terminal_at = clock_timestamp()
      WHERE id = $1 AND state = 'pending'
    `, [id, state, reasonCode ?? null]);
  }

  /**
   * Called in the delivery consumer's transaction before enqueueRun. The
   * revision comes from the inbox, so processing never substitutes today's
   * active revision for the one the dispatcher accepted.
   */
  async insertJob(tx: RuntimeTransaction, deliveryId: string, input: NewJob): Promise<JobRecord> {
    const result = await tx.executeSql<JobRow>(`
      INSERT INTO autoworker.jobs
        (id, delivery_id, config_revision, approval_id, binding_id,
         work_item_source_id, work_item_project_key, work_item_iid,
         repository_source_id, repository_key, review_iid, comment_subject, note_id, action, not_before,
         comment_actor_id, comment_body_sha)
      SELECT $1, id, config_revision, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
      FROM autoworker.deliveries WHERE id = $2 AND state = 'pending'
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1 FROM autoworker.approval_generations a
          WHERE a.id = $3 AND a.revoked_at IS NULL
            AND a.work_item_project_key = $6 AND a.work_item_iid = $7 AND a.repository_key = $9
            AND ($13 <> 'implement' OR (a.binding_id = $4 AND a.work_item_source_id = $5))
        ))
      RETURNING ${jobColumns}
    `, [
      randomUUID(), deliveryId, input.approvalId ?? null, input.bindingId, input.workItemSourceId,
      input.workItemProjectKey, input.workItemIid, input.repositorySourceId, input.repositoryKey,
      input.reviewIid ?? null, input.comment?.subject ?? null, input.comment?.noteId ?? null, input.action, input.notBefore,
      input.comment?.actorId ?? null, input.comment?.bodySha ?? null,
    ]);
    const row = result.rows[0];
    if (!row) throw new Error("The delivery is not pending or its approval does not match the job.");
    return jobRecord(row);
  }

  async getJob(id: string, tx?: RuntimeTransaction, lock = true): Promise<JobRecord | null> {
    const statement = `SELECT ${jobColumns} FROM autoworker.jobs WHERE id = $1`;
    const result = tx
      ? await tx.executeSql<JobRow>(lock ? `${statement} FOR UPDATE` : statement, [id])
      : await this.pool.query<JobRow>(statement, [id]);
    return result.rows[0] ? jobRecord(result.rows[0]) : null;
  }

  async listJobs(before?: string, limit = 51): Promise<JobRecord[]> {
    const { rows } = await this.pool.query<JobRow>(`
      SELECT ${jobColumns} FROM autoworker.jobs
      WHERE $1::uuid IS NULL OR (created_at, id) < (
        SELECT created_at, id FROM autoworker.jobs WHERE id = $1
      )
      ORDER BY created_at DESC, id DESC LIMIT $2
    `, [before ?? null, limit]);
    return rows.map(jobRecord);
  }

  async getApproval(id: string, tx: RuntimeTransaction): Promise<ApprovalRecord | null> {
    const { rows: [row] } = await tx.executeSql<Omit<ApprovalRecord, "workItemIid"> & { workItemIid: string }>(`
      SELECT binding_id AS "bindingId", config_revision AS "configRevision",
             work_item_source_id AS "workItemSourceId", work_item_project_key AS "workItemProjectKey",
             work_item_iid::text AS "workItemIid", repository_key AS "repositoryKey"
      FROM autoworker.approval_generations WHERE id = $1 AND revoked_at IS NULL
    `, [id]);
    return row ? { ...row, workItemIid: providerId(row.workItemIid) } : null;
  }

  /** Call in the lease transaction after locking the pg-boss attempt row. */
  async claimRun(tx: RuntimeTransaction, id: string): Promise<string | null> {
    const attemptId = randomUUID();
    const claimed = await tx.executeSql(`
      UPDATE autoworker.jobs j
      SET attempt_id = $2,
          started_at = CASE WHEN state IN ('cancel_requested', 'publishing') THEN started_at ELSE clock_timestamp() END,
          check_result = CASE WHEN state IN ('cancel_requested', 'publishing') THEN check_result END,
          completed_steps = CASE WHEN state IN ('cancel_requested', 'publishing') THEN completed_steps ELSE '{}'::text[] END,
          state = CASE WHEN state IN ('waiting', 'running') THEN 'running' ELSE state END
      WHERE id = $1 AND state IN ('waiting', 'running', 'publishing', 'cancel_requested')
        AND (state = 'cancel_requested' OR not_before <= clock_timestamp())
        AND (state = 'cancel_requested' OR NOT EXISTS (
          SELECT 1 FROM autoworker.publications p JOIN autoworker.jobs other ON other.id = p.job_id
          WHERE other.repository_key = j.repository_key AND other.id <> j.id AND p.dispatching IS NOT NULL
        ))
      RETURNING id
    `, [id, attemptId]);
    return claimed.rows.length ? attemptId : null;
  }

  /**
   * Reserve the job and, for consumers, the repository across the handler and
   * abort cleanup. Settlement transactions share the session owning the locks.
   */
  async withRunLease<T>(id: string, run: (lease: RunLease) => Promise<T>, repositoryKey?: string): Promise<RunLeaseResult<T>> {
    const client = await this.pool.connect();
    const controller = new AbortController();
    const sessionLost = new Error("The runtime run lease session was lost.");
    const abort = () => controller.abort(sessionLost);
    client.on("error", abort);
    client.on("end", abort);
    const locks = repositoryKey
      ? [{ key: repositoryLockKey, value: repositoryKey }, { key: runLockKey, value: id }]
      : [{ key: runLockKey, value: id }];
    const acquired: typeof locks = [];
    let closed = false;
    let discard: Error | undefined;
    let pending = Promise.resolve();
    const lease: RunLease = {
      signal: controller.signal,
      transaction<T>(action: (tx: RuntimeTransaction) => Promise<T>): Promise<T> {
        const result = pending.then(() => {
          controller.signal.throwIfAborted();
          if (closed) throw sessionLost;
          return transactionOn(client, async tx => {
            const value = await action(tx);
            controller.signal.throwIfAborted();
            return value;
          }, error => {
            discard = error;
            abort();
          });
        });
        pending = result.then(() => {}, () => {});
        return result;
      },
    };
    try {
      for (const lock of locks) {
        const { rows } = await client.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock(${lock.key}) AS locked`, [lock.value],
        );
        if (!rows[0]?.locked) return { acquired: false };
        acquired.push(lock);
      }
      controller.signal.throwIfAborted();
      const value = await run(lease);
      controller.signal.throwIfAborted();
      return { acquired: true, value };
    } catch (error) {
      if (acquired.length !== locks.length) discard = sessionLost;
      throw error;
    } finally {
      closed = true;
      await pending;
      for (const lock of acquired.reverse()) {
        if (controller.signal.aborted) break;
        try {
          const { rows } = await client.query<{ unlocked: boolean }>(
            `SELECT pg_advisory_unlock(${lock.key}) AS unlocked`, [lock.value],
          );
          if (!rows[0]?.unlocked) discard = sessionLost;
        } catch {
          discard = sessionLost;
        }
      }
      client.removeListener("error", abort);
      client.removeListener("end", abort);
      client.release(discard ?? (controller.signal.aborted ? sessionLost : undefined));
    }
  }

  async listNonterminalRunIds(after?: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT id FROM autoworker.jobs
      WHERE terminal_at IS NULL AND ($1::uuid IS NULL OR id > $1)
      ORDER BY id LIMIT 100
    `, [after ?? null]);
    return rows.map(({ id }) => id);
  }

  async reconcileRun(
    id: string,
    inspectQueue: (tx: RuntimeTransaction) => Promise<TerminalRunQueueState | null>,
    reconcilePublication?: SettledPublicationHandler,
  ): Promise<boolean> {
    return this.transaction(async tx => {
      const { rows: [candidate] } = await tx.executeSql<{ repositoryKey: string }>(`
        SELECT repository_key AS "repositoryKey" FROM autoworker.jobs WHERE id = $1 AND terminal_at IS NULL
      `, [id]);
      if (!candidate) return false;
      const repositoryLease = await tx.executeSql<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(${repositoryLockKey}) AS locked`, [candidate.repositoryKey],
      );
      if (!repositoryLease.rows[0]?.locked) return false;
      const lease = await tx.executeSql<{ locked: boolean }>(
        `SELECT pg_try_advisory_xact_lock(${runLockKey}) AS locked`, [id],
      );
      if (!lease.rows[0]?.locked) return false;
      const { rows: [job] } = await tx.executeSql<{
        state: JobState;
         runnerStopUnconfirmed: boolean;
      }>(`
         SELECT state, (runner_started_at IS NOT NULL AND runner_stopped_at IS NULL) AS "runnerStopUnconfirmed"
        FROM autoworker.jobs
        WHERE id = $1 AND terminal_at IS NULL
        FOR UPDATE SKIP LOCKED
      `, [id]);
      if (!job) return false;
      const queueState = await inspectQueue(tx);
      if (!queueState) return false;

      const publication = await tx.executeSql("SELECT job_id FROM autoworker.publications WHERE job_id = $1", [id]);
      if (publication.rows.length) {
        if (!reconcilePublication) return false;
        const current = await this.getJob(id, tx);
        if (!current) return false;
        await reconcilePublication(tx, current);
        return true;
      }
      let state: "needs_attention" | "cancelled" | "failed";
      let reason: string;
      if (job.state === "publishing") {
        state = "needs_attention";
        reason = "PUBLICATION_RECONCILIATION_REQUIRED";
      } else if (job.state === "cancel_requested") {
        state = job.runnerStopUnconfirmed ? "needs_attention" : "cancelled";
        reason = state === "cancelled" ? "RUN_CANCELLED" : "RUNNER_STOP_UNCONFIRMED";
      } else if (queueState === "completed") {
        state = "needs_attention";
        reason = "RUN_QUEUE_COMPLETED_WITHOUT_OUTCOME";
      } else {
        const blocked = await tx.executeSql(`
          SELECT 1 FROM autoworker.publications p JOIN autoworker.jobs j ON j.id = p.job_id
          WHERE j.repository_key = $1 AND p.dispatching IS NOT NULL LIMIT 1
        `, [candidate.repositoryKey]);
        state = blocked.rows.length ? "needs_attention" : "failed";
        reason = blocked.rows.length ? "REPOSITORY_WRITE_UNRESOLVED" : `RUN_QUEUE_${queueState.toUpperCase()}`;
      }
      await tx.executeSql(`
        UPDATE autoworker.jobs
        SET state = $2, reason_code = CASE WHEN $2 = 'cancelled' THEN COALESCE(reason_code, $3) ELSE $3 END,
            terminal_at = clock_timestamp()
        WHERE id = $1 AND terminal_at IS NULL
      `, [id, state, reason]);
      return true;
    });
  }

  async purgeRuntimeHistory(settings: RuntimeRetention): Promise<{ deliveries: number; jobs: number }> {
    const dedup = retentionSeconds(settings.deliveryDedupSeconds);
    const history = retentionSeconds(settings.jobHistorySeconds);
    return this.transaction(async tx => {
      const jobs = await tx.executeSql(`
        DELETE FROM autoworker.jobs
        WHERE state <> 'needs_attention' AND terminal_at < clock_timestamp() - make_interval(secs => $1)
        RETURNING id
      `, [history]);
      const deliveries = await tx.executeSql(`
        DELETE FROM autoworker.deliveries
        WHERE terminal_at < clock_timestamp() - make_interval(secs => $1)
        RETURNING id
      `, [dedup]);
      return { deliveries: deliveries.rows.length, jobs: jobs.rows.length };
    });
  }
}
