import { resolveConfig, type ResolvedBinding } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import {
  armEffect, clearEffect, finishJob, finishRejectedEffect, inAttempt, readPublication, recordEffect,
  findWorkLink, PendingBotBranchConflict, WorkLinkConflict, type Effect, type ObservedEffect,
  type PublicationRecord,
} from "../db/publication.js";
import type { AttemptRef, JobOutcome, JobRecord, RuntimeStore, RuntimeTransaction, TerminalState } from "../db/store.js";
import {
  ProviderWriteRejected, ReviewBranchConflict, type DispatchWrite, type Review,
} from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { workerGit, type Worktrees } from "../runner/worktree.js";
import { isBotReview } from "../workflows/review.js";
import { assertConfirmedReview, commentTarget, JobBlocked, loadAuthorizedComment, reviewRef } from "./context.js";
import { RunControl, WriteDenied } from "./control.js";
import { pushCandidate, remoteHead } from "./git.js";
import { assertLinkedIdentity, findUniqueOpenBotReview } from "./branch.js";

export type PublicationResult = JobOutcome;
type FinalPublication = Exclude<PublicationRecord["outcome"], "intent">;
type ArmedObservation =
  | { kind: "observed"; effect: ObservedEffect }
  | { kind: "proven_push_conflict" }
  | { kind: "unavailable" }
  | { kind: "unknown"; reason: "PUSH_NOT_CONFIRMED" | "GIT_PUSH_HTTP_403" | "PUBLICATION_RESULT_UNKNOWN" };

class ArtifactUnavailable extends Error {
  constructor(readonly code: "CANDIDATE_ARTIFACT_UNAVAILABLE" | "REPLY_ARTIFACT_UNAVAILABLE") { super(code); }
}

class ProvenPushConflict extends Error {}

function publicationConflict(job: JobRecord): string | undefined {
  if (job.completedSteps.includes("draft_head_conflict")) return "DRAFT_HEAD_CHANGED";
  if (job.completedSteps.includes("work_link_conflict")) return "WORK_LINK_CONFLICT";
}

/** Select the next executable effect only after any armed request is observed. */
function nextEffect(publication: PublicationRecord): Effect | undefined {
  if (publication.dispatching) throw new Error("Cannot select an effect while a publication is armed.");
  if (publication.candidateSha && publication.candidateSha !== publication.pushedSha) return "push";
  if (publication.pushedSha && !publication.reviewIid) return "draft";
  if (publication.replyMarker && !publication.replyNoteId) return "reply";
  return undefined;
}

interface PublicationDependencies {
  store: RuntimeStore;
  config: ConfigRepository;
  control: RunControl;
  providers: ProviderRegistry;
  worktrees: Worktrees;
}

export class Publisher {
  private readonly submittedRejections = new WeakMap<ProviderWriteRejected, Effect>();

  constructor(private readonly deps: PublicationDependencies) {}

  private async binding(job: JobRecord): Promise<ResolvedBinding> {
    const binding = resolveConfig(await this.deps.config.loadConfig(job.configRevision)).bindings.get(job.bindingId);
    if (!binding?.enabled || binding.repositoryKey !== job.repositoryKey || binding.repository.id !== job.repositorySourceId) {
      throw new JobBlocked("BINDING_CHANGED");
    }
    return binding;
  }

