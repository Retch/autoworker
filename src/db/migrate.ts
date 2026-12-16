import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { inTransaction } from "./store.js";

const migrations = [
  { version: 1, file: new URL("../../db/migrations/001_runtime.sql", import.meta.url) },
  { version: 2, file: new URL("../../db/migrations/002_approval_fences.sql", import.meta.url) },
  { version: 3, file: new URL("../../db/migrations/003_publication_recovery.sql", import.meta.url) },
  { version: 4, file: new URL("../../db/migrations/004_comment_jobs.sql", import.meta.url) },
  { version: 5, file: new URL("../../db/migrations/005_pending_bot_branches.sql", import.meta.url) },
  { version: 6, file: new URL("../../db/migrations/006_linked_branch_heads.sql", import.meta.url) },
  { version: 7, file: new URL("../../db/migrations/007_retire_reply_template.sql", import.meta.url) },
  { version: 8, file: new URL("../../db/migrations/008_cancel_reason.sql", import.meta.url) },
];

export async function assertRuntimeMigrations(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ version: number }>("SELECT version FROM autoworker.schema_migrations ORDER BY version");
  if (rows.length !== migrations.length || migrations.some(({ version }, index) => rows[index].version !== version)) {
    throw new Error("The runtime database does not have the expected migrations.");
  }
}

/** Call from the deployment's migration owner before serving requests or registering consumers. */
export async function migrateRuntime(pool: Pool): Promise<void> {
  await inTransaction(pool, async tx => {
    await tx.executeSql("SELECT pg_advisory_xact_lock(52499713, 1)");
    await tx.executeSql("CREATE SCHEMA IF NOT EXISTS autoworker");
    await tx.executeSql(`
      CREATE TABLE IF NOT EXISTS autoworker.schema_migrations (
        version integer PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    const installed = await tx.executeSql<{ version: number }>("SELECT version FROM autoworker.schema_migrations");
    if (installed.rows.some(row => !migrations.some(migration => migration.version === row.version))) {
      throw new Error("The runtime database has a migration newer than this Autoworker version.");
    }
    for (const { version, file } of migrations) {
      if (installed.rows.some(row => row.version === version)) continue;
      await tx.executeSql(await readFile(file, "utf8"));
      await tx.executeSql("INSERT INTO autoworker.schema_migrations (version) VALUES ($1)", [version]);
    }
  });
}
