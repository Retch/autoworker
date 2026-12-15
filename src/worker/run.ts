import type { FileHandle } from "node:fs/promises";
import { resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository, ConfigSnapshot } from "../config/revisions.js";
import {
  finishJob, inAttempt,
  insertPublication, PendingBotBranchConflict, readPublication, recordStep,
  type PublicationIntent, type PublicationRecord, type TerminalState,
} from "../db/publication.js";
import type { AttemptRef, JobRecord, RuntimeStore } from "../db/store.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { RunHandler, RuntimeQueue } from "../queue/pg-boss.js";
import { runAgent } from "../runner/acp-stdio.js";
import { assertRunnerAvailable, RunnerError } from "../runner/process.js";
import { ReviewHeadChanged, Worktrees } from "../runner/worktree.js";
import { prepareProfileSkills } from "../skills/lock.js";
import { runCheck } from "./check.js";
import { commentTarget, JobBlocked, replyMarker, taskPrompt } from "./context.js";
import { selectBranch, type BranchSelection } from "./branch.js";
import { RunControl, WriteDenied } from "./control.js";
import { commitChanges } from "./git.js";
import { verifyPendingBotBranch } from "./pending-branch.js";
import { Publisher, type PublicationResult } from "./publish.js";
import { claimWorkerVolume } from "./volume.js";

export type JobOutcome = PublicationResult;

interface RunInput {
  readonly job: JobRecord;
  readonly attempt: AttemptRef;
  readonly binding: ResolvedBinding;
  readonly snapshot: ConfigSnapshot;
  readonly resolved: ResolvedConfig;
  readonly publication: PublicationRecord | null;
  readonly allowRetry: boolean;
}

export interface WorkerDependencies {
  store: RuntimeStore;
  config: ConfigRepository;
  providers: ProviderRegistry;
  /** Private, persistent volume shared by successive instances of the single worker service. */
  runtimeDirectory: string;
  readModelKey(providerId: string): string | undefined | Promise<string | undefined>;
  onRunnerCleanupUnconfirmed?: () => void;
}

export class RunWorker {
  readonly control: RunControl;
  private readonly publisher: Publisher;
  private readonly worktrees: Worktrees;
  private volumeLock?: FileHandle;

  constructor(private readonly deps: WorkerDependencies) {
    const { store, config, providers, runtimeDirectory } = deps;
    this.control = new RunControl(store, config, providers);
    this.worktrees = new Worktrees(runtimeDirectory, providers);
    this.publisher = new Publisher({ store, config, providers, control: this.control, worktrees: this.worktrees });
  }

  async register(queue: RuntimeQueue, recover?: () => Promise<void>): Promise<string> {
    if (this.volumeLock) throw new Error("The runtime worker is already registered.");
    const volume = await claimWorkerVolume(this.deps.runtimeDirectory);
    try {
      await this.deps.store.bindWorkerVolume(volume.id);
      this.volumeLock = volume.lock;
      await this.cleanupWorktrees();
      await recover?.();
      return await queue.registerRunConsumer(this.deps.store, this.handle);
    } catch (error) {
      this.volumeLock = undefined;
      await volume.lock.close();
      throw error;
    }
  }

  private assertVolumeOwned(): void {
    if (!this.volumeLock) throw new Error("Register the worker with its persistent volume first.");
  }

  reconcile(queue: RuntimeQueue, after?: string) {
    this.assertVolumeOwned();
    return queue.reconcileRuns(this.deps.store, after, (tx, job) => this.publisher.reconcileSettled(tx, job));
  }

  async cleanupWorktrees(): Promise<void> {
    this.assertVolumeOwned();
    assertRunnerAvailable();
    const { store } = this.deps;
    await this.worktrees.reconcile(async (id, remove) => {
      const repositoryKey = (await store.getJob(id))?.repositoryKey;
      await store.withRunLease(id, async lease => {
        const job = await lease.transaction(tx => store.getJob(id, tx));
        if (!job || job.terminalAt) await remove();
      }, repositoryKey);
    });
  }

