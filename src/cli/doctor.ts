import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigValidationError, resolveConfig, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import { RuntimeStore } from "../db/store.js";
import { GitLabAdapter } from "../providers/gitlab/adapter.js";
import { GitLabHttpError } from "../providers/gitlab/client.js";
import type { ReadSecret } from "../providers/contracts.js";
import { probeAgent } from "../runner/acp-stdio.js";
import { RunnerError } from "../runner/process.js";
import { assertTrustedDirectory } from "../runner/worktree.js";
import { databasePool, loadTrust, readGitLabSecret, readModelKey, readWebhookSecret } from "../runtime/settings.js";
import { readSnapshot } from "./config.js";

interface Check {
  code: string;
  status: "passed" | "failed" | "not_verified";
  subject?: string;
  detail?: string;
}

async function probeLaunch(config: ResolvedConfig, model: string, key: string): Promise<void> {
  const root = process.env.AUTOWORKER_RUNTIME_DIR ?? "/var/lib/autoworker";
  await assertTrustedDirectory(root);
  const runtimePath = await mkdtemp(join(root, "doctor-"));
  let remove = true;
  try {
    await chmod(runtimePath, 0o755);
    const path = join(runtimePath, "checkout");
    await mkdir(path);
    await chmod(path, 0o1777);
    for (const name of [".agents", ".claude", ".opencode", ".git"]) await mkdir(join(path, name), { mode: 0o755 });
    for (const name of ["opencode.json", "opencode.jsonc"]) await writeFile(join(path, name), "{}", { mode: 0o444 });
    await probeAgent({
      worktree: { jobId: "doctor", path, runtimePath, baseSha: "" }, runner: config.main.runner,
      model, modelApiKey: key, mode: "answer", instructions: "", task: "",
      skills: { required: [], optional: [] }, deadlineSeconds: 30,
    }, new AbortController().signal);
  } catch (error) {
    remove = !(error instanceof RunnerError && error.code === "ACP_CLEANUP_UNCONFIRMED");
    throw error;
  } finally {
    if (remove) await rm(runtimePath, { recursive: true, force: true });
  }
}

export async function doctor(repo: ConfigRepository, revision?: string) {
  const checks: Check[] = [];
  let active: string | null = null;
  try {
    const pool = await databasePool();
    try {
      await pool.query("SELECT 1");
      checks.push({ code: "POSTGRES_CONNECTION", status: "passed" });
      active = await new RuntimeStore(pool).getActiveRevision();
      checks.push({ code: "RUNTIME_POINTER", status: "passed" });
    } finally {
      await pool.end();
    }
  } catch {
    checks.push({ code: checks.length ? "RUNTIME_POINTER" : "POSTGRES_CONNECTION", status: "failed" });
  }
  const selected = revision ?? active;
  if (!selected) {
    checks.push({ code: "NO_ACTIVE_REVISION", status: "failed", detail: "Pass --revision to check a committed candidate." });
    return { checks, revision: null };
  }
  let config;
  try {
    config = resolveConfig(await readSnapshot(repo, selected));
    checks.push({ code: "CONFIG_READABLE", status: "passed" });
  } catch (error) {
    checks.push({ code: "CONFIG_READABLE", status: "failed" });
    return { checks, revision: selected, diagnostics: error instanceof ConfigValidationError ? error.diagnostics : [] };
  }
  let adapter: GitLabAdapter | undefined;
  try {
    const trust = await loadTrust();
    trust.assertConfig(config);
    adapter = new GitLabAdapter({ trust, readSecret: readGitLabSecret });
    checks.push({ code: "GITLAB_ORIGIN_POLICY", status: "passed" });
  } catch {
    checks.push({ code: "GITLAB_ORIGIN_POLICY", status: "failed" });
  }
  const secret = async (code: string, reference: string, read: ReadSecret) => {
    const value = await Promise.resolve().then(() => read(reference)).catch(() => undefined);
    checks.push({ code, subject: reference, status: value ? "passed" : "failed" });
    return value;
  };
  for (const ref of new Set([...config.sources.values()].map(source => source.webhookSecretRef))) {
    await secret("WEBHOOK_SECRET", ref, readWebhookSecret);
  }
  for (const ref of new Set([...config.sources.values()].map(source => source.botTokenRef))) {
    await secret("GITLAB_SECRET", ref, readGitLabSecret);
  }
  const roles = new Map<string, { workItems: boolean; repository: boolean; publish: boolean }>();
  const models = new Set<string>();
  for (const binding of config.bindings.values()) {
    if (!binding.enabled) continue;
    const select = (id: string) => {
      if (!roles.has(id)) roles.set(id, { workItems: false, repository: false, publish: false });
      return roles.get(id)!;
    };
    select(binding.workItems.id).workItems = true;
    const target = select(binding.repository.id);
    target.repository = true;
    target.publish ||= binding.workflow.action.type !== "reply";
    models.add(binding.profile.model);
  }
  for (const [id, usage] of roles) {
    for (const role of ["workItems", "repository"] as const) {
      if (!usage[role]) continue;
      const subject = `${id}:${role}`;
      if (!adapter) {
        checks.push({ code: "GITLAB_READ_ACCESS", subject, status: "not_verified", detail: "Origin policy failed." });
        continue;
      }
      try {
        const access = await adapter.inspectAccess(config.sources.get(id)!, role, usage.publish);
        checks.push({ code: "GITLAB_READ_ACCESS", subject, status: "passed" });
        for (const operation of access.unverifiedWrites) {
          checks.push({ code: "GITLAB_WRITE_ACCESS", subject, status: "not_verified", detail: operation });
        }
      } catch (error) {
        checks.push({ code: "GITLAB_READ_ACCESS", subject, status: "failed",
          detail: error instanceof GitLabHttpError ? `HTTP ${error.status}` : undefined });
        checks.push({ code: "GITLAB_WRITE_ACCESS", subject, status: "not_verified", detail: "No writes are attempted." });
      }
    }
  }
  const keys = new Map<string, string | undefined>();
  for (const model of models) {
    const provider = model.split("/")[0];
    if (!keys.has(provider)) keys.set(provider, await secret("MODEL_SECRET", provider, readModelKey));
    const key = keys.get(provider);
    if (!key) {
      checks.push({ code: "ACP_LAUNCH", subject: model, status: "not_verified", detail: "Model secret unavailable." });
      continue;
    }
    try {
      await probeLaunch(config, model, key);
      checks.push({ code: "ACP_LAUNCH", subject: model, status: "passed" });
    } catch (error) {
      checks.push({ code: "ACP_LAUNCH", subject: model, status: "failed",
        detail: error instanceof RunnerError ? error.code : "Check worker image, runtime directory and namespace settings." });
    }
  }
  if (!models.size) checks.push({ code: "ACP_LAUNCH", status: "not_verified", detail: "No enabled binding selects a model." });
  return { checks, revision: config.revision };
}
