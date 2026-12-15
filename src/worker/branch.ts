import { botBranch, findPendingBotBranch, findWorkLink, hasUnresolvedBranchPublication, inAttempt, type WorkLink } from "../db/publication.js";
import type { AttemptRef, JobRecord, RuntimeStore } from "../db/store.js";
import type { ResolvedBinding } from "../config/resolve.js";
import { ReviewBranchConflict, type Review } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { isBotReview } from "../workflows/review.js";
import type { Worktrees } from "../runner/worktree.js";
import { JobBlocked, loadTaskContext, type TaskContext } from "./context.js";
import { verifyPendingBotBranch, type VerifiedPendingBotBranch } from "./pending-branch.js";

type ConfirmedBranchEvidence = Pick<WorkLink, "targetBranch" | "confirmedSha">;

/** Match a live review against evidence confirmed and persisted by Autoworker. */
export function assertConfirmedReview(owner: ConfirmedBranchEvidence, review: Review): void {
  if (!owner.targetBranch || owner.targetBranch.trim() !== owner.targetBranch ||
      !owner.confirmedSha || !/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(owner.confirmedSha)) {
    throw new JobBlocked("LINKED_BRANCH_UNVERIFIED");
  }
  if (review.targetBranch !== owner.targetBranch) throw new JobBlocked("WORK_LINK_CONFLICT");
  if (review.headSha !== owner.confirmedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
}

export type BranchSelection =
  | { branch: string; context: TaskContext; kind: "fresh" }
  | { branch: string; context: TaskContext; kind: "pending"; verified: VerifiedPendingBotBranch }
  | { branch: string; context: TaskContext; kind: "linked"; link: WorkLink; review: Review };

export interface SelectBranchInput {
  job: JobRecord;
  binding: ResolvedBinding;
  providers: ProviderRegistry;
  store: RuntimeStore;
  attempt: AttemptRef;
  worktrees: Worktrees;
}

function assertLinkedIdentity(job: JobRecord, binding: ResolvedBinding, branch: string, link: WorkLink): void {
  if (binding.repositoryKey !== job.repositoryKey || binding.repository.id !== job.repositorySourceId ||
      binding.workItems.id !== job.workItemSourceId || link.branch !== branch ||
      link.workItemSourceId !== job.workItemSourceId || link.workItemProjectKey !== job.workItemProjectKey ||
      link.workItemIid !== job.workItemIid ||
      (job.action === "follow_up" && link.reviewIid !== job.reviewIid) ||
      (job.action === "implement" && link.implementationBindingId !== job.bindingId)) {
    throw new JobBlocked("WORK_LINK_CONFLICT");
  }
}

export async function findUniqueOpenBotReview(
  binding: ResolvedBinding, providers: ProviderRegistry, branch: string, reviewIid: number,
): Promise<Review> {
  const source = binding.repository;
  let review: Review | null;
  try {
    review = await providers.get(source.provider).findOpenReviewByBranch(source, branch);
  } catch (error) {
    if (error instanceof ReviewBranchConflict) throw new JobBlocked("WORK_LINK_CONFLICT");
    throw error;
  }
  if (!review) throw new JobBlocked("REVIEW_CHANGED_OR_CLOSED");
  if (review.ref.iid !== reviewIid || !isBotReview(binding, review, branch, reviewIid)) {
    throw new JobBlocked("WORK_LINK_CONFLICT");
  }
  if (review.state !== "opened") throw new JobBlocked("REVIEW_CHANGED_OR_CLOSED");
  return review;
}

/** Select a single branch path and load its provider context exactly once. */
export async function selectBranch(input: SelectBranchInput): Promise<BranchSelection> {
  const { job, binding, providers, store, attempt, worktrees } = input;
  const branch = botBranch(job);
  const link = await inAttempt(store, attempt, tx => findWorkLink(tx, job.repositoryKey, { branch }));

  // A durable link always wins. Invalid or legacy evidence is a hard stop, not
  // permission to reinterpret the same branch as fresh or pending work.
  if (link) {
    assertLinkedIdentity(job, binding, branch, link);
    const coding = job.action === "implement" || job.action === "follow_up";
    if (coding && (!link.targetBranch || !link.confirmedSha)) {
      throw new JobBlocked("LINKED_BRANCH_UNVERIFIED");
    }
    const discovered = await findUniqueOpenBotReview(binding, providers, branch, link.reviewIid);
    if (coding) assertConfirmedReview(link, discovered);
    const context = await loadTaskContext(job, binding, providers, link);
    const review = context.review;
    if (!review || review.ref.iid !== link.reviewIid) throw new JobBlocked("WORK_LINK_CONFLICT");
    if (coding) assertConfirmedReview(link, review);
    if (review.targetBranch !== discovered.targetBranch) throw new JobBlocked("WORK_LINK_CONFLICT");
    if (review.headSha !== discovered.headSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
    return { branch, context, kind: "linked", link, review };
  }

  if (job.action !== "implement") {
    throw new JobBlocked("WORK_LINK_MISMATCH");
  }

  const pending = await inAttempt(store, attempt, async (tx, current) => {
    const owner = await findPendingBotBranch(tx, current.repositoryKey, branch, true);
    if (owner && await hasUnresolvedBranchPublication(tx, current.repositoryKey, branch)) {
      throw new JobBlocked("PENDING_BRANCH_PUBLICATION_UNRESOLVED");
    }
    return owner;
  });
  if (pending) {
    const verified = await verifyPendingBotBranch({ job, binding, pending, providers, worktrees });
    const context = await loadTaskContext(job, binding, providers, null, verified.review ?? undefined);
    return { branch, context, kind: "pending", verified };
  }

  const context = await loadTaskContext(job, binding, providers, null);
  return { branch, context, kind: "fresh" };
}
