import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { GitLabTokenTrust } from "../config/credential-trust.js";
import { ConfigRepository } from "../config/revisions.js";
import type { ReadSecret } from "../providers/contracts.js";

export function configRepository(directory = process.env.AUTOWORKER_CONFIG_DIR ?? process.cwd()): ConfigRepository {
  return new ConfigRepository(directory, process.env.AUTOWORKER_SKILL_STORE);
}

export async function loadTrust(): Promise<GitLabTokenTrust> {
  const file = process.env.AUTOWORKER_GITLAB_TRUST_FILE;
  if (!file) throw new Error("Set AUTOWORKER_GITLAB_TRUST_FILE to a deployment-controlled PAT origin map.");
  return new GitLabTokenTrust(JSON.parse(await readFile(file, "utf8")));
}

/** Separate directories keep webhook, provider, and model references in distinct namespaces. */
export function secretReader(directory: string | undefined, referencePattern = /^[A-Z_][A-Z0-9_]*$/u): ReadSecret {
  return async reference => {
    if (!directory || !referencePattern.test(reference)) return undefined;
    try {
      return (await readFile(join(directory, reference), "utf8")).replace(/\r?\n$/u, "") || undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
}

export const readGitLabSecret = secretReader(process.env.AUTOWORKER_GITLAB_SECRETS);
export const readWebhookSecret = secretReader(process.env.AUTOWORKER_WEBHOOK_SECRETS);
export const readModelKey = secretReader(process.env.AUTOWORKER_MODEL_SECRETS, /^[a-z][a-z0-9-]*$/u);

export async function postgresSettings() {
  const file = process.env.AUTOWORKER_PG_PASSWORD_FILE;
  const password = file ? (await readFile(file, "utf8")).replace(/\r?\n$/u, "") : undefined;
  if (file && !password) throw new Error("The PostgreSQL password file is empty.");
  return { connectionString: process.env.DATABASE_URL, password, connectionTimeoutMillis: 5_000 };
}

export async function databasePool(): Promise<pg.Pool> {
  return new pg.Pool({ ...await postgresSettings(), max: 10, idleTimeoutMillis: 30_000 });
}
