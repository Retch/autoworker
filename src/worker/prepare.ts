import type { ResolvedBinding, ResolvedConfig } from "../config/resolve.js";
import type { ConfigSnapshot } from "../config/revisions.js";
import type { PublicationIntent } from "../db/publication.js";
import { inAttempt, recordStep } from "../db/publication.js";
import type { AttemptRef, JobRecord, RuntimeStore } from "../db/store.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { runAgent } from "../runner/acp-stdio.js";
import { RunnerError } from "../runner/process.js";
import type { Worktrees } from "../runner/worktree.js";
import { prepareProfileSkills } from "../skills/lock.js";
import { runCheck } from "./check.js";
import { commentTarget, itemRef, JobBlocked, replyMarker, taskPrompt } from "./context.js";
import { selectBranch } from "./branch.js";
import { type RunControl, WriteDenied } from "./control.js";
import { commitChanges, remoteHead } from "./git.js";
import { verifyPendingBotBranch } from "./pending-branch.js";

export type Preparation =
  | { kind: "finish"; state: "succeeded"; reason: "COMMENT_ALREADY_ANSWERED" | "NO_CHANGES" }
  | { kind: "finish"; state: "failed"; reason: "CHECK_FAILED" }
  | { kind: "publish"; intent: PublicationIntent };

export interface PrepareRunInput {
  job: JobRecord;
  attempt: AttemptRef;
  binding: ResolvedBinding;
  snapshot: ConfigSnapshot;
  resolved: ResolvedConfig;
  store: RuntimeStore;
  providers: ProviderRegistry;
  worktrees: Worktrees;
  control: RunControl;
  readModelKey(providerId: string): string | undefined | Promise<string | undefined>;
}

