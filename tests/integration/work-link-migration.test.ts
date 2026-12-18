import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { IsolatedTestDatabase } from "../support/database.js";
import { describeDatabase, openIsolatedTestDatabase } from "../support/database.js";

const migrationFiles = [
  new URL("../../db/migrations/001_runtime.sql", import.meta.url),
  new URL("../../db/migrations/002_approval_fences.sql", import.meta.url),
  new URL("../../db/migrations/003_publication_recovery.sql", import.meta.url),
  new URL("../../db/migrations/004_comment_jobs.sql", import.meta.url),
  new URL("../../db/migrations/005_pending_bot_branches.sql", import.meta.url),
  new URL("../../db/migrations/006_linked_branch_heads.sql", import.meta.url),
];

describeDatabase("PostgreSQL linked branch evidence migration", () => {
  let database: IsolatedTestDatabase;
  const schema = `autoworker_link_test_${randomUUID().replaceAll("-", "")}`;

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("work-link-migration");
    await database.pool.query(`CREATE SCHEMA "${schema}"`);
    for (const [index, file] of migrationFiles.entries()) {
      if (index === migrationFiles.length - 1) break;
      const sql = (await readFile(file, "utf8")).replaceAll("autoworker.", `${schema}.`);
      await database.pool.query(sql);
      if (index === 0) {
        await database.pool.query(`CREATE TABLE "${schema}".schema_migrations (version integer PRIMARY KEY)`);
      }
      await database.pool.query(`INSERT INTO "${schema}".schema_migrations (version) VALUES ($1)`, [index + 1]);
    }

    await database.pool.query(`
      INSERT INTO "${schema}".work_links
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid, review_iid)
      VALUES ('legacy-repository', 'autoworker/legacy', 'gitlab', 'project', 1, 10)
    `);
    const sql = (await readFile(migrationFiles[5], "utf8")).replaceAll("autoworker.", `${schema}.`);
    await database.pool.query(sql);
    await database.pool.query(`INSERT INTO "${schema}".schema_migrations (version) VALUES (6)`);
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await database.close();
    }
  });

  it("registers migration 006 and preserves pre-existing links without inferred evidence", async () => {
    const { rows: versions } = await database.pool.query<{ version: number }>(
      "SELECT version FROM autoworker.schema_migrations ORDER BY version",
    );
    expect(versions.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const { rows } = await database.pool.query<{ target_branch: string | null; confirmed_sha: string | null }>(`
      SELECT target_branch, confirmed_sha FROM "${schema}".work_links WHERE bot_branch = 'autoworker/legacy'
    `);
    expect(rows).toEqual([{ target_branch: null, confirmed_sha: null }]);
  });

  it("rejects partial, empty, and invalid evidence while accepting both Git SHA lengths", async () => {
    const insert = (iid: number, targetBranch: string | null, confirmedSha: string | null) =>
      database.pool.query(`
        INSERT INTO "${schema}".work_links
          (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
           review_iid, target_branch, confirmed_sha)
        VALUES ($1, $2, 'gitlab', 'project', $3, $4, $5, $6)
      `, [`repository-${iid}`, `autoworker/${iid}`, iid, iid + 100, targetBranch, confirmedSha]);

    await expect(insert(2, "main", null)).rejects.toThrow();
    await expect(insert(3, null, "a".repeat(40))).rejects.toThrow();
    await expect(insert(4, "", "a".repeat(40))).rejects.toThrow();
    await expect(insert(5, "main", "g".repeat(40))).rejects.toThrow();
    await expect(insert(6, "\t", "a".repeat(40))).rejects.toThrow();
    await expect(insert(7, "main", "a".repeat(40))).resolves.toBeDefined();
    await expect(insert(8, "release", "b".repeat(64))).resolves.toBeDefined();
  });
});
