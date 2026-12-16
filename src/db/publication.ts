import { createHash } from "node:crypto";
import type { AttemptRef, JobRecord, JobState, RuntimeStore, RuntimeTransaction, TerminalState } from "./store.js";
import { providerId } from "./store.js";

export type Effect = "push" | "draft" | "reply";

export interface PublicationIntent {
  branch: string | null;
  target: string | null;
  expectedSha: string | null;
  candidateSha: string | null;
  reviewIid: number | null;
  reviewUrl: string | null;
  replyMarker: string | null;
  /** Existing, independently verified branch head adopted from durable ownership. */
  adoptedSha?: string | null;
  /** A verified open bot MR already exists at the adopted head. */
  adoptedReview?: { iid: number; url?: string; headSha: string } | null;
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
  targetBranch: string | null;
  confirmedSha: string | null;
}

export class WorkLinkConflict extends Error {
  constructor(readonly code: "WORK_LINK_CONFLICT" | "LINKED_BRANCH_UNVERIFIED" = "WORK_LINK_CONFLICT") {
    super(code);
    this.name = "WorkLinkConflict";
  }
}

export interface PendingBotBranch {
  repositoryKey: string;
  branch: string;
  workItemSourceId: string;
  workItemProjectKey: string;
  workItemIid: number;
  implementationBindingId: string;
  confirmedApprovalId: string;
  targetBranch: string;
  confirmedSha: string;
  confirmedJobId: string;
  confirmedAt: string;
}

export class PendingBotBranchConflict extends Error {
  constructor(readonly code:
    | "PENDING_BRANCH_OWNERSHIP_CONFLICT"
    | "PENDING_BRANCH_PUBLICATION_UNRESOLVED" = "PENDING_BRANCH_OWNERSHIP_CONFLICT") {
    super(code === "PENDING_BRANCH_PUBLICATION_UNRESOLVED"
      ? "The pending bot branch has an unsettled publication."
      : "The pending bot branch has conflicting durable ownership.");
    this.name = "PendingBotBranchConflict";
  }
}

export function botBranch(job: Pick<JobRecord, "workItemProjectKey" | "workItemIid">): string {
  const project = createHash("sha256").update(job.workItemProjectKey).digest("hex");
  return `autoworker/${project}/${job.workItemIid}`;
}

export async function findPendingBotBranch(
  tx: RuntimeTransaction, repositoryKey: string, branch: string, lock = false,
): Promise<PendingBotBranch | null> {
  const { rows: [row] } = await tx.executeSql<Omit<PendingBotBranch, "workItemIid"> & { workItemIid: string }>(`
    SELECT repository_key AS "repositoryKey", bot_branch AS branch,
           work_item_source_id AS "workItemSourceId", work_item_project_key AS "workItemProjectKey",
           work_item_iid::text AS "workItemIid", implementation_binding_id AS "implementationBindingId",
           confirmed_approval_id AS "confirmedApprovalId",
           target_branch AS "targetBranch", confirmed_sha AS "confirmedSha",
           confirmed_job_id AS "confirmedJobId", confirmed_at::text AS "confirmedAt"
    FROM autoworker.pending_bot_branches
    WHERE repository_key = $1 AND bot_branch = $2${lock ? " FOR UPDATE" : ""}
  `, [repositoryKey, branch]);
  return row ? { ...row, workItemIid: providerId(row.workItemIid) } : null;
}

export async function hasUnresolvedBranchPublication(
  tx: RuntimeTransaction, repositoryKey: string, branch: string,
): Promise<boolean> {
  const { rows } = await tx.executeSql(`
    SELECT 1
    FROM autoworker.publications p
    JOIN autoworker.jobs j ON j.id = p.job_id
    WHERE j.repository_key = $1 AND p.bot_branch = $2
      AND (p.dispatching IS NOT NULL OR p.outcome IN ('intent', 'ambiguous'))
    LIMIT 1
  `, [repositoryKey, branch]);
  return rows.length > 0;
}

function samePendingOwner(existing: PendingBotBranch, job: JobRecord, target: string): boolean {
  return existing.repositoryKey === job.repositoryKey &&
    existing.branch === botBranch(job) &&
    existing.workItemSourceId === job.workItemSourceId &&
    existing.workItemProjectKey === job.workItemProjectKey &&
    existing.workItemIid === job.workItemIid &&
    existing.implementationBindingId === job.bindingId &&
    existing.targetBranch === target;
}