/** Prepare local artifacts and return a single decision; publication remains the caller's responsibility. */
export async function prepareRun(input: PrepareRunInput): Promise<Preparation> {
  const { job, attempt, binding, snapshot, resolved, store, providers, worktrees, control } = input;
  const repository = { source: binding.repository };
  const coding = job.action === "implement" || job.action === "follow_up";
  const effect = coding ? "repository" : "reply";
  const monitor = control.monitor(attempt, effect, resolved.limits);
  let runnerStarted = false;
  let preserveWorktree = false;

  try {
    const branchSelection = await selectBranch({
      job, binding, providers, store, attempt, worktrees,
      loadItem: async () => {
        if (!coding) {
          const source = binding.workItems;
          return providers.get(source.provider).loadWorkItem(source, itemRef(binding, job.workItemIid));
        }
        const { approvedItem } = await control.assertWriteAllowed({ ...attempt, effect: "repository" });
        if (!approvedItem) throw new WriteDenied("APPROVAL_REVOKED");
        return approvedItem;
      },
    });
    const { branch, context } = branchSelection;
    const pending = branchSelection.kind === "pending" ? branchSelection.verified : null;
    const review = context.review;
    const marker = context.comment ? replyMarker(binding, job) : null;
    if (marker) {
      const { source, ref } = commentTarget(binding, job);
      const existing = await providers.get(source.provider).findOrReplyToThread(source, ref, { kind: "find_reply", marker });
      if (existing.kind === "reply") return { kind: "finish", state: "succeeded", reason: "COMMENT_ALREADY_ANSWERED" };
    }

    let target = branchSelection.kind === "linked"
      ? branchSelection.link.targetBranch ?? review?.targetBranch ?? null
      : review?.targetBranch ?? pending?.ownership.targetBranch ?? null;
    let candidateSha: string | null = null;
    let replyBody: string | null = null;
    const adoptedReview = pending?.review;

    if (!adoptedReview && job.action === "clarify") {
      replyBody = "Could you clarify what you need? Use `@autoworker explain …` for an answer or `@autoworker fix …` to request a change.";
    } else if (!adoptedReview && job.replyTemplate === "approval_required") {
      replyBody = "I did not make changes. A fix needs a live implementation approval on the linked work item and an enabled feedback workflow.";
    } else if (!adoptedReview) {
      const base = review
        ? await worktrees.fetchBase(repository, {
            reviewIid: review.ref.iid,
            expectedSha: branchSelection.kind === "linked" && coding
              ? branchSelection.link.confirmedSha ?? review.headSha
              : review.headSha,
          })
        : pending
          ? { sha: pending.baseSha, defaultBranch: pending.ownership.targetBranch }
          : await worktrees.fetchBase(repository);
      target ??= base.defaultBranch;
      if (coding && branchSelection.kind === "linked") {
        // The provider's review and MR ref may both lag behind a human push.
        const { credential } = await providers.get(binding.repository.provider).repositoryAccess(binding.repository);
        const cache = await worktrees.repositoryDirectory(repository);
        if (await remoteHead(cache, credential, branch) !== branchSelection.link.confirmedSha) {
          throw new JobBlocked("REMOTE_BRANCH_CHANGED");
        }
      }
      const skills = await prepareProfileSkills(snapshot, binding.profile.id);
      const modelApiKey = await input.readModelKey(binding.profile.model.split("/")[0]);
      const worktree = await worktrees.prepareWorktree(repository, base.sha, job.id);
      await control.recordRunnerStarting(attempt);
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

      let checkResult: NonNullable<JobRecord["checkResult"]> = "not_run";
      if (coding) {
        await worktrees.finishEditing(worktree);
        candidateSha = await commitChanges(worktree);
        const check = binding.workflow.action.check;
        const checkSha = candidateSha ?? pending?.ownership.confirmedSha;
        if (checkSha && check) {
          const checkWorktree = await worktrees.prepareCheckCheckout(repository, worktree, checkSha);
          const timeout = AbortSignal.timeout(Math.max(1, Math.floor(deadlineAt - performance.now())));
          try {
            checkResult = await runCheck(checkWorktree, check, AbortSignal.any([monitor.signal, timeout]))
              ? "passed" : "failed";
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
        if (checkResult === "failed") return { kind: "finish", state: "failed", reason: "CHECK_FAILED" };
      } else {
        // Quote model output so it cannot issue GitLab quick actions; suppress model-generated mentions.
        const answer = result.output.trim().slice(0, 12000).replaceAll("@", "@\u200B");
        replyBody = answer ? answer.split(/\r\n?|\n/u).map(line => `> ${line}`).join("\n")
          : "I could not produce an answer from the available context.";
      }
    }

    monitor.signal.throwIfAborted();
    if (candidateSha) await worktrees.pinCandidate(repository, job.id, candidateSha);
    if (replyBody) await worktrees.stageReply(repository, job.id, replyBody);

    const intent: PublicationIntent = adoptedReview
      ? {
          branch, target, expectedSha: pending!.ownership.confirmedSha, candidateSha: null,
          reviewIid: null, reviewUrl: null, replyMarker: null,
          adoptedSha: pending!.ownership.confirmedSha,
          adoptedReview: {
            iid: adoptedReview.ref.iid,
            url: adoptedReview.url,
            headSha: adoptedReview.headSha,
          },
        }
      : {
          branch, target,
          expectedSha: branchSelection.kind === "linked" && coding
            ? branchSelection.link.confirmedSha ?? review?.headSha ?? null
            : review?.headSha ?? pending?.ownership.confirmedSha ?? null,
          candidateSha, reviewIid: review?.ref.iid ?? null, reviewUrl: review?.url ?? null,
          replyMarker: replyBody ? marker : null,
          adoptedSha: pending?.ownership.confirmedSha ?? null,
        };

    if (!intent.candidateSha && !intent.replyMarker && !intent.adoptedSha) {
      return { kind: "finish", state: "succeeded", reason: "NO_CHANGES" };
    }
    if (branchSelection.kind === "pending" && pending) {
      const latest = await verifyPendingBotBranch({
        job, binding, pending: pending.ownership, providers, worktrees,
      });
      const initialReview = branchSelection.verified.review;
      if (latest.baseSha !== branchSelection.verified.baseSha ||
          latest.review?.ref.iid !== initialReview?.ref.iid ||
          latest.review?.headSha !== initialReview?.headSha) {
        throw new JobBlocked("PENDING_BRANCH_OWNERSHIP_CONFLICT");
      }
    }
    return { kind: "publish", intent };
  } catch (error) {
    preserveWorktree = error instanceof RunnerError && error.code === "ACP_CLEANUP_UNCONFIRMED";
    throw error;
  } finally {
    await monitor.stop();
    if (runnerStarted && !preserveWorktree) await control.recordRunnerStopped(attempt);
  }
}
