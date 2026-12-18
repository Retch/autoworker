import { describe, expect, it } from "vitest";
import type { EventFilter } from "../../src/config/schema.js";
import type { NormalizedEvent } from "../../src/providers/contracts.js";
import { matchesChangedField, matchesFilter } from "../../src/workflows/filters.js";

const labelMembership: EventFilter = {
  path: "/workItem/labels",
  op: "contains",
  value: "agent:ready",
};

function updateEvent(
  labels: string[],
  labelsAdded: string[],
  labelsRemoved: string[],
  previousLabels: string[],
): NormalizedEvent {
  return {
    sourceId: "gitlab",
    projectId: 5,
    actor: { sourceId: "gitlab", userId: 17 },
    raw: {},
    system: false,
    type: "work_item.updated",
    workItem: {
      ref: { sourceId: "gitlab", projectId: 5, kind: "work_item", iid: 11 },
      state: "open",
      labels,
      title: "Work item",
      description: "",
    },
    changes: {
      labels: { previous: previousLabels, current: labels },
    },
    labelsAdded,
    labelsRemoved,
  };
}

describe("label filters and changed-field triggers", () => {
  it("matches equality filters only when the selected normalized field equals the configured value", () => {
    const event = updateEvent(["agent:ready"], [], [], ["agent:ready"]);
    const open: EventFilter = { path: "/workItem/state", op: "equals", value: "open" };
    const closed: EventFilter = { path: "/workItem/state", op: "equals", value: "closed" };

    expect(matchesFilter(event, open)).toBe(true);
    expect(matchesFilter(event, closed)).toBe(false);
  });

  it("keeps membership matched without treating an unrelated label addition as a trigger", () => {
    const event = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );

    expect(matchesFilter(event, labelMembership)).toBe(true);
    expect(matchesChangedField(event, labelMembership)).toBe(false);
  });

  it("keeps membership matched without treating an unrelated label removal as a trigger", () => {
    const event = updateEvent(
      ["agent:ready"],
      [],
      ["priority:high"],
      ["agent:ready", "priority:high"],
    );

    expect(matchesFilter(event, labelMembership)).toBe(true);
    expect(matchesChangedField(event, labelMembership)).toBe(false);
  });

  it("recognizes an explicit addition through the normalized label delta", () => {
    const event = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );
    const filter: EventFilter = { path: "/labelsAdded", op: "added", value: "priority:high" };

    expect(matchesFilter(event, filter)).toBe(true);
    expect(matchesChangedField(event, filter)).toBe(true);
  });

  it("preserves explicit additions through previous/current label change data", () => {
    const event = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );
    const filter: EventFilter = { path: "/changes/labels", op: "added", value: "priority:high" };

    expect(matchesFilter(event, filter)).toBe(true);
    expect(matchesChangedField(event, filter)).toBe(true);
  });

  it("preserves explicit additions through raw previous/current label change data", () => {
    const normalized = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );
    const event: NormalizedEvent = {
      ...normalized,
      raw: {
        changes: {
          labels: {
            previous: ["agent:ready"],
            current: ["agent:ready", "priority:high"],
          },
        },
      },
    };
    const filter: EventFilter = {
      path: "/raw/changes/labels",
      op: "added",
      value: "priority:high",
    };

    expect(matchesFilter(event, filter)).toBe(true);
    expect(matchesChangedField(event, filter)).toBe(true);
  });

  it("does not mistake raw label objects for normalized label names", () => {
    const normalized = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );
    const event: NormalizedEvent = {
      ...normalized,
      raw: {
        changes: {
          labels: {
            previous: [{ title: "agent:ready" }],
            current: [{ title: "agent:ready" }, { title: "priority:high" }],
          },
        },
        labels: [{ title: "agent:ready" }, { title: "priority:high" }],
        object_attributes: { labels: [{ title: "agent:ready" }, { title: "priority:high" }] },
      },
    };
    const rawAddition: EventFilter = {
      path: "/raw/changes/labels",
      op: "added",
      value: "priority:high",
    };
    const labelMembership: EventFilter = {
      path: "/raw/labels",
      op: "contains",
      value: "priority:high",
    };

    expect(matchesChangedField(event, rawAddition)).toBe(false);
    expect(matchesChangedField(event, labelMembership)).toBe(false);
  });

  const existenceFilters: EventFilter[] = [
    { path: "/changes/labels", op: "exists" },
    { path: "/raw/changes/labels", op: "exists" },
    { path: "/raw/object_attributes/labels", op: "exists" },
  ];

  it.each(existenceFilters)("does not promote label-field existence to a change trigger: $path", filter => {
    const event = updateEvent(
      ["agent:ready", "priority:high"],
      ["priority:high"],
      [],
      ["agent:ready"],
    );

    expect(matchesChangedField(event, filter)).toBe(false);
  });
});
