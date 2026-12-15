import { createHash } from "node:crypto";
import type { AttemptRef, JobRecord, JobState, RuntimeStore, RuntimeTransaction } from "./store.js";

export type Effect = "push" | "draft" | "reply";

export interface PublicationIntent {
  branch: string | null;
  target: string | null;
  expectedSha: string | null;
  candidateSha: string | null;
  reviewIid: number | null;
  reviewUrl: string | null;
  replyMarker: string | null;
}

export interface PublicationRecord extends PublicationIntent {
  pushedSha: string | null;
  replyNoteId: number | null;
  reviewHeadSha: string | null;
  dispatching: Effect | null;
  outcome: "intent" | "confirmed" | "ambiguous" | "conflict" | "abandoned";
}

export interface WorkLink {
  branch: string;
  workItemSourceId: string;
  workItemProjectKey: string;
  workItemIid: number;
  reviewIid: number;
  implementationBindingId: string | null;
}

export function botBranch(job: Pick<JobRecord, "workItemProjectKey" | "workItemIid">): string {
  const project = createHash("sha256").update(job.workItemProjectKey).digest("hex");
  return `autoworker/${project}/${job.workItemIid}`;
}

export async function findWorkLink(
  tx: RuntimeTransaction, repositoryKey: string, subject: { branch: string } | { reviewIid: number },
): Promise<WorkLink | null> {
  const { rows: [link] } = await tx.executeSql<WorkLink>(`
    SELECT bot_branch AS branch, work_item_source_id AS "workItemSourceId",
           work_item_project_key AS "workItemProjectKey", work_item_iid::float8 AS "workItemIid",
           review_iid::float8 AS "reviewIid", implementation_binding_id AS "implementationBindingId"
    FROM autoworker.work_links
    WHERE repository_key = $1 AND review_iid IS NOT NULL
      AND ($2::text IS NULL OR bot_branch = $2) AND ($3::bigint IS NULL OR review_iid = $3)
  `, [repositoryKey, "branch" in subject ? subject.branch : null, "reviewIid" in subject ? subject.reviewIid : null]);
  return link ?? null;
}

export type TerminalState = Extract<JobState, "succeeded" | "failed" | "cancelled" | "needs_attention">;

export async function inAttempt<T>(
  store: RuntimeStore, attempt: AttemptRef, action: (tx: RuntimeTransaction, job: JobRecord) => Promise<T>,
  phase: "active" | "settlement" = "active",
): Promise<T> {
  const transaction = phase === "settlement" ? attempt.settlementTransaction : attempt.transaction;
  return transaction(async tx => {
    const job = await store.getJob(attempt.jobId, tx);
    if (!job || job.attemptId !== attempt.attemptId) throw new Error("The runtime attempt is no longer current.");
    return action(tx, job);
  });
}

export async function readPublication(
  tx: RuntimeTransaction, jobId: string, lock = false,
): Promise<PublicationRecord | null> {
  const { rows: [publication] } = await tx.executeSql<PublicationRecord>(`
    SELECT bot_branch AS branch, target_branch AS target, expected_branch_sha AS "expectedSha",
           candidate_sha AS "candidateSha", pushed_sha AS "pushedSha", review_iid::float8 AS "reviewIid",
           review_url AS "reviewUrl", reply_marker AS "replyMarker", reply_note_id::float8 AS "replyNoteId",
           review_head_sha AS "reviewHeadSha", dispatching, outcome
    FROM autoworker.publications WHERE job_id = $1${lock ? " FOR UPDATE" : ""}
  `, [jobId]);
  return publication ?? null;
}

