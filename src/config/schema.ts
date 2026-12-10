import { Ajv, type ErrorObject } from "ajv";
import { parseDocument } from "yaml";
import autoworkerSchema from "../../schemas/v1/autoworker.schema.json" with { type: "json" };
import bindingSchema from "../../schemas/v1/binding.schema.json" with { type: "json" };
import profileSchema from "../../schemas/v1/profile.schema.json" with { type: "json" };
import sourceSchema from "../../schemas/v1/source.schema.json" with { type: "json" };
import workflowSchema from "../../schemas/v1/workflow.schema.json" with { type: "json" };
import skillCatalogSchema from "../../schemas/v1/skill-catalog.schema.json" with { type: "json" };
import skillLockSchema from "../../schemas/v1/skill-lock.schema.json" with { type: "json" };
import type { SkillCatalog, SkillLock } from "../skills/catalog.js";

export type EventType =
  | "work_item.created"
  | "work_item.updated"
  | "work_item.closed"
  | "work_item.comment.created"
  | "review.comment.created";

export type ActionType = "implement" | "handle_feedback" | "reply";

export interface PilotLimits {
  codingDeadlineSeconds: number;
  queueHeartbeatSeconds: number;
  queueExpirySeconds: number;
  cancellationPollSeconds: number;
  approvalPollSeconds: number;
}

export const DEFAULT_LIMITS: Readonly<PilotLimits> = Object.freeze({
  codingDeadlineSeconds: 1200,
  queueHeartbeatSeconds: 30,
  queueExpirySeconds: 1800,
  cancellationPollSeconds: 2,
  approvalPollSeconds: 30,
});

export const DEFAULT_APPROVAL_WAIT_SECONDS = 30;

export interface MainConfig {
  schemaVersion: 1;
  runner: { transport: "acp-stdio"; command: "npx"; args: string[] };
  limits?: Partial<PilotLimits>;
}

export interface SourceConfig {
  id: string;
  provider: "gitlab";
  baseUrl: string;
  projectId: number;
  webhookSecretRef: string;
  webhookVerification: "signing-token" | "legacy-secret";
  botTokenRef: string;
  policy: { botUserId: number; authorizedActorIds: number[] };
}

export interface ProfileConfig {
  id: string;
  model: string;
  instructions: string;
  permittedActions: ActionType[];
  skills?: { required?: string[]; optional?: string[] };
}

export type EventFilter =
  | { path: string; op: "exists" }
  | { path: string; op: "equals" | "contains" | "added"; value: boolean | null | number | string };

export interface WorkflowConfig {
  id: string;
  events: EventType[];
  filters?: EventFilter[];
  priority: number;
  profile: string;
  slots: { workItems: string; repository: string };
  approval: { label: string; waitSeconds?: number };
  action: { type: ActionType; check?: [string, ...string[]] };
}

export interface BindingConfig {
  id: string;
  workflow: string;
  enabled?: boolean;
  slots: Record<string, string>;
}

export interface ConfigDiagnostic {
  code: string;
  file: string;
  /** JSON Pointer; the empty string points at the whole document. */
  fieldPath: string;
  message: string;
}

const ajv = new Ajv({ allErrors: true, strict: true, ownProperties: true });
const validators = {
  autoworker: ajv.compile<MainConfig>(autoworkerSchema),
  source: ajv.compile<SourceConfig>(sourceSchema),
  profile: ajv.compile<ProfileConfig>(profileSchema),
  workflow: ajv.compile<WorkflowConfig>(workflowSchema),
  binding: ajv.compile<BindingConfig>(bindingSchema),
  skillCatalog: ajv.compile<SkillCatalog>(skillCatalogSchema),
  skillLock: ajv.compile<SkillLock>(skillLockSchema),
};

export type ConfigKind = keyof typeof validators;
interface ConfigDocuments {
  autoworker: MainConfig;
  source: SourceConfig;
  profile: ProfileConfig;
  workflow: WorkflowConfig;
  binding: BindingConfig;
  skillCatalog: SkillCatalog;
  skillLock: SkillLock;
}

export function pointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function schemaDiagnostic(file: string, error: ErrorObject): ConfigDiagnostic {
  let fieldPath = error.instancePath;
  let code = "SCHEMA_INVALID";
  if (error.keyword === "additionalProperties") {
    fieldPath += `/${pointerSegment(error.params.additionalProperty)}`;
    code = "UNKNOWN_FIELD";
  } else if (error.keyword === "required") {
    fieldPath += `/${pointerSegment(error.params.missingProperty)}`;
    code = "REQUIRED_FIELD";
  } else if (fieldPath === "/schemaVersion") {
    code = "UNSUPPORTED_SCHEMA_VERSION";
  }
  return { code, file, fieldPath, message: error.message ?? "Invalid configuration value." };
}

export function parseConfigDocument<K extends ConfigKind>(
  kind: K,
  file: string,
  text: string,
  diagnostics: ConfigDiagnostic[],
): ConfigDocuments[K] | undefined {
  const document = parseDocument(text, { strict: true, uniqueKeys: true, stringKeys: true, merge: false });
  if (document.errors.length || document.warnings.length) {
    for (const issue of [...document.errors, ...document.warnings]) {
      diagnostics.push({
        code: issue.code === "DUPLICATE_KEY" ? "DUPLICATE_YAML_KEY" : "INVALID_YAML",
        file,
        fieldPath: "",
        message: `YAML ${issue.code} at offset ${issue.pos[0]}.`,
      });
    }
    return;
  }
  if (document.directives?.yaml.version !== "1.2") {
    diagnostics.push({ code: "INVALID_YAML", file, fieldPath: "", message: "Configuration requires YAML 1.2." });
    return;
  }

  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    diagnostics.push({ code: "INVALID_YAML", file, fieldPath: "", message: "Configuration does not allow YAML aliases." });
    return;
  }
  const validate = validators[kind];
  if (!validate(value)) {
    for (const error of validate.errors ?? []) {
      if (error.keyword !== "if") diagnostics.push(schemaDiagnostic(file, error));
    }
    return;
  }
  return value as ConfigDocuments[K];
}
