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

export function matchesChangedField(event: NormalizedEvent, filter: EventFilter): boolean {
  if (!("changes" in event)) return false;
  const keys = path(filter.path);
  const field = keys[0] === "changes" ? keys[1]
    : keys[0] === "raw" && (keys[1] === "changes" || keys[1] === "object_attributes") ? keys[2]
    : keys[0] === "workItem" ? keys[1] : undefined;
  if (!field || ["relative_position", "position", "updated_at", "updated_by_id", "last_edited_at",
    "last_edited_by_id", "state", "state_id"].includes(field)) return false;
  if (field === "labels") return event.labelsAdded.length + event.labelsRemoved.length > 0;
  const change = at(event.changes, [field]);
  return change !== undefined && at(change, ["previous"]) !== at(change, ["current"]);
}
