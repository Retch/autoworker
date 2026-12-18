import {
  DEFAULT_APPROVAL_WAIT_SECONDS,
  DEFAULT_LIMITS,
  parseConfigDocument,
  pointerSegment,
  type ActionType,
  type BindingConfig,
  type ConfigDiagnostic,
  type EventType,
  type MainConfig,
  type PilotLimits,
  type ProfileConfig,
  type SourceConfig,
  type WorkflowConfig,
} from "./schema.js";
import type { ConfigSnapshot } from "./revisions.js";

interface DocumentEntry<T> {
  file: string;
  config: T;
}

export interface ResolvedBinding {
  revision: string;
  binding: BindingConfig;
  enabled: boolean;
  workflow: WorkflowConfig;
  profile: ProfileConfig;
  workItems: SourceConfig;
  repository: SourceConfig;
  repositoryKey: string;
  approvalWaitSeconds: number;
}

export interface ResolvedConfig {
  revision: string;
  main: MainConfig;
  limits: PilotLimits;
  sources: ReadonlyMap<string, SourceConfig>;
  profiles: ReadonlyMap<string, ProfileConfig>;
  workflows: ReadonlyMap<string, WorkflowConfig>;
  bindings: ReadonlyMap<string, ResolvedBinding>;
}

export class ConfigValidationError extends Error {
  constructor(readonly diagnostics: ConfigDiagnostic[]) {
    super("Configuration validation failed.");
    this.name = "ConfigValidationError";
  }
}

