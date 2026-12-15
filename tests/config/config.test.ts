import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { resolveConfig, validateConfig } from "../../src/config/resolve.js";
import { ConfigRepository, type ConfigSnapshot } from "../../src/config/revisions.js";
import { GitLabTokenTrust } from "../../src/config/credential-trust.js";
import { routeEvent } from "../../src/workflows/route.js";
import { normalizedEvent } from "../support/fixtures.js";

const exampleRoot = new URL("../../examples/config/", import.meta.url);
const exampleFiles = [
  "autoworker.yaml",
  "sources/pilot.yaml",
  "profiles/pilot.yaml",
  "workflows/implement.yaml",
  "workflows/feedback.yaml",
  "bindings/pilot-implement.yaml",
  "bindings/pilot-feedback.yaml",
  "skills/catalog.yaml",
  "skills.lock.yaml",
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
  ["skills/catalog.yaml", "skills: {}\n"],
  ["skills.lock.yaml", "skills: {}\n"],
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

  it("keeps a disabled binding resolvable but never selects it", () => {
    const value = snapshot({
      "bindings/pilot.yaml": "id: pilot\nworkflow: implement\nenabled: false\nslots:\n  issues: pilot\n  target: pilot\n",
    });
    const config = resolveConfig(value);
    expect(config.bindings.get("pilot")?.enabled).toBe(false);
    expect(routeEvent(config, pilotEvent())).toEqual({ kind: "ignored", reasonCode: "NO_MATCHING_RULE" });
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
});
