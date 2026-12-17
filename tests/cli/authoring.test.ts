import { cpSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCli } from "../support/cli.js";

it("identifies a broken source slot, then validates and simulates the corrected binding offline", () => {
  using config = mkdtempDisposableSync(join(tmpdir(), "autoworker-authoring-"));
  cpSync("examples/config", config.path, { recursive: true });
  const file = "bindings/pilot-implement.yaml";
  const binding = join(config.path, file);
  const valid = readFileSync(binding, "utf8");
  writeFileSync(binding, valid.replace("issues: pilot", "issues: missing"));

  const validate = ["config", "validate", "--config", config.path];
  expect(runCli(validate, { status: 1 })).toMatchObject({
    ok: false, code: "CONFIG_INVALID",
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: "SOURCE_NOT_FOUND", file, fieldPath: "/slots/issues" }),
    ]),
  });

  writeFileSync(binding, valid);
  expect(runCli(validate)).toMatchObject({ ok: true, revision: "working-tree" });
  const simulation = runCli([
    "workflow", "simulate", "--config", config.path, "--binding", "pilot-implement",
    "--event", "examples/events/gitlab-issue-opened.json",
  ]);
  expect(simulation).toMatchObject({
    ok: true, revision: "working-tree", liveChecks: "not_run",
    eventType: "work_item.created", reasonCode: null,
    requestedBinding: { bindingId: "pilot-implement", enabled: true, matched: true },
    winner: {
      bindingId: "pilot-implement", workflowId: "implement", profileId: "pilot",
      target: { sourceId: "pilot", provider: "gitlab", baseUrl: "https://gitlab.example.com", projectId: 123 },
      action: { type: "implement" }, grantsApproval: true, approvalWaitSeconds: 30,
    },
  });
});

it("simulates the optional description trigger on the original issue binding", () => {
  using config = mkdtempDisposableSync(join(tmpdir(), "autoworker-description-"));
  cpSync("examples/config", config.path, { recursive: true });
  const command = ["workflow", "simulate", "--config", config.path, "--binding", "pilot-implement", "--event"];
  const edit = "examples/events/gitlab-issue-description-changed.json";
  expect(runCli([...command, edit])).toMatchObject({ winner: null, reasonCode: "NO_MATCHING_RULE" });

  const file = join(config.path, "bindings/pilot-implement.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("# onDescriptionChange: true", "onDescriptionChange: true"));
  expect(runCli([...command, "examples/events/gitlab-issue-opened.json"])).toMatchObject({
    winner: { bindingId: "pilot-implement", grantsApproval: true },
  });
  expect(runCli([...command, edit])).toMatchObject({
    winner: { bindingId: "pilot-implement", grantsApproval: false, approvalWaitSeconds: 30 },
    liveChecks: "not_run",
  });
});