export function canonicalGitLabBaseUrl(input: string): string {
  const url = new URL(input);
  if (
    url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
    /[\s\\?#%]/u.test(input) || !/^https:\/\/[^/@]+(?:\/|$)/u.test(input) ||
    url.pathname.replace(/\/+$/u, "").includes("//") ||
    url.pathname.split("/").some(segment => segment && !/^[a-zA-Z0-9._~-]+$/u.test(segment))
  ) {
    throw new Error("Use a trusted HTTPS GitLab base URL without credentials, query, or fragment.");
  }
  url.hostname = url.hostname.replace(/\.$/u, "");
  return url.href.replace(/\/+$/u, "");
}

export function repositoryKey(source: SourceConfig): string {
  return `${source.provider}:${canonicalGitLabBaseUrl(source.baseUrl)}:${source.projectId}`;
}

const actionEvents: Record<ActionType, readonly EventType[]> = {
  implement: ["work_item.created", "work_item.updated"],
  handle_feedback: ["work_item.comment.created", "review.comment.created"],
  reply: ["work_item.comment.created", "review.comment.created"],
};

const providerCapabilities = {
  gitlab: new Set(["workItems", "readReview", "publishReview", "replyToIssue", "replyToReview"]),
};

function analyze(snapshot: ConfigSnapshot): { diagnostics: ConfigDiagnostic[]; resolved?: ResolvedConfig } {
  const diagnostics = [...snapshot.diagnostics];
  const mainFile = "autoworker.yaml";
  const mainText = snapshot.files.get(mainFile);
  const main = mainText === undefined ? undefined : parseConfigDocument("autoworker", mainFile, mainText, diagnostics);
  const add = (code: string, file: string, fieldPath: string, message: string): void => {
    diagnostics.push({ code, file, fieldPath, message });
  };
  if (mainText === undefined && !diagnostics.some(diagnostic => diagnostic.file === mainFile)) {
    add("REQUIRED_FILE", mainFile, "", "The root configuration file is required.");
  }

  function collect<K extends "source" | "profile" | "workflow" | "binding">(
    directory: string,
    kind: K,
  ) {
    type Config = NonNullable<ReturnType<typeof parseConfigDocument<K>>>;
    const entries = new Map<string, DocumentEntry<Config>>();
    for (const [file, text] of snapshot.files) {
      if (!file.startsWith(`${directory}/`)) continue;
      const config = parseConfigDocument(kind, file, text, diagnostics);
      if (!config) continue;
      if (file !== `${directory}/${config.id}.yaml`) {
        add("ID_PATH_MISMATCH", file, "/id", "The ID must match the YAML filename.");
      }
      if (entries.has(config.id)) {
        add("DUPLICATE_ID", file, "/id", "The ID is already declared in this directory.");
      } else {
        entries.set(config.id, { file, config });
      }
    }
    return entries;
  }

  const sources = collect("sources", "source");
  const profiles = collect("profiles", "profile");
  const workflows = collect("workflows", "workflow");
  const bindings = collect("bindings", "binding");

  for (const { file, config } of sources.values()) {
    try {
      config.baseUrl = canonicalGitLabBaseUrl(config.baseUrl);
    } catch {
      add("INVALID_BASE_URL", file, "/baseUrl", "Use a trusted HTTPS GitLab base URL without credentials, query, or fragment.");
    }
    if (config.webhookSecretRef === config.botTokenRef) {
      add("SHARED_SECRET_REF", file, "/botTokenRef", "Webhook and bot credentials must have distinct references.");
    }
    if (config.policy.authorizedActorIds.includes(config.policy.botUserId)) {
      add("BOT_AS_ACTOR", file, "/policy/authorizedActorIds", "The bot cannot authorize its own work.");
    }
  }

  for (const { file, config } of workflows.values()) {
    const profile = profiles.get(config.profile)?.config;
    if (!profile) {
      add("PROFILE_NOT_FOUND", file, "/profile", "The workflow profile does not exist.");
    } else if (!profile.permittedActions.includes(config.action.type)) {
      add("ACTION_NOT_PERMITTED", file, "/action/type", "The profile does not permit the workflow action.");
    }
    if (config.slots.workItems === config.slots.repository) {
      add("DUPLICATE_SLOT", file, "/slots/repository", "Use distinct slot names for the two endpoint roles.");
    }
    if (config.events.some(event => !actionEvents[config.action.type].includes(event))) {
      add("ACTION_EVENT_MISMATCH", file, "/events", "The action cannot run for one or more configured events.");
    }
    if (config.action.type === "reply" && config.action.check) {
      add("ACTION_CHECK_NOT_ALLOWED", file, "/action/check", "A reply action does not run repository checks.");
    }
  }

  const resolvedBindings = new Map<string, ResolvedBinding>();
  for (const { file, config: binding } of bindings.values()) {
    const workflow = workflows.get(binding.workflow)?.config;
    const endpoints = new Map<string, SourceConfig>();
    for (const [slot, id] of Object.entries(binding.slots)) {
      const source = sources.get(id)?.config;
      const path = `/slots/${pointerSegment(slot)}`;
      if (!source) add("SOURCE_NOT_FOUND", file, path, "The slot references a source that does not exist.");
      else endpoints.set(slot, source);
      if (workflow && !Object.values(workflow.slots).includes(slot)) {
        add("UNKNOWN_SLOT", file, path, "The workflow does not declare this slot.");
      }
    }
    if (!workflow) {
      add("WORKFLOW_NOT_FOUND", file, "/workflow", "The binding workflow does not exist.");
      continue;
    }
    if (binding.onDescriptionChange &&
        (workflow.action.type !== "implement" || !workflow.events.includes("work_item.updated"))) {
      add("DESCRIPTION_TRIGGER_NOT_SUPPORTED", file, "/onDescriptionChange",
        "Use an implement workflow that accepts work_item.updated.");
    }
    for (const slot of new Set(Object.values(workflow.slots))) {
      if (!Object.hasOwn(binding.slots, slot)) {
        add("SLOT_REQUIRED", file, `/slots/${pointerSegment(slot)}`, "The binding must map this workflow slot.");
      }
    }
    const workItems = endpoints.get(workflow.slots.workItems);
    const repository = endpoints.get(workflow.slots.repository);
    const profile = profiles.get(workflow.profile)?.config;
    if (!workItems || !repository || !profile) continue;
    const capabilities = [
      [workflow.slots.workItems, workItems, "workItems"],
      ...(workflow.events.includes("work_item.comment.created")
        ? [[workflow.slots.workItems, workItems, "replyToIssue"] as const] : []),
      ...(workflow.events.includes("review.comment.created")
        ? [[workflow.slots.repository, repository, "readReview"] as const,
           [workflow.slots.repository, repository, "replyToReview"] as const] : []),
      ...(workflow.action.type !== "reply"
        ? [[workflow.slots.repository, repository, "publishReview"] as const] : []),
    ] as const;
    for (const [slot, source, capability] of capabilities) {
      if (!providerCapabilities[source.provider].has(capability)) {
        add("CAPABILITY_NOT_SUPPORTED", file, `/slots/${pointerSegment(slot)}`, `The provider does not support ${capability}.`);
      }
    }
    // An invalid endpoint URL already has a source diagnostic. Avoid deriving a key from it.
    if (diagnostics.length) continue;
    resolvedBindings.set(binding.id, {
      revision: snapshot.revision,
      binding,
      enabled: binding.enabled ?? true,
      workflow,
      profile,
      workItems,
      repository,
      repositoryKey: repositoryKey(repository),
      approvalWaitSeconds: workflow.approval.waitSeconds ?? DEFAULT_APPROVAL_WAIT_SECONDS,
    });
  }

  if (!main || diagnostics.length) return { diagnostics };
  const limits = { ...DEFAULT_LIMITS, ...main.limits };
  if (limits.queueHeartbeatSeconds >= limits.queueExpirySeconds) {
    add("INVALID_QUEUE_HEARTBEAT", mainFile, "/limits/queueHeartbeatSeconds", "The heartbeat must be shorter than the queue expiry.");
  }
  if (limits.codingDeadlineSeconds >= limits.queueExpirySeconds) {
    add("INVALID_CODING_DEADLINE", mainFile, "/limits/codingDeadlineSeconds", "The coding deadline must be shorter than the queue expiry.");
  }
  return {
    diagnostics,
    resolved: diagnostics.length ? undefined : {
      revision: snapshot.revision,
      main,
      limits,
      sources: new Map(Array.from(sources, ([id, entry]) => [id, entry.config])),
      profiles: new Map(Array.from(profiles, ([id, entry]) => [id, entry.config])),
      workflows: new Map(Array.from(workflows, ([id, entry]) => [id, entry.config])),
      bindings: resolvedBindings,
    },
  };
}

export function validateConfig(snapshot: ConfigSnapshot): ConfigDiagnostic[] {
  return analyze(snapshot).diagnostics;
}

export function resolveConfig(snapshot: ConfigSnapshot): ResolvedConfig {
  const { diagnostics, resolved } = analyze(snapshot);
  if (!resolved) throw new ConfigValidationError(diagnostics);
  return resolved;
}

export function resolveBinding(snapshot: ConfigSnapshot, bindingId: string): ResolvedBinding {
  const binding = resolveConfig(snapshot).bindings.get(bindingId);
  if (!binding) {
    throw new ConfigValidationError([{
      code: "BINDING_NOT_FOUND", file: "bindings/", fieldPath: "", message: "The binding does not exist.",
    }]);
  }
  return binding;
}