  private readonly handle: RunHandler = async (id, attempt) => {
    try {
      const outcome = await this.runJob(id, attempt.ownership, attempt.retryCount < attempt.retryLimit);
      if (outcome === "retry") return "retry";
      if (outcome === "failed" || outcome === "needs_attention") return "terminal_failure";
    } finally {
      try {
        assertRunnerAvailable();
      } catch {
        this.deps.onRunnerCleanupUnconfirmed?.();
      }
    }
  };

  private finish(attempt: AttemptRef, state: TerminalState, reason: string): Promise<TerminalState> {
    return inAttempt(this.deps.store, attempt, (tx, job) => finishJob(tx, job, state, reason), "settlement");
  }

  private async cleanupSettled(input: RunInput): Promise<void> {
    const canRemove = await inAttempt(this.deps.store, input.attempt, async (_tx, current) =>
      !!current.terminalAt && (!current.runnerStartedAt || !!current.runnerStoppedAt), "settlement");
    if (canRemove) {
      await this.worktrees.removeJob({ source: input.binding.repository }, input.job.id).catch(() => {});
    }
  }

  async runJob(jobId: string, attempt: AttemptRef, allowRetry = true): Promise<JobOutcome> {
    this.assertVolumeOwned();
    if (jobId !== attempt.jobId) throw new Error("Mismatched run attempt.");
    const { store, config, providers } = this.deps;
    const initial = await inAttempt(store, attempt, async (tx, job) => ({
      job, publication: await readPublication(tx, job.id),
    }));
    const { job } = initial;
    if (job.terminalAt) return job.state as TerminalState;
    if (job.state === "cancel_requested" && !initial.publication) {
      return this.finish(attempt, "cancelled", "RUN_CANCELLED");
    }
    const snapshot = await config.loadConfig(job.configRevision);
    const resolved = resolveConfig(snapshot);
    const binding = resolved.bindings.get(job.bindingId);
    if (!binding) return this.finish(attempt, "needs_attention", "BINDING_CHANGED");
    const input: RunInput = {
      job, attempt, binding, snapshot, resolved, publication: initial.publication, allowRetry,
    };
    let outcome: JobOutcome | undefined;
    try {
      outcome = await this.runOwned(input);
    } catch (error) {
      attempt.signal.throwIfAborted();
      // Publication owns effect reconciliation; a DB or lease error must leave its intent intact.
      if (await inAttempt(store, attempt, tx => readPublication(tx, job.id))) throw error;
      if (error instanceof RunnerError && error.code === "ACP_CLEANUP_UNCONFIRMED") {
        this.deps.onRunnerCleanupUnconfirmed?.();
        outcome = await this.finish(attempt, "needs_attention", "RUNNER_STOP_UNCONFIRMED");
      } else if (error instanceof JobBlocked) {
        outcome = await this.finish(attempt, "needs_attention", error.code);
      } else if (error instanceof PendingBotBranchConflict) {
        outcome = await this.finish(attempt, "needs_attention", error.code);
      } else if (error instanceof ReviewHeadChanged) {
        outcome = await this.finish(attempt, "needs_attention", "REMOTE_BRANCH_CHANGED");
      } else if (error instanceof RunnerError) {
        outcome = await this.finish(attempt, "failed", error.code);
      } else if (error instanceof WriteDenied &&
          !["APPROVAL_CHECK_UNAVAILABLE", "ACTIVE_REVISION_MOVED"].includes(error.code)) {
        outcome = await this.finish(attempt, "cancelled", error.code);
      } else {
        const current = await inAttempt(store, attempt, async (_tx, owned) => owned);
        if (current.state === "cancel_requested") {
          outcome = await this.finish(attempt, "cancelled", "RUN_CANCELLED");
        } else {
          const reason = error instanceof WriteDenied ? error.code : "RUN_PREPARATION_FAILED";
          outcome = allowRetry ? "retry" : await this.finish(attempt, "failed", reason);
        }
      }
    } finally {
      if (outcome && outcome !== "retry" && !attempt.signal.aborted) {
        await this.cleanupSettled(input).catch(() => {});
      }
    }
    if (!outcome) throw new Error("The run completed without an outcome.");
    return outcome;
  }