export async function insertPublication(
  tx: RuntimeTransaction, job: JobRecord, intent: PublicationIntent,
): Promise<boolean> {
  if (job.state !== "running") return false;
  const { rows } = await tx.executeSql(`
    INSERT INTO autoworker.publications
      (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, review_iid, review_url, reply_marker)
    SELECT $1, $2, $3, $4, $5, $6, $7, $8
    WHERE $5::text IS NULL OR NOT EXISTS (
      SELECT 1 FROM autoworker.publications p JOIN autoworker.jobs j ON j.id = p.job_id
      WHERE j.repository_key = $9 AND p.bot_branch = $2 AND p.candidate_sha IS NOT NULL
        AND p.outcome IN ('intent', 'ambiguous')
        AND (p.dispatching IN ('push', 'draft') OR p.pushed_sha IS NULL OR p.review_iid IS NULL)
    )
    ON CONFLICT DO NOTHING
    RETURNING job_id
  `, [job.id, intent.branch, intent.target, intent.expectedSha, intent.candidateSha, intent.reviewIid,
    intent.reviewUrl, intent.replyMarker, job.repositoryKey]);
  if (!rows.length) return false;
  await tx.executeSql(`
    UPDATE autoworker.jobs SET state = 'publishing' WHERE id = $1 AND attempt_id = $2
  `, [job.id, job.attemptId]);
  return true;
}

export async function armEffect(tx: RuntimeTransaction, job: JobRecord, effect: Effect): Promise<boolean> {
  if (job.state !== "publishing") return false;
  const { rows } = await tx.executeSql(`
    UPDATE autoworker.publications SET dispatching = $2, updated_at = clock_timestamp()
    WHERE job_id = $1 AND dispatching IS NULL AND outcome = 'intent'
      AND CASE $2 WHEN 'push' THEN pushed_sha IS NULL AND candidate_sha IS NOT NULL
                  WHEN 'draft' THEN review_iid IS NULL AND pushed_sha IS NOT NULL
                  WHEN 'reply' THEN reply_note_id IS NULL AND reply_marker IS NOT NULL
          END
    RETURNING job_id
  `, [job.id, effect]);
  return rows.length === 1;
}

export async function clearEffect(tx: RuntimeTransaction, job: JobRecord, effect: Effect): Promise<void> {
  await tx.executeSql(`
    UPDATE autoworker.publications SET dispatching = NULL, updated_at = clock_timestamp()
    WHERE job_id = $1 AND dispatching = $2
  `, [job.id, effect]);
}

/**
 * Settle only a typed rejection of the currently armed request. Marker removal
 * and both terminal outcomes share the attempt's settlement transaction.
 */
export async function finishRejectedEffect(
  store: RuntimeStore, attempt: AttemptRef, effect: Effect, reason: string,
): Promise<TerminalState> {
  return inAttempt(store, attempt, async (tx, job) => {
    if (job.terminalAt || (job.state !== "publishing" && job.state !== "cancel_requested")) {
      throw new Error("The rejected publication is no longer active.");
    }
    const publication = await readPublication(tx, job.id, true);
    if (!publication || publication.outcome !== "intent" || publication.dispatching !== effect) {
      throw new Error("The rejected write does not match the active publication effect.");
    }
    const { rows } = await tx.executeSql(`
      UPDATE autoworker.publications
      SET dispatching = NULL, outcome = 'abandoned', updated_at = clock_timestamp()
      WHERE job_id = $1 AND outcome = 'intent' AND dispatching = $2
      RETURNING job_id
    `, [job.id, effect]);
    if (rows.length !== 1) throw new Error("The rejected write effect changed before settlement.");

    return finishJob(
      tx, job, publication.pushedSha ? "needs_attention" : "failed", reason,
    );
  }, "settlement");
}

export type ObservedEffect =
  | { kind: "push"; sha: string }
  | { kind: "draft"; branch: string; iid: number; url?: string; headSha: string; expectedSha: string }
  | { kind: "reply"; noteId: number };