/** Record only a confirmed implementation push, preserving first-writer ownership. */
export async function recordPendingBotBranch(
  tx: RuntimeTransaction, job: JobRecord, branch: string, target: string, confirmedSha: string,
  expectedPreviousSha: string | null,
): Promise<void> {
  if (job.action !== "implement" || job.reviewIid !== null || !job.approvalId || branch !== botBranch(job) ||
      !target || !/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(confirmedSha) ||
      (expectedPreviousSha !== null && !/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(expectedPreviousSha))) {
    throw new PendingBotBranchConflict();
  }
  const values = [
    job.repositoryKey, branch, job.workItemSourceId, job.workItemProjectKey, job.workItemIid,
    job.bindingId, target, confirmedSha, job.id,
  ];
  if (expectedPreviousSha === null) {
    const inserted = await tx.executeSql(`
      INSERT INTO autoworker.pending_bot_branches
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         implementation_binding_id, confirmed_approval_id, target_branch, confirmed_sha, confirmed_job_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (repository_key, bot_branch) DO NOTHING
      RETURNING repository_key
    `, [...values.slice(0, 6), job.approvalId, ...values.slice(6)]);
    if (inserted.rows.length === 1) return;
  }

  const existing = await findPendingBotBranch(tx, job.repositoryKey, branch, true);
  if (!existing) throw new PendingBotBranchConflict();
  if (samePendingOwner(existing, job, target) && existing.confirmedSha === confirmedSha) return;
  if (!samePendingOwner(existing, job, target) || existing.confirmedSha !== expectedPreviousSha) {
    throw new PendingBotBranchConflict();
  }

  const advanced = await tx.executeSql(`
    UPDATE autoworker.pending_bot_branches
    SET confirmed_approval_id = $3, confirmed_sha = $4, confirmed_job_id = $5,
        confirmed_at = clock_timestamp()
    WHERE repository_key = $1 AND bot_branch = $2 AND confirmed_sha = $6
    RETURNING repository_key
  `, [
    job.repositoryKey, branch, job.approvalId, confirmedSha, job.id, expectedPreviousSha,
  ]);
  if (advanced.rows.length !== 1) throw new PendingBotBranchConflict();
}

/** Retire only the exact pending head linked to a confirmed draft MR. */
export async function retirePendingBotBranch(
  tx: RuntimeTransaction, repositoryKey: string, branch: string, confirmedSha: string,
): Promise<boolean> {
  const { rows } = await tx.executeSql(`
    DELETE FROM autoworker.pending_bot_branches
    WHERE repository_key = $1 AND bot_branch = $2 AND confirmed_sha = $3
    RETURNING repository_key
  `, [repositoryKey, branch, confirmedSha]);
  return rows.length === 1;
}

