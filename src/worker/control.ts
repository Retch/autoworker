import { setTimeout as delay } from "node:timers/promises";
import { resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import type { PilotLimits } from "../config/schema.js";
import { findWorkLink } from "../db/publication.js";
import type { AttemptRef, JobRecord, RuntimeStore, RuntimeTransaction } from "../db/store.js";
import type { DispatchWrite, WorkItem, WorkItemRef } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import {
  applyRevocation, approvalScope, beginApprovalObservation, liveApproval, lockApprovalItem,
} from "../workflows/approval.js";
import { compatibleBinding } from "../workflows/route.js";

export type { AttemptRef } from "../db/store.js";

export interface WriteGuardInput extends AttemptRef {
  /** Answer-only attempts cannot use the repository write permission. */
  effect: "repository" | "reply";
}

export interface WritePermit {
  job: JobRecord;
  /** Accepted routing binding, including the comment workflow's profile. */
  binding: ResolvedBinding;
  /** Implementation workflow which granted approval, possibly a different binding. */
  approvalBinding?: ResolvedBinding;
  /** The exact provider snapshot that passed the live approval check. */
  approvedItem?: WorkItem;
}

type DenialCode =
  | "STALE_ATTEMPT" | "RUN_CANCELLED" | "BINDING_CHANGED" | "APPROVAL_REVOKED"
  | "APPROVAL_CHECK_UNAVAILABLE" | "ACTION_NOT_PERMITTED" | "ACTIVE_REVISION_MOVED";

export class WriteDenied extends Error {
  constructor(readonly code: DenialCode) {
    super(code);
  }
}

export class RunControl {
  constructor(
    private readonly store: RuntimeStore,
    private readonly config: ConfigRepository,
    private readonly providers: ProviderRegistry,
  ) {}

  /** Commit the possibility of a live child before launching it. */
  async recordRunnerStarting(attempt: AttemptRef): Promise<void> {
    await attempt.transaction(async tx => {
      this.checkAttempt(await this.store.getJob(attempt.jobId, tx), attempt);
      await tx.executeSql(`
        UPDATE autoworker.jobs SET runner_started_at = clock_timestamp(), runner_stopped_at = NULL
        WHERE id = $1 AND attempt_id = $2
      `, [attempt.jobId, attempt.attemptId]);
    });
  }

  /** Only after the runner and descendants have stopped. Outcome is finalized separately. */
  async recordRunnerStopped(attempt: AttemptRef): Promise<void> {
    await attempt.settlementTransaction(tx => tx.executeSql(`
      UPDATE autoworker.jobs
      SET runner_stopped_at = COALESCE(runner_stopped_at, clock_timestamp())
      WHERE id = $1 AND attempt_id = $2 AND terminal_at IS NULL
    `, [attempt.jobId, attempt.attemptId]));
  }

  private checkAttempt(job: JobRecord | null, attempt: AttemptRef): asserts job is JobRecord {
    attempt.signal.throwIfAborted();
    if (!job || job.attemptId !== attempt.attemptId) throw new WriteDenied("STALE_ATTEMPT");
    if (job.state === "cancel_requested" || job.state === "cancelled") throw new WriteDenied("RUN_CANCELLED");
    if (job.state !== "running" && job.state !== "publishing") throw new WriteDenied("STALE_ATTEMPT");
  }

  private async checkLocal(
    tx: RuntimeTransaction, attempt: AttemptRef, original: ResolvedBinding, originalJob: JobRecord,
    load: (revision: string) => Promise<ResolvedConfig>, expectedRevision?: string,
  ) {
    const revision = await this.store.getActiveRevision(tx);
    if (!revision) throw new WriteDenied("BINDING_CHANGED");
    if (expectedRevision && revision !== expectedRevision) throw new WriteDenied("ACTIVE_REVISION_MOVED");
    const activeConfig = await load(revision);
    const active = activeConfig.bindings.get(original.binding.id);
    if (!compatibleBinding(original, active)) throw new WriteDenied("BINDING_CHANGED");
    const scope = approvalScope(active, originalJob.workItemIid);
    await lockApprovalItem(tx, scope);
    const job = await this.store.getJob(attempt.jobId, tx);
    this.checkAttempt(job, attempt);
    if (job.configRevision !== originalJob.configRevision || job.bindingId !== scope.bindingId ||
        job.workItemSourceId !== scope.workItemSourceId || job.workItemProjectKey !== scope.workItemProjectKey ||
        job.workItemIid !== scope.workItemIid || job.approvalId !== originalJob.approvalId ||
        job.repositorySourceId !== active.repository.id || job.repositoryKey !== scope.repositoryKey) {
      throw new WriteDenied("BINDING_CHANGED");
    }
    const permit: WritePermit = { job, binding: original };
    if (!job.approvalId) return { permit, revision };
    const approval = await this.store.getApproval(job.approvalId, tx);
    if (!approval) throw new WriteDenied("APPROVAL_REVOKED");
    if (job.action === "follow_up") {
      const link = job.reviewIid && await findWorkLink(tx, job.repositoryKey, { reviewIid: job.reviewIid });
      if (!link || link.implementationBindingId !== approval.bindingId || link.workItemIid !== job.workItemIid ||
          link.workItemProjectKey !== job.workItemProjectKey || link.workItemSourceId !== approval.workItemSourceId) {
        throw new WriteDenied("APPROVAL_REVOKED");
      }
    }
    const approvalConfig = await load(approval.configRevision);
    const originalApproval = approvalConfig.bindings.get(approval.bindingId);
    const activeApproval = activeConfig.bindings.get(approval.bindingId);
    if (!originalApproval?.enabled || originalApproval.workflow.action.type !== "implement" ||
        !compatibleBinding(originalApproval, activeApproval) ||
        (job.action === "implement" && job.bindingId !== approval.bindingId)) {
      throw new WriteDenied("BINDING_CHANGED");
    }
    const approvalItem = approvalScope(activeApproval, job.workItemIid);
    if (approvalItem.workItemProjectKey !== scope.workItemProjectKey || approvalItem.repositoryKey !== scope.repositoryKey ||
        approval.workItemSourceId !== approvalItem.workItemSourceId ||
        approval.workItemProjectKey !== approvalItem.workItemProjectKey ||
        approval.workItemIid !== approvalItem.workItemIid ||
        approval.repositoryKey !== approvalItem.repositoryKey) throw new WriteDenied("APPROVAL_REVOKED");
    permit.approvalBinding = originalApproval;
    return { permit, revision, approval: { scope: approvalItem, binding: activeApproval, id: job.approvalId } };
  }

  /** For runner admission and polling. Use guardedDispatch for actual writes. */
  async assertWriteAllowed(input: WriteGuardInput): Promise<WritePermit> {
    return (await this.authorize(input)).permit;
  }

  /**
   * Bind an actual write to the final queue/app/approval checks. `begin` must
   * synchronously issue fetch or spawn Git on entry and return its response
   * promise. Keep remote preflight between live approval reads. Commit the
   * dispatch marker only after those reads, before the final local checks.
   */
  guardedDispatch(input: WriteGuardInput, preflight?: () => Promise<void>, arm?: () => Promise<void>): DispatchWrite {
    return async <T>(begin: () => Promise<T>) => {
      const { response } = await this.authorize(input, { begin, preflight, arm });
      if (!response) throw new Error("The write was not dispatched.");
      return response;
    };
  }

  private async authorize<T>(
    input: WriteGuardInput,
    write?: { begin: () => Promise<T>; preflight?: () => Promise<void>; arm?: () => Promise<void> },
  ): Promise<{ permit: WritePermit; response?: Promise<T> }> {
    const job = await this.store.getJob(input.jobId);
    this.checkAttempt(job, input);
    if (input.effect === "repository" && (!job.approvalId || (job.action !== "implement" && job.action !== "follow_up"))) {
      throw new WriteDenied("ACTION_NOT_PERMITTED");
    }
    if (input.effect === "reply" && job.noteId === null) throw new WriteDenied("ACTION_NOT_PERMITTED");
    const revisions = new Map<string, ResolvedConfig>();
    const load = async (revision: string) => {
      const cached = revisions.get(revision);
      if (cached) return cached;
      const resolved = resolveConfig(await this.config.loadConfig(revision));
      revisions.set(revision, resolved);
      return resolved;
    };
    const original = (await load(job.configRevision)).bindings.get(job.bindingId);
    if (!original?.enabled) throw new WriteDenied("BINDING_CHANGED");
    const action = original.workflow.action.type;
    if ((job.action === "implement" && action !== "implement") ||
        (job.action === "follow_up" && (action !== "handle_feedback" || job.noteId === null)) ||
        ((job.action === "reply" || job.action === "clarify") && action === "implement")) {
      throw new WriteDenied("ACTION_NOT_PERMITTED");
    }

    const dispatch = async (tx: RuntimeTransaction, permit: WritePermit) => {
      await input.assertQueueClaim(tx);
      input.signal.throwIfAborted();
      const response = write?.begin();
      // Keep the response out of the DB transaction, including immediate rejection.
      void response?.catch(() => {});
      return { permit, response };
    };
    const checkLocal = (tx: RuntimeTransaction, expectedRevision?: string) =>
      this.checkLocal(tx, input, original, job, load, expectedRevision);
    if (!job.approvalId && !write?.preflight && !write?.arm) {
      return input.transaction(async tx => dispatch(tx, (await checkLocal(tx)).permit));
    }
    const initial = await input.transaction(async tx => {
      const local = await checkLocal(tx);
      return {
        revision: local.revision,
        approval: local.approval,
        observedAt: local.approval ? await beginApprovalObservation(tx) : undefined,
      };
    });

    const readLiveApproval = async (observedAt: string | undefined): Promise<WorkItem | undefined> => {
      if (!initial.approval) return;
      const { binding, scope, id } = initial.approval;
      const source = binding.workItems;
      const ref: WorkItemRef = {
        kind: "work_item", sourceId: source.id, projectId: source.projectId, iid: job.workItemIid,
      };
      let item: WorkItem;
      try {
        item = await this.providers.get(source.provider).loadWorkItem(source, ref);
        if (liveApproval(item, ref, binding.workflow.approval.label)) return item;
      } catch {
        throw new WriteDenied("APPROVAL_CHECK_UNAVAILABLE");
      }
      // A cancelled job cannot write, but its observation still applies to sibling jobs.
      const denial = await input.transaction<DenialCode>(async tx => {
        await this.store.getActiveRevision(tx); // Keep the revision → item → job lock order.
        await lockApprovalItem(tx, scope);
        const current = await this.store.getJob(input.jobId, tx);
        if (!current || current.attemptId !== input.attemptId || current.approvalId !== id) {
          throw new WriteDenied("STALE_ATTEMPT");
        }
        const cancelled = current.state === "cancel_requested" || current.state === "cancelled";
        if (!cancelled) this.checkAttempt(current, input);
        if (await this.store.getApproval(id, tx)) {
          await applyRevocation(tx, {
            scope, approvalId: id, reason: "APPROVAL_NOT_LIVE", occurredAt: item.updatedAt, observedAt,
          });
        }
        return cancelled ? "RUN_CANCELLED" : "APPROVAL_REVOKED";
      });
      throw new WriteDenied(denial);
    };

    let approvedItem = await readLiveApproval(initial.observedAt);
    if (write?.preflight) {
      await write.preflight();
      if (initial.approval) {
        const observedAt = await input.transaction(beginApprovalObservation);
        approvedItem = await readLiveApproval(observedAt);
      }
    }
    await write?.arm?.();
    return input.transaction(async tx => {
      const local = await checkLocal(tx, write?.preflight ? initial.revision : undefined);
      local.permit.approvedItem = approvedItem;
      return dispatch(tx, local.permit);
    });
  }

  /** Separate polling loops keep persisted cancellation responsive during slow provider reads. */
  monitor(attempt: AttemptRef, effect: WriteGuardInput["effect"], limits: PilotLimits) {
    const controller = new AbortController();
    const signal = AbortSignal.any([attempt.signal, controller.signal]);
    const poll = async (interval: number, check: () => Promise<void>): Promise<void> => {
      try {
        while (!signal.aborted) {
          await delay(interval * 1000, undefined, { signal });
          await check();
        }
      } catch (error) {
        if (!signal.aborted) controller.abort(error);
      }
    };
    const cancellation = poll(limits.cancellationPollSeconds, async () => {
      await attempt.transaction(async tx => {
        this.checkAttempt(await this.store.getJob(attempt.jobId, tx), { ...attempt, signal });
      });
    });
    const approval = effect === "repository" ? poll(limits.approvalPollSeconds, async () => {
      try {
        // Stop scheduling polls on monitor shutdown, but finish an observation
        // already in flight under the actual queue/lease signal.
        await this.assertWriteAllowed({ ...attempt, effect });
      } catch (error) {
        // A temporary provider outage cannot grant a write. The next guard must revalidate.
        if (!(error instanceof WriteDenied) || error.code !== "APPROVAL_CHECK_UNAVAILABLE") throw error;
      }
    }) : Promise.resolve();
    return {
      signal,
      stop: async () => {
        controller.abort();
        await Promise.all([cancellation, approval]);
      },
    };
  }
}

export function assertWriteAllowed(control: RunControl, input: WriteGuardInput): Promise<WritePermit> {
  return control.assertWriteAllowed(input);
}
