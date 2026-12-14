import { createHash } from "node:crypto";
import { repositoryKey, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { SourceConfig } from "../config/schema.js";
import { botBranch, findWorkLink, type WorkLink } from "../db/publication.js";
import type { InboxDelivery, RuntimeStore, RuntimeTransaction } from "../db/store.js";
import type { NormalizedEvent, Review, WorkItemRef } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { EventDisposition, RuntimeQueue } from "../queue/pg-boss.js";
import {
  applyRevocation, approvalScope, beginApprovalObservation, bindingDeliveryIsCurrent, deliveryIsCurrent,
  findApproval, liveApproval, lockApprovalItem,
} from "./approval.js";
import { compatibleBinding } from "./route.js";

type CommentEvent = Extract<NormalizedEvent, { comment: unknown }>;

export type ReviewTask = { kind: "answer" | "fix" | "clarify" };
type IgnoredReason = { kind: "ignored"; reasonCode: string };

export function commentDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function authorizedComment(source: SourceConfig, actorId: number): boolean {
  return actorId !== source.policy.botUserId && source.policy.authorizedActorIds.includes(actorId);
}

export function isBotReview(binding: ResolvedBinding, review: Review, branch: string, iid = review.ref.iid): boolean {
  const source = binding.repository;
  return review.ref.sourceId === source.id && review.ref.projectId === source.projectId && review.ref.iid === iid &&
    review.sourceProjectId === source.projectId && review.sourceBranch === branch &&
    review.author.sourceId === source.id && review.author.userId === source.policy.botUserId;
}

export function buildReviewTask(event: CommentEvent, link: WorkLink | null): ReviewTask | IgnoredReason {
  if (!link) return { kind: "ignored", reasonCode: "NO_LINKED_REVIEW" };
  const body = event.comment.body.trim();
  const mention = /^@autoworker(?=\s|$)\s*(?:(explain|fix)(?=\s|$))?\s*([\s\S]*)$/iu.exec(body);
  if (mention) {
    if (!mention[2].trim()) return { kind: "clarify" };
    if (mention[1]?.toLowerCase() === "explain") return { kind: "answer" };
    if (mention[1]?.toLowerCase() === "fix") return { kind: "fix" };
    return { kind: "clarify" };
  }
  if (event.type === "work_item.comment.created") return { kind: "ignored", reasonCode: "NO_MENTION" };
  if (/^(?:(?:please|(?:can|could|would) you) +)*(?:fix|change|add|remove|rename|replace|update|refactor)\b/iu.test(body)) {
    return { kind: "fix" };
  }
  if (/^(?:(?:please|(?:can|could|would) you) +)*(?:explain|why|how|what|where|when|who|is|does|do|can)\b/iu.test(body)) {
    return { kind: "answer" };
  }
  return { kind: "clarify" };
}

interface ReviewDependencies {
  store: RuntimeStore;
  providers: ProviderRegistry;
  queue: RuntimeQueue;
  now?: () => Date;
}

async function findFollowUpApproval(
  deps: ReviewDependencies, tx: RuntimeTransaction, delivery: InboxDelivery, event: CommentEvent, link: WorkLink,
  accepted: ResolvedConfig, current: ResolvedConfig, repository: string,
): Promise<string | undefined> {
  if (!link.implementationBindingId || !event.occurredAt || !Number.isFinite(Date.parse(event.occurredAt))) return;
  const original = accepted.bindings.get(link.implementationBindingId);
  const binding = current.bindings.get(link.implementationBindingId);
  if (!original?.enabled || original.workflow.action.type !== "implement" || !compatibleBinding(original, binding) ||
      !await bindingDeliveryIsCurrent(tx, delivery.id, link.implementationBindingId, event.occurredAt)) return;
  const scope = approvalScope(binding, link.workItemIid);
  if (scope.repositoryKey !== repository || scope.workItemSourceId !== link.workItemSourceId ||
      scope.workItemProjectKey !== link.workItemProjectKey) return;
  const source = binding.workItems;
  const ref: WorkItemRef = { kind: "work_item", sourceId: source.id, projectId: source.projectId, iid: link.workItemIid };
  const observedAt = await beginApprovalObservation(tx);
  const item = await deps.providers.get(source.provider).loadWorkItem(source, ref);
  await lockApprovalItem(tx, scope);
  if (!await deliveryIsCurrent(tx, delivery.id, scope, event.occurredAt)) return;
  const approvalId = await findApproval(tx, scope, undefined, event.occurredAt);
  if (!approvalId) return;
  if (liveApproval(item, ref, binding.workflow.approval.label)) return approvalId;
  await applyRevocation(tx, { scope, approvalId, reason: "APPROVAL_NOT_LIVE", observedAt, occurredAt: item.updatedAt });
}

export async function enqueueReviewTask(
  deps: ReviewDependencies, tx: RuntimeTransaction, delivery: InboxDelivery, binding: ResolvedBinding,
  event: CommentEvent, accepted: ResolvedConfig, current: ResolvedConfig, signal: AbortSignal,
): Promise<EventDisposition> {
  const subject = "review" in event ? event.review : event.workItem;
  const source = subject.kind === "review" ? binding.repository : binding.workItems;
  if (event.system || event.actor.sourceId !== source.id || !authorizedComment(source, event.actor.userId)) {
    return { state: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" };
  }
  const selector = "review" in event ? { reviewIid: event.review.iid } : {
    branch: botBranch({ workItemProjectKey: repositoryKey(source), workItemIid: subject.iid }),
  };
  const link = await findWorkLink(tx, binding.repositoryKey, selector);
  const task = buildReviewTask(event, link);
  if (task.kind === "ignored") return { state: "ignored", reasonCode: task.reasonCode };
  if (!link || link.workItemProjectKey !== repositoryKey(binding.workItems) ||
      link.branch !== botBranch(link)) return { state: "ignored", reasonCode: "WORK_LINK_MISMATCH" };
  const repository = binding.repository;
  const review = await deps.providers.get(repository.provider).loadReview(repository, {
    kind: "review", sourceId: repository.id, projectId: repository.projectId, iid: link.reviewIid,
  });
  if (!isBotReview(binding, review, link.branch, link.reviewIid) || review.state !== "opened") {
    return { state: "ignored", reasonCode: "REVIEW_CHANGED_OR_CLOSED" };
  }
  const thread = await deps.providers.get(source.provider).findOrReplyToThread(source,
    { subject, noteId: event.comment.id }, { kind: "load" });
  if (thread.kind === "thread" && thread.note.internal) {
    return { state: "ignored", reasonCode: "COMMENT_INTERNAL" };
  }
  if (thread.kind !== "thread" || thread.note.id !== event.comment.id || thread.note.system || thread.note.edited ||
      thread.note.author.userId !== event.actor.userId ||
      thread.note.author.sourceId !== source.id || thread.note.body !== event.comment.body) {
    return { state: "ignored", reasonCode: "COMMENT_CHANGED_OR_UNAUTHORIZED" };
  }
  signal.throwIfAborted();
  const { rows } = await tx.executeSql(`
    INSERT INTO autoworker.comment_receipts (project_key, subject_kind, subject_iid, note_id, delivery_id)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING note_id
  `, [repositoryKey(source), subject.kind, subject.iid, event.comment.id, delivery.id]);
  if (!rows.length) return { state: "ignored", reasonCode: "DUPLICATE_COMMENT" };

  const approvalId = task.kind === "fix" && binding.workflow.action.type === "handle_feedback"
    ? await findFollowUpApproval(deps, tx, delivery, event, link, accepted, current, binding.repositoryKey) : undefined;
  signal.throwIfAborted();
  const now = deps.now?.() ?? new Date();
  const notBefore = new Date(now.getTime() + (approvalId ? binding.approvalWaitSeconds * 1000 : 0));
  const scope = approvalScope(binding, link.workItemIid);
  const job = await deps.store.insertJob(tx, delivery.id, {
    ...scope, approvalId, repositorySourceId: repository.id, reviewIid: link.reviewIid, notBefore,
    comment: { subject: subject.kind, noteId: event.comment.id, actorId: event.actor.userId, bodySha: commentDigest(thread.note.body) },
    action: approvalId ? "follow_up" : task.kind === "clarify" ? "clarify" : "reply",
    replyTemplate: task.kind === "fix" && !approvalId ? "approval_required" : undefined,
  });
  await deps.queue.enqueueRun(tx, job.id, notBefore, scope.repositoryKey, accepted.limits);
  return { state: "processed" };
}
