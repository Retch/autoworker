import type { MainConfig, SourceConfig } from "../config/schema.js";
import type { PreparedSkills } from "../skills/lock.js";

/** Source comes from the resolved target binding, never from webhook URLs. */
export interface RepositoryRef {
  source: SourceConfig;
}

export interface JobWorktree {
  jobId: string;
  path: string;
  runtimePath: string;
  baseSha: string;
}

export interface AgentRequest {
  worktree: JobWorktree;
  runner: MainConfig["runner"];
  model: string;
  /** Resolved by the trusted worker for the selected provider only. */
  modelApiKey?: string;
  mode: "code" | "answer";
  instructions: string;
  task: string;
  skills: PreparedSkills;
  deadlineSeconds: number;
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface AgentResult {
  stopReason: StopReason;
  output: string;
}