export async function findWorkLink(
  tx: RuntimeTransaction, repositoryKey: string, subject: { branch: string } | { reviewIid: number },
): Promise<WorkLink | null> {
  const { rows: [link] } = await tx.executeSql<WorkLink>(`
    SELECT bot_branch AS branch, work_item_source_id AS "workItemSourceId",
           work_item_project_key AS "workItemProjectKey", work_item_iid::float8 AS "workItemIid",
           review_iid::float8 AS "reviewIid", implementation_binding_id AS "implementationBindingId",
           target_branch AS "targetBranch", confirmed_sha AS "confirmedSha"
    FROM autoworker.work_links
    WHERE repository_key = $1 AND review_iid IS NOT NULL
      AND ($2::text IS NULL OR bot_branch = $2) AND ($3::bigint IS NULL OR review_iid = $3)
  `, [repositoryKey, "branch" in subject ? subject.branch : null, "reviewIid" in subject ? subject.reviewIid : null]);
  return link ?? null;
}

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
  const adoptedSha = intent.adoptedSha ?? null;
  if (adoptedSha) {
    if (job.action !== "implement" || job.reviewIid !== null || !job.approvalId ||
        !intent.branch || !intent.target ||
        intent.expectedSha !== adoptedSha ||
        (intent.adoptedReview && intent.adoptedReview.headSha !== adoptedSha)) {
      throw new PendingBotBranchConflict();
    }
    const pending = await findPendingBotBranch(tx, job.repositoryKey, intent.branch, true);
    if (!pending || !samePendingOwner(pending, job, intent.target) ||
        pending.confirmedApprovalId === job.approvalId || pending.confirmedSha !== adoptedSha) {
      throw new PendingBotBranchConflict();
    }
    if (await hasUnresolvedBranchPublication(tx, job.repositoryKey, intent.branch)) {
      throw new PendingBotBranchConflict("PENDING_BRANCH_PUBLICATION_UNRESOLVED");
    }
  } else if (intent.adoptedReview) {
    throw new PendingBotBranchConflict();
  }
  const { rows } = await tx.executeSql(`
    INSERT INTO autoworker.publications
      (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, pushed_sha,
       review_iid, review_url, review_head_sha, reply_marker)
    SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
    WHERE $5::text IS NULL OR NOT EXISTS (
      SELECT 1 FROM autoworker.publications p JOIN autoworker.jobs j ON j.id = p.job_id
      WHERE j.repository_key = $11 AND p.bot_branch = $2 AND p.candidate_sha IS NOT NULL
        AND p.outcome IN ('intent', 'ambiguous')
        AND (p.dispatching IN ('push', 'draft') OR p.pushed_sha IS NULL OR p.review_iid IS NULL)
    )
    ON CONFLICT DO NOTHING
    RETURNING job_id
  `, [
    job.id, intent.branch, intent.target, intent.expectedSha, intent.candidateSha, adoptedSha,
    intent.adoptedReview?.iid ?? intent.reviewIid,
    intent.adoptedReview?.url ?? intent.reviewUrl,
    intent.adoptedReview?.headSha ?? null,
    intent.replyMarker,
    job.repositoryKey,
  ]);
  if (!rows.length) return false;
  const changed = await tx.executeSql(`
    UPDATE autoworker.jobs SET state = 'publishing' WHERE id = $1 AND attempt_id = $2
    RETURNING id
  `, [job.id, job.attemptId]);
  if (changed.rows.length !== 1) throw new Error("The publication attempt changed before its intent was saved.");
  if (adoptedSha && intent.branch && intent.adoptedReview) {
    await recordStep(tx, job, "pending_branch_adopted");
    const linked = await linkDraftReview(
      tx, job, intent.branch, intent.adoptedReview.iid, intent.target ?? "", adoptedSha,
      intent.adoptedReview.url,
    );
    if (!linked) {
      await recordStep(tx, job, "work_link_conflict");
    } else {
      if (!await retirePendingBotBranch(tx, job.repositoryKey, intent.branch, adoptedSha)) {
        throw new PendingBotBranchConflict();
      }
      await recordStep(tx, job, "draft_created");
    }
  } else if (adoptedSha) {
    await recordStep(tx, job, "pending_branch_adopted");
  }
  return true;
}

/** Verify ownership against the recorded push, not the possibly changed MR head. */
async function lockDraftOwner(tx: RuntimeTransaction, job: JobRecord, publication: PublicationRecord) {
  if (job.action !== "implement" || job.reviewIid !== null || publication.reviewIid !== null) return null;
  const { branch, target, pushedSha } = publication;
  if (!branch || !target || !pushedSha) throw new PendingBotBranchConflict();
  const owner = await findPendingBotBranch(tx, job.repositoryKey, branch, true);
  if (!owner || !samePendingOwner(owner, job, target) || owner.confirmedSha !== pushedSha) {
    throw new PendingBotBranchConflict();
  }
  return owner;
}

export async function armEffect(tx: RuntimeTransaction, job: JobRecord, effect: Effect): Promise<boolean> {
  if (job.state !== "publishing") return false;
  if (effect === "draft") {
    const publication = await readPublication(tx, job.id, true);
    if (!publication) return false;
    await lockDraftOwner(tx, job, publication);
  }
  const { rows } = await tx.executeSql(`
    UPDATE autoworker.publications SET dispatching = $2, updated_at = clock_timestamp()
    WHERE job_id = $1 AND dispatching IS NULL AND outcome = 'intent'
      AND CASE $2 WHEN 'push' THEN candidate_sha IS NOT NULL AND pushed_sha IS DISTINCT FROM candidate_sha
                  WHEN 'draft' THEN review_iid IS NULL AND pushed_sha IS NOT NULL
                  WHEN 'reply' THEN reply_note_id IS NULL AND reply_marker IS NOT NULL
          END
    RETURNING job_id
  `, [job.id, effect]);
  return rows.length === 1;
}

