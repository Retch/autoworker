import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { GitLabTokenTrust } from "../config/credential-trust.js";
import { ConfigRepository } from "../config/revisions.js";
import type { ReadSecret } from "../providers/contracts.js";

export function configRepository(directory = process.env.AUTOWORKER_CONFIG_DIR ?? process.cwd()): ConfigRepository {
  return new ConfigRepository(directory);
}

export async function loadTrust(): Promise<GitLabTokenTrust> {
  const file = process.env.AUTOWORKER_GITLAB_TRUST_FILE;
  if (!file) throw new Error("Set AUTOWORKER_GITLAB_TRUST_FILE to a deployment-controlled PAT origin map.");
  return new GitLabTokenTrust(JSON.parse(await readFile(file, "utf8")));
}

/** Webhook secrets and GitLab PATs live in separate namespaces. */
export function secretReader(directory: string | undefined): ReadSecret {
  return async reference => {
    if (!directory || !/^[A-Z_][A-Z0-9_]*$/u.test(reference)) return undefined;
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

export async function postgresSettings() {
  const file = process.env.AUTOWORKER_PG_PASSWORD_FILE;
  const password = file ? (await readFile(file, "utf8")).replace(/\r?\n$/u, "") : undefined;
  if (file && !password) throw new Error("The PostgreSQL password file is empty.");
  return { connectionString: process.env.DATABASE_URL, password, connectionTimeoutMillis: 5_000 };
}

export async function databasePool(): Promise<pg.Pool> {
  return new pg.Pool({ ...await postgresSettings(), max: 10, idleTimeoutMillis: 30_000 });
}