/** Call under the attempt job lock, including for a cancel-requested job. */
export async function recordEffect(tx: RuntimeTransaction, job: JobRecord, effect: ObservedEffect): Promise<void> {
  const { rows } = await tx.executeSql(`
    UPDATE autoworker.publications
    SET dispatching = NULL, updated_at = clock_timestamp(),
        pushed_sha = COALESCE($3, pushed_sha),
        review_iid = COALESCE($4, review_iid), review_url = COALESCE($5, review_url),
        reply_note_id = COALESCE($6, reply_note_id), review_head_sha = COALESCE($7, review_head_sha)
    WHERE job_id = $1 AND (dispatching = $2 OR
      ($2 = 'reply' AND dispatching IS NULL AND reply_note_id IS NULL AND reply_marker IS NOT NULL))
    RETURNING job_id
  `, [job.id, effect.kind, effect.kind === "push" ? effect.sha : null,
    effect.kind === "draft" ? effect.iid : null, effect.kind === "draft" ? effect.url ?? null : null,
    effect.kind === "reply" ? effect.noteId : null, effect.kind === "draft" ? effect.headSha : null]);
  if (!rows.length) throw new Error("The observed write has no matching publication intent.");
  if (effect.kind === "draft" && effect.headSha !== effect.expectedSha) {
    await recordStep(tx, job, "draft_head_conflict");
  } else if (effect.kind === "draft") {
    const link = await tx.executeSql(`
      INSERT INTO autoworker.work_links
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         review_iid, review_url, implementation_binding_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT DO NOTHING
      RETURNING review_iid
    `, [job.repositoryKey, effect.branch, job.workItemSourceId, job.workItemProjectKey, job.workItemIid,
      effect.iid, effect.url ?? null, job.bindingId]);
    if (!link.rows.length) {
      const existing = await findWorkLink(tx, job.repositoryKey, { branch: effect.branch });
      if (!existing || existing.reviewIid !== effect.iid || existing.workItemSourceId !== job.workItemSourceId ||
          existing.workItemProjectKey !== job.workItemProjectKey || existing.workItemIid !== job.workItemIid) {
        await recordStep(tx, job, "work_link_conflict");
      }
    }
  }
  const step = effect.kind === "push" ? "pushed" : effect.kind === "draft" ? "draft_created" : "reply_posted";
  await recordStep(tx, job, step);
}

export async function recordStep(
  tx: RuntimeTransaction, job: JobRecord, step: string, check?: JobRecord["checkResult"],
): Promise<void> {
  await tx.executeSql(`
    UPDATE autoworker.jobs
    SET completed_steps = CASE WHEN $3 = ANY(completed_steps) THEN completed_steps ELSE array_append(completed_steps, $3) END,
        check_result = COALESCE($4, check_result)
    WHERE id = $1 AND attempt_id = $2 AND terminal_at IS NULL
  `, [job.id, job.attemptId, step, check ?? null]);
}

export async function finishJob(
  tx: RuntimeTransaction, job: JobRecord, requested: TerminalState, reason: string,
  publication?: Exclude<PublicationRecord["outcome"], "intent">,
): Promise<TerminalState> {
  if (job.terminalAt) return job.state as TerminalState;
  const cancelled = job.state === "cancel_requested" && requested !== "needs_attention";
  const stopUnknown = cancelled && !job.runnerStoppedAt && !!job.runnerStartedAt;
  const state = stopUnknown ? "needs_attention" : cancelled ? "cancelled" : requested;
  const reasonCode = stopUnknown ? "RUNNER_STOP_UNCONFIRMED" : cancelled ? job.reasonCode ?? reason : reason;
  if (publication) {
    await tx.executeSql(`
      UPDATE autoworker.publications SET outcome = $2, updated_at = clock_timestamp() WHERE job_id = $1
    `, [job.id, publication]);
  }
  const updated = await tx.executeSql(`
    UPDATE autoworker.jobs SET state = $3, reason_code = $4, terminal_at = clock_timestamp(),
        check_result = COALESCE(check_result, 'not_run')
    WHERE id = $1 AND attempt_id IS NOT DISTINCT FROM $2::uuid AND terminal_at IS NULL
    RETURNING id
  `, [job.id, job.attemptId, state, reasonCode]);
  if (updated.rows.length !== 1) throw new Error("The job outcome could not be settled.");
  return state;
}
