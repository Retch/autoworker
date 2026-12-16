import { readFile } from "node:fs/promises";
import { stringify } from "yaml";
import { resolveConfig } from "../config/resolve.js";
import { COMMIT_SHA, type ConfigRepository } from "../config/revisions.js";
import { createProviderRegistry } from "../providers/registry.js";
import { record } from "../providers/gitlab/webhook.js";
import { routeEvent } from "../workflows/route.js";
import { readSnapshot } from "./config.js";
import { CliError } from "./errors.js";

export async function simulate(repo: ConfigRepository, bindingId: string, file: string, revision?: string) {
  const config = resolveConfig(await readSnapshot(repo, revision));
  const binding = config.bindings.get(bindingId);
  if (!binding) throw new CliError("BINDING_NOT_FOUND", "The requested binding does not exist.");
  let payload;
  try {
    payload = record(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new CliError("INVALID_EVENT_FILE", "The event file must contain one GitLab webhook JSON object.");
  }
  if (!payload) throw new CliError("INVALID_EVENT_FILE", "The event file must contain one GitLab webhook JSON object.");
  const isReviewNote = payload.object_kind === "note" && record(payload.object_attributes)?.noteable_type === "MergeRequest";
  const source = isReviewNote ? binding.repository : binding.workItems;
  const normalized = createProviderRegistry().get(source.provider).normalizeEvent(source, payload);
  const route = normalized.kind === "event" ? routeEvent(config, normalized.event)
    : { kind: "ignored" as const, reasonCode: normalized.reason };
  const winner = route.kind === "matched" ? route.binding : null;
  return {
    revision: config.revision,
    requestedBinding: {
      bindingId, workflowId: binding.workflow.id, enabled: binding.enabled, matched: winner?.binding.id === bindingId,
    },
    reasonCode: route.kind === "ignored" ? route.reasonCode : winner?.binding.id === bindingId ? null : "OTHER_BINDING_SELECTED",
    eventType: normalized.kind === "event" ? normalized.event.type : null,
    winner: route.kind === "matched" ? {
      bindingId: route.binding.binding.id,
      workflowId: route.binding.workflow.id,
      profileId: route.binding.profile.id,
      filters: route.binding.workflow.filters ?? [],
      target: {
        sourceId: route.binding.repository.id, provider: route.binding.repository.provider,
        baseUrl: route.binding.repository.baseUrl, projectId: route.binding.repository.projectId,
      },
      action: route.action,
      grantsApproval: route.grantsApproval,
      approvalWaitSeconds: route.binding.approvalWaitSeconds,
    } : null,
    liveChecks: "not_run",
  };
}

export async function exportWorkflow(repo: ConfigRepository, revision: string, id: string) {
  if (!COMMIT_SHA.test(revision)) throw new CliError("INVALID_REVISION", "Export requires a full commit SHA.");
  const snapshot = await readSnapshot(repo, revision);
  if (snapshot.revision !== revision) throw new CliError("INVALID_REVISION", "The revision must identify the commit itself.");
  const config = resolveConfig(snapshot);
  const workflow = config.workflows.get(id);
  if (!workflow) throw new CliError("WORKFLOW_NOT_FOUND", "The requested workflow does not exist.");
  const profile = config.profiles.get(workflow.profile)!;
  return {
    format: "autoworker-workflow-v1", revision, workflowId: id,
    files: [
      { path: `profiles/${profile.id}.yaml`, mode: "100644", encoding: "utf8", content: stringify(profile) },
      { path: `workflows/${id}.yaml`, mode: "100644", encoding: "utf8", content: stringify(workflow) },
    ],
  };
}