  private async checkedReview(
    binding: ResolvedBinding, iid: number, branch: string, target: string, expectedSha?: string,
  ): Promise<Review> {
    const review = await this.deps.providers.get(binding.repository.provider)
      .loadReview(binding.repository, reviewRef(binding, iid));
    if (!isBotReview(binding, review, branch, iid) || review.targetBranch !== target || review.state !== "opened") {
      throw new JobBlocked("REVIEW_CHANGED_OR_CLOSED");
    }
    if (expectedSha && review.headSha !== expectedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
    return review;
  }

  private async assertNoOpenReview(binding: ResolvedBinding, branch: string): Promise<void> {
    const source = binding.repository;
    try {
      if (await this.deps.providers.get(source.provider).findOpenReviewByBranch(source, branch)) {
        throw new JobBlocked("REVIEW_ALREADY_EXISTS");
      }
    } catch (error) {
      if (error instanceof JobBlocked) throw error;
      if (error instanceof ReviewBranchConflict) throw new JobBlocked("REVIEW_ALREADY_EXISTS");
      throw error;
    }
  }

  private async assertLinkedIntent(
    attempt: AttemptRef, job: JobRecord, binding: ResolvedBinding,
    branch: string, target: string, expectedSha: string, reviewIid: number,
  ): Promise<void> {
    const link = await inAttempt(this.deps.store, attempt, tx =>
      findWorkLink(tx, job.repositoryKey, { branch }));
    if (!link || link.reviewIid !== reviewIid) throw new JobBlocked("WORK_LINK_CONFLICT");
    assertLinkedIdentity(job, binding, branch, link);
    if (!link.targetBranch || !link.confirmedSha) throw new JobBlocked("LINKED_BRANCH_UNVERIFIED");
    if (link.targetBranch !== target || link.confirmedSha !== expectedSha) {
      throw new JobBlocked("WORK_LINK_CONFLICT");
    }
    const discovered = await findUniqueOpenBotReview(
      binding, this.deps.providers, branch, link.reviewIid,
    );
    assertConfirmedReview(link, discovered);
    await this.checkedReview(binding, link.reviewIid, branch, target, expectedSha);
  }

  private dispatch(attempt: AttemptRef, effect: Effect, preflight: () => Promise<void>): DispatchWrite {
    return async <T>(begin: () => Promise<T>) => {
      let armed = false;
      let entered = false;
      let response: Promise<T> | undefined;
      const arm = async () => {
        armed = await inAttempt(this.deps.store, attempt, (tx, job) => armEffect(tx, job, effect));
        if (!armed) throw new WriteDenied("RUN_CANCELLED");
      };
      const guard = this.deps.control.guardedDispatch(
        { ...attempt, effect: effect === "reply" ? "reply" : "repository" }, preflight, arm,
      );
      try {
        return await guard(() => {
          entered = true;
          return response = begin();
        });
      } catch (error) {
        // Hold the repository lease through the submitted operation even if the
        // queue expires or the final DB transaction fails to commit afterward.
        if (response) {
          try {
            return await response;
          } catch (submittedError) {
            if (submittedError instanceof ProviderWriteRejected) {
              this.submittedRejections.set(submittedError, effect);
            }
            throw submittedError;
          }
        }
        if (armed && !entered) {
          await inAttempt(this.deps.store, attempt, (tx, job) => clearEffect(tx, job, effect), "settlement");
        }
        throw error;
      }
    };
  }

  private draftEffect(branch: string, review: Review, pushedSha: string): ObservedEffect {
    return { kind: "draft", branch, iid: review.ref.iid, url: review.url, headSha: review.headSha, expectedSha: pushedSha };
  }

  private readReply(binding: ResolvedBinding, job: JobRecord): Promise<string> {
    return this.deps.worktrees.readReply({ source: binding.repository }, job.id)
      .catch(() => { throw new ArtifactUnavailable("REPLY_ARTIFACT_UNAVAILABLE"); });
  }

  private async observe(job: JobRecord, binding: ResolvedBinding, publication: PublicationRecord): Promise<ObservedEffect | null> {
    const { branch, target, candidateSha, pushedSha, dispatching, replyMarker } = publication;
    const source = binding.repository;
    const provider = this.deps.providers.get(source.provider);
    if (dispatching === "push" && branch && candidateSha) {
      if (await this.deps.worktrees.pushRejectedBeforeUpdate({ source }, job.id)) throw new ProvenPushConflict();
      const { credential } = await provider.repositoryAccess(source);
      const cache = await this.deps.worktrees.repositoryDirectory({ source });
      const head = await remoteHead(cache, credential, branch);
      if (head === candidateSha) return { kind: "push", sha: candidateSha };
      if (head) {
        // A human may already have added to the candidate. Verify against the
        // fetched authoritative head, then leave the human change in place.
        const fetched = await this.deps.worktrees.fetchBase({ source }, { branch });
        if (fetched.sha === candidateSha || await workerGit(cache, ["merge-base", candidateSha, fetched.sha])
          .then(base => base.toString().trim() === candidateSha, () => false)) {
          return { kind: "push", sha: candidateSha };
        }
      }
    } else if (dispatching === "draft" && branch && target && pushedSha) {
      const review = await provider.findOpenReviewByBranch(source, branch);
      if (review && isBotReview(binding, review, branch) && review.targetBranch === target) {
        return this.draftEffect(branch, review, pushedSha);
      }
    } else if (dispatching === "reply" && replyMarker) {
      const comment = commentTarget(binding, job);
      const reply = await this.deps.providers.get(comment.source.provider)
        .findOrReplyToThread(comment.source, comment.ref, { kind: "find_reply", marker: replyMarker });
      if (reply.kind === "reply") return { kind: "reply", noteId: reply.note.id };
    }
    return null;
  }

  /** Convert only read-side failures to publication outcomes; storage errors stay visible. */
  private async observeArmed(job: JobRecord, publication: PublicationRecord): Promise<ArmedObservation> {
    if (!publication.dispatching) throw new Error("Cannot observe an unarmed publication.");
    try {
      const binding = await this.binding(job);
      const effect = await this.observe(job, binding, publication);
      if (effect) return { kind: "observed", effect };
      if (publication.dispatching !== "push") return { kind: "unknown", reason: "PUBLICATION_RESULT_UNKNOWN" };
      // A transport diagnostic can explain uncertainty, but cannot prove a rejected update.
      const reported403 = await this.deps.worktrees.pushReportedHttp403({ source: binding.repository }, job.id);
      return { kind: "unknown", reason: reported403 ? "GIT_PUSH_HTTP_403" : "PUSH_NOT_CONFIRMED" };
    } catch (error) {
      if (error instanceof ProvenPushConflict) return { kind: "proven_push_conflict" };
      return { kind: "unavailable" };
    }
  }

  private async push(attempt: AttemptRef, job: JobRecord, binding: ResolvedBinding, publication: PublicationRecord) {
    const { branch, target, expectedSha, candidateSha, reviewIid } = publication;
    if (!branch || !target || !candidateSha) throw new JobBlocked("INCOMPLETE_PUSH_INTENT");
    const source = binding.repository;
    const repository = { source };
    const provider = this.deps.providers.get(source.provider);
    const { credential } = await provider.repositoryAccess(source);
    const cache = await this.deps.worktrees.repositoryDirectory(repository);
    if (!await this.deps.worktrees.candidateAvailable(cache, repository, job.id, candidateSha)) {
      throw new ArtifactUnavailable("CANDIDATE_ARTIFACT_UNAVAILABLE");
    }
    if (publication.replyMarker) await this.readReply(binding, job);
    const preflight = async () => {
      if (!reviewIid && job.action === "implement" &&
          (await provider.repositoryAccess(source)).defaultBranch !== target) {
        throw new JobBlocked("PENDING_BRANCH_TARGET_CHANGED");
      }
      if (job.noteId) await loadAuthorizedComment(job, binding, this.deps.providers);
      if (reviewIid) {
        if (!expectedSha) throw new JobBlocked("LINKED_BRANCH_UNVERIFIED");
        await this.assertLinkedIntent(attempt, job, binding, branch, target, expectedSha, reviewIid);
      }
      else await this.assertNoOpenReview(binding, branch);
      if (await remoteHead(cache, credential, branch) !== expectedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
    };
    const rejectionPath = this.deps.worktrees.pushRejectionPath(repository, job.id);
    await pushCandidate(cache, credential, branch, expectedSha, candidateSha, rejectionPath, this.dispatch(attempt, "push", preflight));
    await this.record(attempt, { kind: "push", sha: candidateSha });
  }

  private async createDraft(attempt: AttemptRef, job: JobRecord, binding: ResolvedBinding, publication: PublicationRecord) {
    const { branch, target, pushedSha } = publication;
    if (!branch || !target || !pushedSha) throw new JobBlocked("INCOMPLETE_DRAFT_INTENT");
    const source = binding.repository;
    const provider = this.deps.providers.get(source.provider);
    const { credential } = await provider.repositoryAccess(source);
    const cache = await this.deps.worktrees.repositoryDirectory({ source });
    const review = await provider.createDraftReview(source, {
      sourceBranch: branch, targetBranch: target,
      title: `Implement work item #${job.workItemIid}`,
      description: `Autoworker implementation for work item ${job.workItemIid} in project ${binding.workItems.projectId}.`,
    }, this.dispatch(attempt, "draft", async () => {
      if ((await provider.repositoryAccess(source)).defaultBranch !== target) {
        throw new JobBlocked("PENDING_BRANCH_TARGET_CHANGED");
      }
      await this.assertNoOpenReview(binding, branch);
      if (await remoteHead(cache, credential, branch) !== pushedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
    }));
    if (!isBotReview(binding, review, branch) || review.targetBranch !== target || review.state !== "opened" ||
        review.headSha !== pushedSha) {
      throw new JobBlocked("DRAFT_HEAD_CHANGED");
    }
    await this.record(attempt, this.draftEffect(branch, review, pushedSha));
  }

  private async reply(attempt: AttemptRef, job: JobRecord, binding: ResolvedBinding, publication: PublicationRecord) {
    const comment = commentTarget(binding, job);
    const { replyMarker: marker, branch, target } = publication;
    const expectedSha = publication.pushedSha ?? publication.expectedSha;
    if (!marker || !branch || !target || !expectedSha || !job.reviewIid) throw new JobBlocked("INCOMPLETE_REPLY_INTENT");
    const reviewIid = job.reviewIid;
    const body = await this.readReply(binding, job);
    const source = binding.repository;
    const { credential } = await this.deps.providers.get(source.provider).repositoryAccess(source);
    const cache = await this.deps.worktrees.repositoryDirectory({ source });
    const result = await this.deps.providers.get(comment.source.provider)
      .findOrReplyToThread(comment.source, comment.ref, {
        kind: "reply", marker, body, dispatch: this.dispatch(attempt, "reply", async () => {
          await loadAuthorizedComment(job, binding, this.deps.providers);
          const review = await this.checkedReview(binding, reviewIid, branch, target);
          if (await remoteHead(cache, credential, branch) !== expectedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
          if (review.headSha !== expectedSha) {
            if (publication.pushedSha && review.headSha === publication.expectedSha) {
              throw new Error("The review has not yet indexed the confirmed push.");
            }
            throw new JobBlocked("REMOTE_BRANCH_CHANGED");
          }
        }),
      });
    if (result.kind === "thread_not_found") throw new JobBlocked("COMMENT_CHANGED_OR_UNAUTHORIZED");
    if (result.kind !== "reply") throw new Error("The provider returned no reply.");
    await this.record(attempt, { kind: "reply", noteId: result.note.id });
  }

  private record(attempt: AttemptRef, effect: ObservedEffect): Promise<void> {
    return inAttempt(this.deps.store, attempt, (tx, job) => recordEffect(tx, job, effect), "settlement");
  }

  private async finishProvenPushConflict(tx: RuntimeTransaction, job: JobRecord): Promise<TerminalState> {
    await clearEffect(tx, job, "push");
    return finishJob(tx, job, "needs_attention", "REMOTE_BRANCH_CHANGED", "conflict");
  }

  /** Persist one read-only observation in the caller's existing transaction. */
  private async settleObservation(
    tx: RuntimeTransaction, job: JobRecord, observation: ArmedObservation,
  ): Promise<TerminalState | null> {
    if (observation.kind === "proven_push_conflict") {
      return this.finishProvenPushConflict(tx, job);
    }
    if (observation.kind === "unavailable") {
      return finishJob(tx, job, "needs_attention", "PUBLICATION_READ_UNAVAILABLE", "ambiguous");
    }
    if (observation.kind === "unknown") {
      return finishJob(tx, job, "needs_attention", observation.reason, "ambiguous");
    }
    try {
      await recordEffect(tx, job, observation.effect);
      return null;
    } catch (error) {
      if (error instanceof WorkLinkConflict) {
        return finishJob(tx, job, "needs_attention", error.code, "conflict");
      }
      if (error instanceof PendingBotBranchConflict) {
        return finishJob(tx, job, "needs_attention", error.code, "conflict");
      }
      throw error;
    }
  }

  private finish(
    attempt: AttemptRef, state: TerminalState, reason: string, outcome: FinalPublication,
  ): Promise<TerminalState> {
    return inAttempt(this.deps.store, attempt, (tx, job) => finishJob(tx, job, state, reason, outcome), "settlement");
  }

  /** Reconcile an armed write before consulting admission. The guard is for new effects only. */
  async resumePublication(jobId: string, attempt: AttemptRef, allowRetry = true): Promise<PublicationResult> {
    if (jobId !== attempt.jobId) throw new Error("Mismatched publication attempt.");
    const read = () => inAttempt(this.deps.store, attempt, async (tx, job) => ({
      job, publication: await readPublication(tx, job.id),
    }), "settlement");
    for (;;) {
      const { job, publication } = await read();
      if (job.terminalAt) return job.state as TerminalState;
      if (!publication) throw new Error("There is no publication intent to resume.");
      const conflict = publicationConflict(job);
      if (conflict) return this.finish(attempt, "needs_attention", conflict, "conflict");
      if (publication.dispatching) {
        const observation = await this.observeArmed(job, publication);
        // A successful read can lag behind a write. Keep the marker so the next attempt only observes it.
        if (allowRetry && (observation.kind === "unavailable" || observation.kind === "unknown") &&
            (await read()).job.state !== "cancel_requested") return "retry";
        const settled = await inAttempt(
          this.deps.store, attempt, (tx, owned) => this.settleObservation(tx, owned, observation), "settlement",
        );
        if (settled) return settled;
        continue;
      }
      if (job.state === "cancel_requested") return this.finish(attempt, "cancelled", "RUN_CANCELLED", "confirmed");
      const effect = nextEffect(publication);
      if (!effect) {
        return this.finish(attempt, "succeeded", "PUBLICATION_COMPLETE", "confirmed");
      }
      if (attempt.signal.aborted) return "retry";
      const selectedEffect = effect;
      try {
        const binding = await this.binding(job);
        if (effect === "push") {
          await this.push(attempt, job, binding, publication);
        } else if (effect === "draft") {
          await this.createDraft(attempt, job, binding, publication);
        } else {
          await this.reply(attempt, job, binding, publication);
        }
      } catch (error) {
        if (error instanceof WorkLinkConflict) {
          // Keep the armed marker: the remote push is known, but its linked
          // durable head could not be advanced without overwriting evidence.
          return this.finish(attempt, "needs_attention", error.code, "conflict");
        }
        if (error instanceof PendingBotBranchConflict) {
          // A pre-dispatch conflict has no marker. Preserve any already submitted effect.
          return this.finish(attempt, "needs_attention", error.code, "conflict");
        }
        if (error instanceof ProviderWriteRejected) {
          const submittedEffect = this.submittedRejections.get(error);
          if (selectedEffect && selectedEffect === submittedEffect && selectedEffect !== "push") {
            this.submittedRejections.delete(error);
            return finishRejectedEffect(
              this.deps.store, attempt, selectedEffect, `PROVIDER_${error.code}`,
            );
          }
        }
        const latest = await read();
        if (latest.publication?.dispatching) continue;
        if (error instanceof JobBlocked) {
          const outcome = error.code === "BINDING_CHANGED" || error.code.startsWith("INCOMPLETE_") ? "abandoned" : "conflict";
          return this.finish(attempt, "needs_attention", error.code, outcome);
        }
        if (error instanceof ArtifactUnavailable) {
          return this.finish(attempt, "needs_attention", error.code, "abandoned");
        }
        if (latest.job.state === "cancel_requested" || (error instanceof WriteDenied &&
            ["RUN_CANCELLED", "BINDING_CHANGED", "APPROVAL_REVOKED"].includes(error.code))) {
          return this.finish(attempt, "cancelled", error instanceof WriteDenied ? error.code : "RUN_CANCELLED", "confirmed");
        }
        if (allowRetry) return "retry";
        const partial = !!latest.publication?.pushedSha;
        return this.finish(attempt, partial ? "needs_attention" : "failed", "PUBLICATION_RETRIES_EXHAUSTED", "abandoned");
      }
    }
  }

  /** A queue job that can no longer be claimed may observe effects, but must never start new ones. */
  async reconcileSettled(tx: RuntimeTransaction, job: JobRecord): Promise<void> {
    const publication = await readPublication(tx, job.id);
    if (!publication) return;
    if (publication.dispatching) {
      const observation = await this.observeArmed(job, publication);
      const settled = await this.settleObservation(tx, job, observation);
      if (settled) return;
    }
    const conflict = publicationConflict(await this.deps.store.getJob(job.id, tx) ?? job);
    if (conflict) {
      await finishJob(tx, job, "needs_attention", conflict, "conflict");
      return;
    }
    const confirmed = await readPublication(tx, job.id);
    if (!confirmed) throw new Error("The publication was lost during reconciliation.");
    const complete = nextEffect(confirmed) === undefined;
    if (job.state === "cancel_requested" || complete) {
      await finishJob(tx, job, "succeeded", "PUBLICATION_COMPLETE", "confirmed");
    } else {
      const partial = !!confirmed.pushedSha;
      await finishJob(tx, job, partial ? "needs_attention" : "failed",
        partial ? "PUBLICATION_INCOMPLETE" : "PUBLICATION_NOT_DISPATCHED", "abandoned");
    }
  }
}
