import { resolveConfig, type ResolvedBinding } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import type { InboxDelivery, RuntimeStore, RuntimeTransaction } from "../db/store.js";
import type { NormalizedEvent } from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { EventDisposition, EventHandler, RuntimeQueue } from "../queue/pg-boss.js";
import { loadAcceptedEvent } from "../webhooks/accept.js";
import {
  applyRevocation, approvalScope, beginApprovalObservation, bindingDeliveryIsCurrent, deliveryIsCurrent,
  findApproval, grantApproval, liveApproval, lockApprovalItem,
} from "./approval.js";
import { compatibleBinding, routeEvent } from "./route.js";

type CommentEvent = Extract<NormalizedEvent, { comment: unknown }>;

interface EventDependencies {
  config: ConfigRepository;
  providers: ProviderRegistry;
  store: RuntimeStore;
  queue: RuntimeQueue;
  now?: () => Date;
  onComment?: (
    tx: RuntimeTransaction, delivery: InboxDelivery, binding: ResolvedBinding, event: CommentEvent, signal: AbortSignal,
  ) => Promise<EventDisposition>;
}

export function createEventHandler(deps: EventDependencies): EventHandler {
  return async (tx, delivery, signal) => {
    const { config, normalization } = await loadAcceptedEvent(deps.config, deps.providers, delivery);
    if (normalization.kind === "ignored") return { state: "ignored", reasonCode: normalization.reason };
    const { event } = normalization;
    const route = routeEvent(config, event);
    if (route.kind === "ignored") return { state: "ignored", reasonCode: route.reasonCode };
    const { binding } = route;
    const revision = await deps.store.getActiveRevision(tx);
    const current = revision === config.revision ? config : revision && resolveConfig(await deps.config.loadConfig(revision));
    if (!current || !compatibleBinding(binding, current.bindings.get(binding.binding.id)) ||
        !await bindingDeliveryIsCurrent(tx, delivery.id, binding.binding.id, event.occurredAt)) {
      return { state: "ignored", reasonCode: "BINDING_CHANGED" };
    }

    if ("comment" in event) {
      if (deps.onComment) return deps.onComment(tx, delivery, binding, event, signal);
      return { state: "ignored", reasonCode: "COMMENT_ACTION_UNAVAILABLE" };
    }

    const source = binding.workItems;
    const ref = event.workItem.ref;
    const scope = approvalScope(binding, ref.iid);
    const observedAt = await beginApprovalObservation(tx);
    const item = await deps.providers.get(source.provider).loadWorkItem(source, ref);
    signal.throwIfAborted();
    await lockApprovalItem(tx, scope);
    if (!await deliveryIsCurrent(tx, delivery.id, scope, event.occurredAt)) {
      return { state: "ignored", reasonCode: "STALE_APPROVAL_EVENT" };
    }
    if (!liveApproval(item, ref, binding.workflow.approval.label)) {
      await applyRevocation(tx, { scope, reason: "APPROVAL_NOT_LIVE", observedAt, occurredAt: item.updatedAt });
      return { state: "ignored", reasonCode: "APPROVAL_NOT_LIVE" };
    }
    const now = deps.now?.() ?? new Date();
    // A configured relevant edit is also an authorized trigger, including for
    // a separate binding that did not win the initial label event.
    const existing = route.grantsApproval ? undefined : await findApproval(tx, scope, undefined, event.occurredAt);
    const approvalId = existing ?? await grantApproval(tx, scope, config.revision, event.occurredAt);
    if (!approvalId) return { state: "ignored", reasonCode: "NO_NEW_APPROVAL" };
    const notBefore = new Date(now.getTime() + binding.approvalWaitSeconds * 1000);
    const job = await deps.store.insertJob(tx, delivery.id, {
      ...scope, approvalId, repositorySourceId: binding.repository.id, notBefore, action: "implement",
    });
    await deps.queue.enqueueRun(tx, job.id, notBefore, scope.repositoryKey, config.limits);
    return { state: "processed" };
  };
}