async function linkDraftReview(
  tx: RuntimeTransaction, job: JobRecord, branch: string, reviewIid: number,
  targetBranch: string, confirmedSha: string, reviewUrl?: string,
): Promise<boolean> {
  if (!targetBranch || targetBranch.trim() !== targetBranch ||
      !/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(confirmedSha)) {
    throw new WorkLinkConflict("LINKED_BRANCH_UNVERIFIED");
  }
  const { rows } = await tx.executeSql(`
    INSERT INTO autoworker.work_links
      (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
       review_iid, review_url, implementation_binding_id, target_branch, confirmed_sha)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT DO NOTHING
    RETURNING review_iid
  `, [job.repositoryKey, branch, job.workItemSourceId, job.workItemProjectKey, job.workItemIid,
    reviewIid, reviewUrl ?? null, job.bindingId, targetBranch, confirmedSha]);
  if (rows.length === 1) return true;
  const existing = await findWorkLink(tx, job.repositoryKey, { branch });
  return !!existing && existing.reviewIid === reviewIid &&
    existing.branch === branch &&
    existing.workItemSourceId === job.workItemSourceId &&
    existing.workItemProjectKey === job.workItemProjectKey &&
    existing.workItemIid === job.workItemIid &&
    (job.action !== "implement" || existing.implementationBindingId === job.bindingId) &&
    existing.targetBranch === targetBranch &&
    existing.confirmedSha === confirmedSha;
}

/** Advance linked evidence only for a provider-confirmed push from the exact stored head. */
async function advanceLinkedHead(
  tx: RuntimeTransaction, job: JobRecord, before: PublicationRecord, newSha: string,
): Promise<void> {
  const { branch, target, expectedSha, reviewIid } = before;
  if (!branch || !target || !expectedSha || !reviewIid) throw new WorkLinkConflict("LINKED_BRANCH_UNVERIFIED");
  const { rows } = await tx.executeSql(`
    UPDATE autoworker.work_links
    SET confirmed_sha = $9
    WHERE repository_key = $1 AND bot_branch = $2
      AND work_item_source_id = $3 AND work_item_project_key = $4 AND work_item_iid = $5
      AND review_iid = $6 AND target_branch = $7 AND confirmed_sha = $8
      AND ($10::text IS NULL OR implementation_binding_id = $10)
    RETURNING review_iid
  `, [
    job.repositoryKey, branch, job.workItemSourceId, job.workItemProjectKey, job.workItemIid,
    reviewIid, target, expectedSha, newSha, job.action === "implement" ? job.bindingId : null,
  ]);
  if (rows.length !== 1) throw new WorkLinkConflict();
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

async function confirmDraft(
  tx: RuntimeTransaction, job: JobRecord, before: PublicationRecord,
  effect: Extract<ObservedEffect, { kind: "draft" }>,
): Promise<string> {
  const owner = await lockDraftOwner(tx, job, before);
  if (effect.headSha !== effect.expectedSha || effect.expectedSha !== before.pushedSha ||
      effect.branch !== before.branch) return "draft_head_conflict";

  const linked = await linkDraftReview(
    tx, job, effect.branch, effect.iid, before.target ?? "", effect.headSha, effect.url,
  );
  if (!linked) return "work_link_conflict";
  if (owner && !await retirePendingBotBranch(tx, owner.repositoryKey, owner.branch, owner.confirmedSha)) {
    // A locked row disappearing is a storage failure: roll back the entire transaction.
    throw new Error("The locked pending branch could not be retired.");
  }
  return "draft_created";
}

/** Call under the attempt job lock, including for a cancel-requested job. */
export async function recordEffect(tx: RuntimeTransaction, job: JobRecord, effect: ObservedEffect): Promise<void> {
  const before = await readPublication(tx, job.id, true);
  if (!before) throw new Error("The observed write has no matching publication intent.");
  if (before.dispatching !== effect.kind &&
      !(effect.kind === "reply" && before.dispatching === null && before.replyNoteId === null && before.replyMarker)) {
    throw new Error("The observed write has no matching publication intent.");
  }
  if (effect.kind === "push") {
    if (before.candidateSha !== effect.sha ||
        !/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(effect.sha)) {
      throw new Error("The observed push does not match its candidate.");
    }
    if (before.reviewIid !== null) {
      // Use the publication's verified link even when the implementation job
      // itself has no reviewIid (for example, a linked implementation retry).
      await advanceLinkedHead(tx, job, before, effect.sha);
    } else if (job.action === "implement" && job.reviewIid === null &&
        before.branch && before.target &&
        !await findWorkLink(tx, job.repositoryKey, { branch: before.branch })) {
      // Establish/advance durable ownership before mutating publication evidence.
      // A conflict leaves the armed marker intact for either direct or settled recovery.
      await recordPendingBotBranch(tx, job, before.branch, before.target, effect.sha, before.expectedSha);
    }
  }
  const step = effect.kind === "draft" ? await confirmDraft(tx, job, before, effect)
    : effect.kind === "push" ? "pushed" : "reply_posted";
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
  if (rows.length !== 1) throw new Error("The observed write has no matching publication intent.");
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