  private async runOwned(input: RunInput): Promise<JobOutcome> {
    const { job, attempt, binding, snapshot, resolved, publication, allowRetry } = input;
    const { store, providers } = this.deps;
    const repository = { source: binding.repository };
    if (publication) return this.publisher.resumePublication(job.id, attempt, allowRetry);
    if (job.state === "publishing") {
      return this.finish(attempt, "needs_attention", "PUBLICATION_INTENT_MISSING");
    }
    const coding = job.action === "implement" || job.action === "follow_up";
    const effect = coding ? "repository" : "reply";
    await this.control.assertWriteAllowed({ ...attempt, effect });
    assertRunnerAvailable();
    await this.worktrees.removeJob(repository, job.id);
    const monitor = this.control.monitor(attempt, effect, resolved.limits);
    let intent: PublicationIntent | undefined;
    let branchSelection: BranchSelection | undefined;
    let verifiedPending: Extract<BranchSelection, { kind: "pending" }>["verified"] | null = null;
    let checkResult: JobRecord["checkResult"] = "not_run";
    let runnerStarted = false;
    let preserveWorktree = false;
    try {
      branchSelection = await selectBranch({
        job, binding, providers, store, attempt, worktrees: this.worktrees,
      });
      const { branch, context } = branchSelection;
      verifiedPending = branchSelection.kind === "pending" ? branchSelection.verified : null;
      const { review } = context;
      const marker = context.comment ? replyMarker(binding, job) : null;
      if (marker) {
        const { source, ref } = commentTarget(binding, job);
        const existing = await providers.get(source.provider).findOrReplyToThread(source, ref, { kind: "find_reply", marker });
        if (existing.kind === "reply") return this.finish(attempt, "succeeded", "COMMENT_ALREADY_ANSWERED");
      }
      let target = branchSelection.kind === "linked"
        ? branchSelection.link.targetBranch ?? review?.targetBranch ?? null
        : review?.targetBranch ?? verifiedPending?.ownership.targetBranch ?? null;
      let candidateSha: string | null = null;
      let replyBody: string | null = null;
      if (verifiedPending?.review) {
        intent = {
          branch, target, expectedSha: verifiedPending.ownership.confirmedSha, candidateSha: null,
          reviewIid: null, reviewUrl: null, replyMarker: null,
          adoptedSha: verifiedPending.ownership.confirmedSha,
          adoptedReview: {
            iid: verifiedPending.review.ref.iid,
            url: verifiedPending.review.url,
            headSha: verifiedPending.review.headSha,
          },
        };
      } else if (job.action === "clarify") {
        replyBody = "Could you clarify what you need? Use `@autoworker explain …` for an answer or `@autoworker fix …` to request a change.";
      } else if (job.replyTemplate === "approval_required") {
        replyBody = "I did not make changes. A fix needs a live implementation approval on the linked work item and an enabled feedback workflow.";
      } else {
        const base = review
          ? await this.worktrees.fetchBase(repository, {
              reviewIid: review.ref.iid,
              expectedSha: branchSelection.kind === "linked" && coding
                ? branchSelection.link.confirmedSha ?? review.headSha
                : review.headSha,
            })
          : verifiedPending
            ? { sha: verifiedPending.baseSha, defaultBranch: verifiedPending.ownership.targetBranch }
            : await this.worktrees.fetchBase(repository);
        target ??= base.defaultBranch;
        const skills = await prepareProfileSkills(snapshot, binding.profile.id);
        const modelApiKey = await this.deps.readModelKey(binding.profile.model.split("/")[0]);
        const worktree = await this.worktrees.prepareWorktree(repository, base.sha, job.id);
        await this.control.recordRunnerStarting(attempt);
        runnerStarted = true;
        monitor.signal.throwIfAborted();
        const deadlineAt = performance.now() + resolved.limits.codingDeadlineSeconds * 1000;
        const result = await runAgent({
          worktree, runner: resolved.main.runner, model: binding.profile.model, modelApiKey,
          mode: coding ? "code" : "answer", instructions: binding.profile.instructions,
          task: taskPrompt(job, context), skills, deadlineSeconds: resolved.limits.codingDeadlineSeconds,
        }, monitor.signal);
        monitor.signal.throwIfAborted();
        if (result.stopReason !== "end_turn") throw new RunnerError(`ACP_${result.stopReason.toUpperCase()}`);
        await inAttempt(store, attempt, (tx, current) => recordStep(tx, current, "agent_completed"));
        if (coding) {
          await this.worktrees.finishEditing(worktree);
          candidateSha = await commitChanges(worktree);
          const check = binding.workflow.action.check;
          const checkSha = candidateSha ?? verifiedPending?.ownership.confirmedSha;
          if (checkSha && check) {
            const checkWorktree = await this.worktrees.prepareCheckCheckout(repository, worktree, checkSha);
            const timeout = AbortSignal.timeout(Math.max(1, Math.floor(deadlineAt - performance.now())));
            try {
              checkResult = await runCheck(checkWorktree, check, AbortSignal.any([monitor.signal, timeout])) ? "passed" : "failed";
            } catch (error) {
              if (!timeout.aborted || monitor.signal.aborted || error instanceof RunnerError) throw error;
              checkResult = "failed";
            }
          }
          await inAttempt(store, attempt, (tx, current) => recordStep(tx, current,
            checkResult === "not_run" ? "changes_inspected" : "check_completed", checkResult));
          if (job.action === "follow_up") {
            replyBody = candidateSha ? "I pushed the requested update to this merge request."
              : "I inspected the current merge request and found no changes to publish.";
          }
        } else {
          // Quote model output so it cannot issue GitLab quick actions; suppress model-generated mentions.
          const answer = result.output.trim().slice(0, 12000).replaceAll("@", "@\u200B");
          replyBody = answer ? answer.split(/\r\n?|\n/u).map(line => `> ${line}`).join("\n")
            : "I could not produce an answer from the available context.";
        }
      }
      monitor.signal.throwIfAborted();
      if (checkResult === "failed") return this.finish(attempt, "failed", "CHECK_FAILED");
      if (candidateSha) await this.worktrees.pinCandidate(repository, job.id, candidateSha);
      if (replyBody) await this.worktrees.stageReply(repository, job.id, replyBody);
      if (!intent) {
        intent = {
          branch, target,
          expectedSha: branchSelection.kind === "linked" && coding
            ? branchSelection.link.confirmedSha ?? review?.headSha ?? null
            : review?.headSha ?? verifiedPending?.ownership.confirmedSha ?? null,
          candidateSha, reviewIid: review?.ref.iid ?? null, reviewUrl: review?.url ?? null,
          replyMarker: replyBody ? marker : null,
          adoptedSha: verifiedPending?.ownership.confirmedSha ?? null,
        };
      }
    } catch (error) {
      preserveWorktree = error instanceof RunnerError && error.code === "ACP_CLEANUP_UNCONFIRMED";
      throw error;
    } finally {
      await monitor.stop();
      if (runnerStarted && !preserveWorktree) await this.control.recordRunnerStopped(attempt);
    }
    const publicationIntent = intent;
    if (!publicationIntent) throw new Error("Run preparation completed without a publication intent.");
    if (!publicationIntent.candidateSha && !publicationIntent.replyMarker && !publicationIntent.adoptedSha) {
      return this.finish(attempt, "succeeded", "NO_CHANGES");
    }
    if (branchSelection?.kind === "pending" && verifiedPending) {
      const latest = await verifyPendingBotBranch({
        job, binding, pending: verifiedPending.ownership, providers, worktrees: this.worktrees,
      });
      const initialReview = branchSelection.verified.review;
      if (latest.baseSha !== branchSelection.verified.baseSha ||
          latest.review?.ref.iid !== initialReview?.ref.iid ||
          latest.review?.headSha !== initialReview?.headSha) {
        throw new JobBlocked("PENDING_BRANCH_OWNERSHIP_CONFLICT");
      }
    }
    if (publicationIntent.adoptedReview) {
      await this.control.assertWriteAllowed({ ...attempt, effect: "repository" });
    }
    const disposition = await inAttempt(store, attempt, async (tx, current) => {
      if (current.state === "cancel_requested") return finishJob(tx, current, "cancelled", "RUN_CANCELLED");
      if (publicationIntent.adoptedReview) await attempt.assertQueueClaim(tx);
      if (await insertPublication(tx, current, publicationIntent)) return "prepared";
      return finishJob(tx, current, "needs_attention", "PRIOR_PUBLICATION_UNRESOLVED");
    });
    if (disposition !== "prepared") return disposition;
    return this.publisher.resumePublication(job.id, attempt, allowRetry);
  }
}
