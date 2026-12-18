import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { resolveConfig, validateConfig } from "../../src/config/resolve.js";
import { ConfigRepository, type ConfigSnapshot } from "../../src/config/revisions.js";
import { GitLabTokenTrust } from "../../src/config/credential-trust.js";
import { DEFAULT_LIMITS } from "../../src/config/schema.js";
import { normalizeEvent } from "../../src/providers/gitlab/webhook.js";
import type { Payload } from "../../src/providers/contracts.js";
import { routeEvent } from "../../src/workflows/route.js";
import { normalizedEvent } from "../support/fixtures.js";

const exampleRoot = new URL("../../examples/config/", import.meta.url);
const sanitizedIssueEvent = new URL("../../examples/events/gitlab-issue-opened.json", import.meta.url);
const issueOnlyFiles = [
  "autoworker.yaml",
  "sources/pilot.yaml",
  "profiles/pilot.yaml",
  "workflows/implement.yaml",
  "bindings/pilot-implement.yaml",
] as const;
const exampleFiles = [
  "autoworker.yaml",
  "sources/pilot.yaml",
  "profiles/pilot.yaml",
  "workflows/implement.yaml",
  "workflows/feedback.yaml",
  "bindings/pilot-implement.yaml",
  "bindings/pilot-feedback.yaml",
] as const;

const baseFiles = new Map<string, string>([
  ["autoworker.yaml", "schemaVersion: 1\nrunner:\n  transport: acp-stdio\n  command: npx\n  args: [--yes, --package=@opencode/cli@2.5.1, --, opencode, acp]\n"],
  ["sources/pilot.yaml", [
    "id: pilot", "provider: gitlab", "baseUrl: https://gitlab.example.test", "projectId: 5",
    "webhookSecretRef: TEST_WEBHOOK", "webhookVerification: legacy-secret", "botTokenRef: TEST_BOT",
    "policy:", "  botUserId: 900", "  authorizedActorIds: [17]",
  ].join("\n")],
  ["profiles/pilot.yaml", [
    "id: pilot", "model: openai/test-model", "instructions: Use the task context.",
    "permittedActions: [implement, handle_feedback, reply]",
  ].join("\n")],
  ["workflows/implement.yaml", [
    "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
    "profile: pilot", "slots:", "  workItems: issues", "  repository: target",
    "approval:", "  label: agent:ready", "action:", "  type: implement",
  ].join("\n")],
  ["bindings/pilot.yaml", "id: pilot\nworkflow: implement\nslots:\n  issues: pilot\n  target: pilot\n"],
]);

function snapshot(overrides: Readonly<Record<string, string | null | undefined>> = {}): ConfigSnapshot {
  const files = new Map(baseFiles);
  for (const [file, text] of Object.entries(overrides)) {
    if (text === undefined) continue;
    if (text === null) files.delete(file);
    else files.set(file, text);
  }
  return { revision: "a".repeat(40), files, diagnostics: [] };
}

async function loadExample(): Promise<ConfigSnapshot> {
  const files = new Map<string, string>();
  for (const file of exampleFiles) files.set(file, await readFile(new URL(file, exampleRoot), "utf8"));
  return { revision: "b".repeat(40), files, diagnostics: [] };
}

async function loadIssueOnlyExample(): Promise<ConfigSnapshot> {
  const files = new Map<string, string>();
  for (const file of issueOnlyFiles) files.set(file, await readFile(new URL(file, exampleRoot), "utf8"));
  files.set("profiles/pilot.yaml", [
    "id: pilot",
    "model: openai/gpt-5.2",
    "instructions: Make the smallest change that solves the issue. Leave merging to the reviewers.",
    "permittedActions: [implement]",
    "",
  ].join("\n"));
  return { revision: "d".repeat(40), files, diagnostics: [] };
}

async function issuePayload(): Promise<Payload> {
  return JSON.parse(await readFile(sanitizedIssueEvent, "utf8")) as Payload;
}

function diagnosticFor(value: ConfigSnapshot, code: string) {
  const diagnostic = validateConfig(value).find(item => item.code === code);
  if (!diagnostic) throw new Error(`expected diagnostic ${code}`);
  return diagnostic;
}

const pilotEvent = () => normalizedEvent({
  sourceId: "pilot",
  actor: { sourceId: "pilot", userId: 17 },
  workItem: { ref: { sourceId: "pilot", projectId: 5, kind: "work_item", iid: 11 } },
});

