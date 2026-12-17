import type { EventFilter } from "../config/schema.js";
import type { NormalizedEvent } from "../providers/contracts.js";

function at(value: unknown, segments: readonly string[]): unknown {
  for (const key of segments) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/u.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function path(pointer: string): string[] {
  return pointer.slice(1).split("/").map(segment => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export function matchesFilter(event: NormalizedEvent, filter: EventFilter): boolean {
  const keys = path(filter.path);
  const value = at(event, keys);
  switch (filter.op) {
    case "exists": return value !== undefined;
    case "equals": return value === filter.value;
    case "contains":
      return Array.isArray(value) ? value.includes(filter.value)
        : typeof value === "string" && typeof filter.value === "string" && value.includes(filter.value);
    case "added": {
      // Normalized delta arrays, or an explicit previous/current change object.
      if (keys.length === 1 && keys[0] === "labelsAdded") {
        return Array.isArray(value) && value.includes(filter.value);
      }
      if (keys.length === 2 && keys[0] === "workItem" && keys[1] === "labels" && "labelsAdded" in event) {
        return typeof filter.value === "string" && event.labelsAdded.includes(filter.value);
      }
      const previous = at(value, ["previous"]);
      const current = at(value, ["current"]);
      return Array.isArray(previous) && Array.isArray(current) &&
        !previous.includes(filter.value) && current.includes(filter.value);
    }
  }
}

export function descriptionChanged(event: NormalizedEvent): boolean {
  if (event.type !== "work_item.updated") return false;
  const previous = at(event.changes, ["description", "previous"]);
  const current = at(event.changes, ["description", "current"]);
  return (typeof previous === "string" || previous === null) &&
    (typeof current === "string" || current === null) && (previous ?? "") !== (current ?? "");
}

export function matchesChangedField(event: NormalizedEvent, filter: EventFilter): boolean {
  const keys = path(filter.path);

  // The normalized label delta is an explicit trigger surface, unlike a label
  // membership filter, which describes only the issue's current state.
  if (keys.length === 1 && keys[0] === "labelsAdded") {
    return filter.op === "added" && matchesFilter(event, filter);
  }
  if (!("changes" in event)) return false;

  const isLabelField = (keys[0] === "workItem" && keys[1] === "labels") ||
    (keys[0] === "changes" && keys[1] === "labels") ||
    (keys[0] === "raw" && (
      keys[1] === "labels" ||
      (keys[1] === "changes" && keys[2] === "labels") ||
      (keys[1] === "object_attributes" && keys[2] === "labels")
    ));
  if (isLabelField) {
    // Keep only explicit additions as triggers. matchesFilter retains the
    // path-specific addition semantics, and raw label objects do not compare
    // equal to normalized label-name strings.
    return filter.op === "added" && matchesFilter(event, filter);
  }

  const field = keys[0] === "changes" ? keys[1]
    : keys[0] === "raw" && (keys[1] === "changes" || keys[1] === "object_attributes") ? keys[2]
    : keys[0] === "workItem" ? keys[1] : undefined;
  if (field === "description") return descriptionChanged(event);
  if (!field || ["relative_position", "position", "updated_at", "updated_by_id", "last_edited_at",
    "last_edited_by_id", "state", "state_id"].includes(field)) return false;
  const change = at(event.changes, [field]);
  return change !== undefined && at(change, ["previous"]) !== at(change, ["current"]);
}
