import { repositoryKey, resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigSnapshot } from "../config/revisions.js";
import type { SourceConfig } from "../config/schema.js";
import type { NormalizedEvent } from "../providers/contracts.js";
import { descriptionChanged, matchesChangedField, matchesFilter } from "./filters.js";

export type RoutingDecision =
  | { kind: "ignored"; reasonCode: "UNAUTHORIZED_ACTOR" | "NO_MATCHING_RULE" }
  | { kind: "matched"; binding: ResolvedBinding; action: ResolvedBinding["workflow"]["action"]; grantsApproval: boolean };

function sourceIdentity(source: SourceConfig): unknown[] {
  return [
    source.id, repositoryKey(source), source.botTokenRef, source.policy.botUserId,
    [...source.policy.authorizedActorIds].sort((a, b) => a - b),
  ];
}

/** Delay, profile, and rule changes do not rewrite an already accepted job. */
export function compatibleBinding(original: ResolvedBinding, current: ResolvedBinding | undefined): current is ResolvedBinding {
  return !!current?.enabled && original.workflow.id === current.workflow.id &&
    original.workflow.action.type === current.workflow.action.type &&
    original.workflow.approval.label === current.workflow.approval.label &&
    JSON.stringify(sourceIdentity(original.workItems)) === JSON.stringify(sourceIdentity(current.workItems)) &&
    JSON.stringify(sourceIdentity(original.repository)) === JSON.stringify(sourceIdentity(current.repository));
}

export function routeEvent(snapshot: ConfigSnapshot | ResolvedConfig, event: NormalizedEvent): RoutingDecision {
  const config = "bindings" in snapshot ? snapshot : resolveConfig(snapshot);
  const source = config.sources.get(event.sourceId);
  if (!source || event.system || event.projectId !== source.projectId || event.actor.sourceId !== source.id ||
      event.actor.userId === source.policy.botUserId || !source.policy.authorizedActorIds.includes(event.actor.userId)) {
    return { kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" };
  }

  // Highest priority wins; binding IDs use code-unit ordering, independent of locale.
  const bindings = [...config.bindings.values()].sort((a, b) =>
    b.workflow.priority - a.workflow.priority || (a.binding.id < b.binding.id ? -1 : 1));
  for (const binding of bindings) {
    const endpoint = event.type === "review.comment.created" ? binding.repository : binding.workItems;
    const subject = "review" in event ? event.review : "ref" in event.workItem ? event.workItem.ref : event.workItem;
    if (!binding.enabled || endpoint.id !== source.id || subject.sourceId !== source.id ||
        subject.projectId !== source.projectId || !binding.workflow.events.includes(event.type)) continue;
    const filters = binding.workflow.filters ?? [];
    if (!filters.every(filter => matchesFilter(event, filter))) continue;
    let grantsApproval = false;
    if (binding.workflow.action.type === "implement") {
      const label = binding.workflow.approval.label;
      if (!("changes" in event) || event.workItem.state !== "open" || !event.workItem.labels.includes(label)) continue;
      grantsApproval = event.type === "work_item.created" || event.labelsAdded.includes(label);
      const descriptionEdit = binding.binding.onDescriptionChange && descriptionChanged(event);
      if (!grantsApproval && !descriptionEdit && !filters.some(filter => matchesChangedField(event, filter))) continue;
    }
    return { kind: "matched", binding, action: binding.workflow.action, grantsApproval };
  }
  return { kind: "ignored", reasonCode: "NO_MATCHING_RULE" };
}