describe("V1 configuration regression coverage", () => {
  it("resolves the shipped example configuration", async () => {
    const config = resolveConfig(await loadExample());
    expect(config.bindings.get("pilot-implement")).toMatchObject({
      enabled: true,
      approvalWaitSeconds: 30,
      workflow: { action: { type: "implement" } },
    });
  });

  it("opts one implementation binding into description edits without changing its workflow", () => {
    const edit = pilotEvent();
    edit.type = "work_item.updated";
    edit.labelsAdded = [];
    edit.changes = { description: { previous: null, current: edit.workItem.description } };
    const file = "bindings/pilot.yaml";
    const enabled = snapshot({ [file]: `${baseFiles.get(file)}onDescriptionChange: true\n` });
    expect(routeEvent(snapshot(), edit)).toMatchObject({ kind: "ignored" });
    expect(routeEvent(enabled, edit)).toMatchObject({
      kind: "matched", binding: { binding: { id: "pilot" } }, grantsApproval: false,
    });
    expect(routeEvent(enabled, pilotEvent())).toMatchObject({ kind: "matched", grantsApproval: true });
  });

  it("rejects description triggers on workflows that cannot implement issue updates", () => {
    const file = "bindings/pilot.yaml";
    const value = snapshot({
      [file]: `${baseFiles.get(file)}onDescriptionChange: true\n`,
      "workflows/implement.yaml": baseFiles.get("workflows/implement.yaml")!.replace(", work_item.updated", ""),
    });
    expect(diagnosticFor(value, "DESCRIPTION_TRIGGER_NOT_SUPPORTED"))
      .toMatchObject({ file, fieldPath: "/onDescriptionChange" });
  });

  it("routes an issue-only five-file config with no skills or feedback files", async () => {
    const snapshot = await loadIssueOnlyExample();
    expect([...snapshot.files.keys()].sort()).toEqual([...issueOnlyFiles].sort());

    const config = resolveConfig(snapshot);
    const profile = config.profiles.get("pilot");
    const source = config.sources.get("pilot");
    expect(profile).toEqual({
      id: "pilot",
      model: "openai/gpt-5.2",
      instructions: "Make the smallest change that solves the issue. Leave merging to the reviewers.",
      permittedActions: ["implement"],
    });
    expect(config.workflows.has("feedback")).toBe(false);
    expect(config.limits).toEqual(DEFAULT_LIMITS);
    expect(source).toBeDefined();

    const normalized = normalizeEvent(source!, await issuePayload());
    expect(normalized.kind).toBe("event");
    if (normalized.kind !== "event") throw new Error("expected sanitized issue event");

    const decision = routeEvent(config, normalized.event);
    expect(decision).toMatchObject({
      kind: "matched",
      grantsApproval: true,
      action: { type: "implement" },
      binding: {
        binding: { id: "pilot-implement", slots: { issues: "pilot", target: "pilot" } },
        workflow: { slots: { workItems: "issues", repository: "target" } },
        workItems: { id: "pilot", projectId: 123 },
        repository: { id: "pilot", projectId: 123 },
        approvalWaitSeconds: 30,
      },
    });
    if (decision.kind !== "matched") throw new Error("expected issue-only binding to match");
    expect(decision.binding.workItems).toBe(decision.binding.repository);
  });

  it.each([
    {
      label: "missing workflow",
      overrides: { "bindings/pilot.yaml": "id: pilot\nworkflow: missing\nslots:\n  issues: pilot\n  target: pilot\n" },
      code: "WORKFLOW_NOT_FOUND",
      file: "bindings/pilot.yaml",
      fieldPath: "/workflow",
    },
    {
      label: "missing source",
      overrides: { "bindings/pilot.yaml": "id: pilot\nworkflow: implement\nslots:\n  issues: missing\n  target: pilot\n" },
      code: "SOURCE_NOT_FOUND",
      file: "bindings/pilot.yaml",
      fieldPath: "/slots/issues",
    },
    {
      label: "missing profile",
      overrides: {
        "profiles/pilot.yaml": "id: pilot\nmodel: openai/test-model\ninstructions: Use the task context.\npermittedActions: [implement]\n",
        "workflows/implement.yaml": "id: implement\nevents: [work_item.created, work_item.updated]\npriority: 100\nprofile: missing\nslots:\n  workItems: issues\n  repository: target\napproval:\n  label: agent:ready\naction:\n  type: implement\n",
      },
      code: "PROFILE_NOT_FOUND",
      file: "workflows/implement.yaml",
      fieldPath: "/profile",
    },
  ])("reports $label with stable file and field path", input => {
    expect(diagnosticFor(snapshot(input.overrides), input.code))
      .toMatchObject({ file: input.file, fieldPath: input.fieldPath });
  });

  it("reports an incompatible configured action/event pair", () => {
    const value = snapshot({
      "workflows/implement.yaml": [
        "id: implement", "events: [review.comment.created]", "priority: 100", "profile: pilot",
        "slots:", "  workItems: issues", "  repository: target", "approval:", "  label: agent:ready",
        "action:", "  type: implement",
      ].join("\n"),
    });
    expect(diagnosticFor(value, "ACTION_EVENT_MISMATCH"))
      .toMatchObject({ file: "workflows/implement.yaml", fieldPath: "/events" });
  });

  it("requires the target slot even when the issue source is already mapped", () => {
    const value = snapshot({
      "bindings/pilot.yaml": "id: pilot\nworkflow: implement\nslots:\n  issues: pilot\n",
    });
    expect(diagnosticFor(value, "SLOT_REQUIRED"))
      .toMatchObject({ file: "bindings/pilot.yaml", fieldPath: "/slots/target" });
  });

  it("rejects obsolete profile skill selections instead of silently ignoring them", () => {
    const value = snapshot({
      "profiles/pilot.yaml": `${baseFiles.get("profiles/pilot.yaml")}\nskills:\n  required: [guidance]\n`,
    });
    expect(diagnosticFor(value, "UNKNOWN_FIELD"))
      .toMatchObject({ file: "profiles/pilot.yaml", fieldPath: "/skills" });
  });

  it("keeps a disabled binding resolvable but never selects it", () => {
    const value = snapshot({
      "bindings/pilot.yaml": "id: pilot\nworkflow: implement\nenabled: false\nslots:\n  issues: pilot\n  target: pilot\n",
    });
    const config = resolveConfig(value);
    expect(config.bindings.get("pilot")?.enabled).toBe(false);
    expect(routeEvent(config, pilotEvent())).toEqual({ kind: "ignored", reasonCode: "NO_MATCHING_RULE" });
  });

  it("accepts an unknown OpenCode provider and nested model ID but no profile credentials", () => {
    const file = "profiles/pilot.yaml";
    const model = "custom-provider/vendor/future-model";
    const profile = baseFiles.get(file)!.replace("openai/test-model", model);
    expect(resolveConfig(snapshot({ [file]: profile })).profiles.get("pilot")?.model).toBe(model);
    expect(validateConfig(snapshot({ [file]: `${profile}\napiKey: forbidden` })))
      .toContainEqual(expect.objectContaining({ file, fieldPath: "/apiKey" }));
  });

  it("rejects an invalid model with its exact profile field path", () => {
    const value = snapshot({
      "profiles/pilot.yaml": "id: pilot\nmodel: invalid model\ninstructions: Use the task context.\npermittedActions: [implement]\n",
    });
    expect(diagnosticFor(value, "SCHEMA_INVALID"))
      .toMatchObject({ file: "profiles/pilot.yaml", fieldPath: "/model" });
  });

  it("rejects inline GitLab credentials in a source URL without exposing them", () => {
    const value = snapshot({
      "sources/pilot.yaml": baseFiles.get("sources/pilot.yaml")!
        .replace("https://gitlab.example.test", "https://operator:private-token@gitlab.example.test"),
    });

    expect(diagnosticFor(value, "INVALID_BASE_URL"))
      .toMatchObject({ file: "sources/pilot.yaml", fieldPath: "/baseUrl" });
    expect(validateConfig(value).map(diagnostic => diagnostic.message).join("\n"))
      .not.toContain("private-token");
  });

  it.each([
    ["default", "", 30],
    ["custom 60-second", "  waitSeconds: 60\n", 60],
    ["zero", "  waitSeconds: 0\n", 0],
  ])("resolves the %s approval delay", (_label, delay, expected) => {
    const value = snapshot({
      "workflows/implement.yaml": [
        "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
        "profile: pilot", "slots:", "  workItems: issues", "  repository: target", "approval:",
        "  label: agent:ready", delay.trimEnd(), "action:", "  type: implement",
      ].filter(Boolean).join("\n"),
    });
    expect(resolveConfig(value).bindings.get("pilot")?.approvalWaitSeconds).toBe(expected);
  });

  it("keeps an explicit zero-second delay distinct from the omitted 30-second default", () => {
    const omitted = resolveConfig(snapshot()).bindings.get("pilot")?.approvalWaitSeconds;
    const zero = resolveConfig(snapshot({
      "workflows/implement.yaml": [
        "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
        "profile: pilot", "slots:", "  workItems: issues", "  repository: target", "approval:",
        "  label: agent:ready", "  waitSeconds: 0", "action:", "  type: implement",
      ].join("\n"),
    })).bindings.get("pilot")?.approvalWaitSeconds;
    expect(omitted).toBe(30);
    expect(zero).toBe(0);
  });

  it("rejects a negative approval delay at the workflow field", () => {
    const value = snapshot({
      "workflows/implement.yaml": [
        "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
        "profile: pilot", "slots:", "  workItems: issues", "  repository: target", "approval:",
        "  label: agent:ready", "  waitSeconds: -1", "action:", "  type: implement",
      ].join("\n"),
    });
    expect(diagnosticFor(value, "SCHEMA_INVALID"))
      .toMatchObject({ file: "workflows/implement.yaml", fieldPath: "/approval/waitSeconds" });
  });

  it("rejects a fractional approval delay at the workflow field", () => {
    const value = snapshot({
      "workflows/implement.yaml": [
        "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
        "profile: pilot", "slots:", "  workItems: issues", "  repository: target", "approval:",
        "  label: agent:ready", "  waitSeconds: 0.5", "action:", "  type: implement",
      ].join("\n"),
    });
    expect(diagnosticFor(value, "SCHEMA_INVALID"))
      .toMatchObject({ file: "workflows/implement.yaml", fieldPath: "/approval/waitSeconds" });
  });

  it("reports duplicate YAML keys, unknown fields, and unsupported schema versions", () => {
    expect(diagnosticFor(snapshot({
      "profiles/pilot.yaml": "id: pilot\nmodel: openai/test-model\ninstructions: first\ninstructions: second\npermittedActions: [implement]\n",
    }), "DUPLICATE_YAML_KEY")).toMatchObject({
      file: "profiles/pilot.yaml",
      fieldPath: "",
    });
    expect(diagnosticFor(snapshot({
      "profiles/pilot.yaml": "id: pilot\nmodel: openai/test-model\ninstructions: Use the task context.\npermittedActions: [implement]\nextra: true\n",
    }), "UNKNOWN_FIELD")).toMatchObject({
      file: "profiles/pilot.yaml",
      fieldPath: "/extra",
    });
    expect(diagnosticFor(snapshot({
      "autoworker.yaml": "schemaVersion: 2\nrunner:\n  transport: acp-stdio\n  command: npx\n  args: [--yes, --package=@opencode/cli@2.5.1, --, opencode, acp]\n",
    }), "UNSUPPORTED_SCHEMA_VERSION")).toMatchObject({
      file: "autoworker.yaml",
      fieldPath: "/schemaVersion",
    });
  });

  it("reports duplicate IDs even when they are declared in different files", () => {
    const value = snapshot({
      "profiles/other.yaml": "id: pilot\nmodel: openai/test-model\ninstructions: Use the task context.\npermittedActions: [implement]\n",
    });
    expect(diagnosticFor(value, "DUPLICATE_ID"))
      .toMatchObject({ file: "profiles/other.yaml", fieldPath: "/id" });
  });

  it("leaves the active revision unchanged when activation validation fails", async () => {
    const activeRevision = "c".repeat(40);
    const invalid = snapshot({
      "profiles/pilot.yaml": "id: pilot\nmodel: invalid model\ninstructions: Use the task context.\npermittedActions: [implement]\n",
    });
    const repository = new ConfigRepository(".");
    repository.loadConfig = async () => invalid;
    let active = activeRevision;
    const pointer = {
      getActiveRevision: async () => active,
      compareAndSetActiveRevision: async (_expected: string | null, revision: string) => {
        active = revision;
        return true;
      },
    };

    await expect(repository.applyRevision(
      invalid.revision,
      activeRevision,
      pointer,
      new GitLabTokenTrust({ TEST_BOT: "https://gitlab.example.test" }),
    )).rejects.toThrow();
    expect(active).toBe(activeRevision);
  });

  it("uses a stable binding-ID tie break when priorities are equal", () => {
    const value = snapshot({
      "bindings/zeta.yaml": "id: zeta\nworkflow: implement\nslots:\n  issues: pilot\n  target: pilot\n",
      "bindings/alpha.yaml": "id: alpha\nworkflow: implement\nslots:\n  issues: pilot\n  target: pilot\n",
    });
    expect(routeEvent(resolveConfig(value), pilotEvent()))
      .toMatchObject({ kind: "matched", binding: { binding: { id: "alpha" } } });
  });

  it("ignores an unallowlisted actor and an event from a foreign project", async () => {
    const config = resolveConfig(await loadIssueOnlyExample());
    const source = config.sources.get("pilot")!;

    const unauthorizedPayload: Payload = { ...await issuePayload(), user: { id: 790 } };
    const unauthorized = normalizeEvent(source, unauthorizedPayload);
    expect(unauthorized.kind).toBe("event");
    if (unauthorized.kind !== "event") throw new Error("expected normalized issue event");
    expect(routeEvent(config, unauthorized.event))
      .toEqual({ kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });

    const foreignSource = { ...source, projectId: 124 };
    const foreignPayload: Payload = { ...await issuePayload(), project: { id: 124 } };
    const foreign = normalizeEvent(foreignSource, foreignPayload);
    expect(foreign.kind).toBe("event");
    if (foreign.kind !== "event") throw new Error("expected normalized foreign project event");
    expect(routeEvent(config, foreign.event))
      .toEqual({ kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });
  });
});
