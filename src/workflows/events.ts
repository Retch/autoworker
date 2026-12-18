import { resolveConfig } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import { botBranch, findPendingBotBranch, findWorkLink } from "../db/publication.js";
import type { RuntimeStore } from "../db/store.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { EventHandler, RuntimeQueue } from "../queue/pg-boss.js";
import { loadAcceptedEvent } from "../webhooks/accept.js";
import {
  applyRevocation, approvalScope, beginApprovalObservation, bindingDeliveryIsCurrent, deliveryIsCurrent,
  findApproval, grantApproval, liveApproval, lockApprovalItem,
} from "./approval.js";
import { descriptionChanged } from "./filters.js";
import { compatibleBinding, routeEvent } from "./route.js";
import { enqueueReviewTask } from "./review.js";

interface EventDependencies {
  config: ConfigRepository;
  providers: ProviderRegistry;
  store: RuntimeStore;
  queue: RuntimeQueue;
  now?: () => Date;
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
      return enqueueReviewTask(deps, tx, delivery, binding, event, config, current, signal);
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
    const existing = route.grantsApproval ? undefined : await findApproval(tx, scope, undefined, event.occurredAt);
    if (descriptionChanged(event)) {
      const branch = botBranch(scope);
      const owner = await findWorkLink(tx, scope.repositoryKey, { branch }) ??
        await findPendingBotBranch(tx, scope.repositoryKey, branch);
      if (owner && (owner.implementationBindingId !== scope.bindingId ||
          owner.workItemSourceId !== scope.workItemSourceId)) {
        return { state: "ignored", reasonCode: "IMPLEMENTATION_BINDING_MISMATCH" };
      }
      // Preserve standalone change filters, but never let a rerun replace a withdrawn grant.
      if (!route.grantsApproval && !existing && (owner || binding.binding.onDescriptionChange)) {
        return { state: "ignored", reasonCode: "NO_ACTIVE_APPROVAL" };
      }
      if (owner && "confirmedApprovalId" in owner && owner.confirmedApprovalId === existing) {
        return { state: "ignored", reasonCode: "PENDING_BRANCH_REQUIRES_REAPPROVAL" };
      }
    }
    const approvalId = existing ?? await grantApproval(tx, scope, config.revision, event.occurredAt);
    if (!approvalId) return { state: "ignored", reasonCode: "NO_NEW_APPROVAL" };
    const now = deps.now?.() ?? new Date();
    const notBefore = new Date(now.getTime() + binding.approvalWaitSeconds * 1000);
    const job = await deps.store.insertJob(tx, delivery.id, {
      ...scope, approvalId, repositorySourceId: binding.repository.id, notBefore, action: "implement",
    });
    await deps.queue.enqueueRun(tx, job.id, notBefore, scope.repositoryKey, config.limits);
    return { state: "processed" };
  };
}
