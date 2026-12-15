import type { FileHandle } from "node:fs/promises";
import { resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository, ConfigSnapshot } from "../config/revisions.js";
import {
  finishJob, inAttempt,
  insertPublication, PendingBotBranchConflict, readPublication, type PublicationRecord, type TerminalState,
} from "../db/publication.js";
import type { AttemptRef, JobRecord, RuntimeStore } from "../db/store.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { RunHandler, RuntimeQueue } from "../queue/pg-boss.js";
import { assertRunnerAvailable, RunnerError } from "../runner/process.js";
import { ReviewHeadChanged, Worktrees } from "../runner/worktree.js";
import { JobBlocked } from "./context.js";
import { RunControl, WriteDenied } from "./control.js";
import { Publisher, type PublicationResult } from "./publish.js";
import { prepareRun } from "./prepare.js";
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
    const { store } = this.deps;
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
    const preparation = await prepareRun({
      job, attempt, binding, snapshot, resolved, store, providers: this.deps.providers,
      worktrees: this.worktrees, control: this.control, readModelKey: this.deps.readModelKey,
    });
    if (preparation.kind === "finish") {
      return this.finish(attempt, preparation.state, preparation.reason);
    }
    const publicationIntent = preparation.intent;
    if (publicationIntent.adoptedSha) {
      await this.control.assertWriteAllowed({ ...attempt, effect: "repository" });
    }
    const disposition = await inAttempt(store, attempt, async (tx, current) => {
      if (current.state === "cancel_requested") return finishJob(tx, current, "cancelled", "RUN_CANCELLED");
      await attempt.assertQueueClaim(tx);
      if (await insertPublication(tx, current, publicationIntent)) return "prepared";
      return finishJob(tx, current, "needs_attention", "PRIOR_PUBLICATION_UNRESOLVED");
    });
    if (disposition !== "prepared") return disposition;
    return this.publisher.resumePublication(job.id, attempt, allowRetry);
  }
}
