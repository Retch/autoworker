import { execFileSync } from "node:child_process";
import { cpSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { cliEnv, runCli } from "../support/cli.js";

it("validates the shipped example against the packaged schemas", () => {
  expect(runCli(["config", "validate", "--config", "examples/config"])).toMatchObject({
    ok: true, revision: "working-tree",
  });
});

it("distinguishes a missing event argument from a configuration failure", () => {
  const result = runCli(["workflow", "simulate", "--binding", "pilot-implement"], { status: 2 });
  expect(result).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS", message: expect.stringContaining("--event") });
});

it("reports why an issue without the approval label was ignored", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "autoworker-event-"));
  const event = JSON.parse(readFileSync("examples/events/gitlab-issue-opened.json", "utf8"));
  const file = join(dir.path, "unapproved.json");
  writeFileSync(file, JSON.stringify({ ...event, labels: [] }));

  const result = runCli([
    "workflow", "simulate", "--config", "examples/config", "--binding", "pilot-implement", "--event", file,
  ]);
  expect(result).toMatchObject({
    ok: true, requestedBinding: { matched: false }, winner: null, reasonCode: "NO_MATCHING_RULE", liveChecks: "not_run",
  });
});

function git(directory: string, ...args: string[]) {
  return execFileSync("git", [
    "-c", "user.name=Author", "-c", "user.email=author@example.test", ...args,
  ], {
    cwd: directory, env: cliEnv, encoding: "utf8", stdio: "pipe",
  }).trim();
}

function commitExample(directory: string) {
  cpSync("examples/config", directory, { recursive: true });
  git(directory, "init", "--template=");
  git(directory, "add", ".");
  git(directory, "commit", "-m", "test: add pilot configuration");
  return git(directory, "rev-parse", "HEAD");
}

it("shows only the working-tree changes relative to HEAD", () => {
  using config = mkdtempDisposableSync(join(tmpdir(), "autoworker-diff-"));
  const baseRevision = commitExample(config.path);
  const path = "bindings/pilot-implement.yaml";
  const before = readFileSync(join(config.path, path), "utf8");
  const after = `${before}\nenabled: false\n`;
  writeFileSync(join(config.path, path), after);

  expect(runCli(["config", "diff", "--config", config.path], { git: true })).toMatchObject({
    ok: true, baseRevision, revision: "working-tree", changes: [{ path, before, after }],
  });
});

it("exports only the committed workflow and profile, excluding credentials and local bindings", () => {
  using config = mkdtempDisposableSync(join(tmpdir(), "autoworker-export-"));
  const revision = commitExample(config.path);
  git(config.path, "rm", "profiles/pilot.yaml");
  git(config.path, "commit", "-m", "test: remove profile from HEAD");

  const result = runCli([
    "workflow", "export", "--config", config.path, "--revision", revision, "implement",
  ], { git: true });
  expect(JSON.stringify(result)).not.toMatch(/PILOT_GITLAB_BOT_PAT|PILOT_GITLAB_WEBHOOK|pilot-implement|pilot-feedback/);
  const files = result.files.map((file: { content: string }) => ({ ...file, content: parse(file.content) }));
  const expected = ["profiles/pilot.yaml", "workflows/implement.yaml"].map(path => ({
    path, mode: "100644", encoding: "utf8", content: parse(readFileSync(join("examples/config", path), "utf8")),
  }));
  expect(files).toHaveLength(2);
  expect({ ...result, files }).toEqual({
    ok: true, format: "autoworker-workflow-v1", revision, workflowId: "implement",
    files: expect.arrayContaining(expected),
  });
});
