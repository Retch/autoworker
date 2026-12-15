import { botBranch, type PendingBotBranch } from "../db/publication.js";
import type { JobRecord } from "../db/store.js";
import type { ResolvedBinding } from "../config/resolve.js";
import { ReviewBranchConflict, type Review } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { isBotReview } from "../workflows/review.js";
import { JobBlocked } from "./context.js";
import { remoteHead } from "./git.js";
import type { Worktrees } from "../runner/worktree.js";

export interface VerifiedPendingBotBranch {
  ownership: PendingBotBranch;
  baseSha: string;
  review: Review | null;
}

/**
 * Validate durable ownership against this newly authorized job and authoritative
 * provider state before preparing a fresh worktree or reusing an existing MR.
 */
export async function verifyPendingBotBranch(input: {
  job: JobRecord;
  binding: ResolvedBinding;
  pending: PendingBotBranch;
  providers: ProviderRegistry;
  worktrees: Worktrees;
}): Promise<VerifiedPendingBotBranch> {
  const { job, binding, pending, providers, worktrees } = input;
  if (job.action !== "implement" || job.reviewIid !== null || !job.approvalId ||
      pending.confirmedJobId === job.id || pending.confirmedApprovalId === job.approvalId ||
      pending.repositoryKey !== job.repositoryKey || pending.repositoryKey !== binding.repositoryKey ||
      pending.branch !== botBranch(job) ||
      pending.workItemSourceId !== job.workItemSourceId ||
      pending.workItemProjectKey !== job.workItemProjectKey ||
      pending.workItemIid !== job.workItemIid ||
      pending.implementationBindingId !== job.bindingId ||
      pending.implementationBindingId !== binding.binding.id) {
    throw new JobBlocked("PENDING_BRANCH_OWNERSHIP_CONFLICT");
  }

  const repository = { source: binding.repository };
  const provider = providers.get(binding.repository.provider);
  const access = await provider.repositoryAccess(binding.repository);
  if (access.defaultBranch !== pending.targetBranch) throw new JobBlocked("PENDING_BRANCH_TARGET_CHANGED");
  const cache = await worktrees.repositoryDirectory(repository);
  const remote = await remoteHead(cache, access.credential, pending.branch);
  if (remote === null) throw new JobBlocked("PENDING_BRANCH_MISSING");
  if (remote !== pending.confirmedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");

  let review: Review | null;
  try {
    review = await provider.findOpenReviewByBranch(binding.repository, pending.branch);
  } catch (error) {
    if (error instanceof ReviewBranchConflict) throw new JobBlocked("PENDING_BRANCH_OWNERSHIP_CONFLICT");
    throw error;
  }
  if (review && (!isBotReview(binding, review, pending.branch) || review.state !== "opened" ||
      review.targetBranch !== pending.targetBranch || review.headSha !== pending.confirmedSha)) {
    throw new JobBlocked("PENDING_BRANCH_OWNERSHIP_CONFLICT");
  }

  let base: Awaited<ReturnType<Worktrees["fetchBase"]>>;
  try {
    base = await worktrees.fetchBase(repository, { branch: pending.branch });
  } catch (error) {
    const observed = await remoteHead(cache, access.credential, pending.branch);
    if (observed === null) throw new JobBlocked("PENDING_BRANCH_MISSING");
    if (observed !== pending.confirmedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
    throw error;
  }
  if (base.defaultBranch !== pending.targetBranch) throw new JobBlocked("PENDING_BRANCH_TARGET_CHANGED");
  if (base.sha !== pending.confirmedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
  const finalHead = await remoteHead(cache, access.credential, pending.branch);
  if (finalHead === null) throw new JobBlocked("PENDING_BRANCH_MISSING");
  if (finalHead !== pending.confirmedSha) throw new JobBlocked("REMOTE_BRANCH_CHANGED");
  return { ownership: pending, baseSha: base.sha, review };
}
