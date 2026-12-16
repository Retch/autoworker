import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { IsolatedTestDatabase } from "../support/database.js";
import { describeDatabase, openIsolatedTestDatabase } from "../support/database.js";
import type { RuntimeTransaction } from "../../src/db/store.js";
import { finishRejectedEffect } from "../../src/db/publication.js";
import { cancelJob, getJob } from "../../src/cli/jobs.js";

describeDatabase("PostgreSQL publication rejection recovery", () => {
  let database: IsolatedTestDatabase;
  const createdJobs: string[] = [];

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("publication-recovery");
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.cleanup(async pool => {
        if (createdJobs.length) {
          await pool.query("DELETE FROM autoworker.jobs WHERE id = ANY($1::uuid[])", [createdJobs]);
        }
      });
    } finally {
      await database.close();
    }
  });

  async function insertJob(repositoryKey: string, publication: {
    dispatching: "push" | "draft" | "reply" | null;
    outcome?: "intent" | "ambiguous";
    pushedSha?: string | null;
  }) {
    const id = randomUUID();
    const attemptId = randomUUID();
    createdJobs.push(id);
    await database.pool.query(`
      INSERT INTO autoworker.jobs
        (id, config_revision, binding_id, work_item_source_id, work_item_project_key,
         work_item_iid, repository_source_id, repository_key, review_iid, comment_subject,
         note_id, action, not_before, state, attempt_id)
      VALUES ($1, $2, 'feedback', 'gitlab', 'project', 1, 'gitlab', $3, 10, 'review',
              11, 'reply', clock_timestamp(), 'publishing', $4)
    `, [id, "a".repeat(40), repositoryKey, attemptId]);
    await database.pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, pushed_sha, reply_marker, dispatching, outcome)
      VALUES ($1, 'autoworker/test', 'main', $2, $3, $6, $4, $5)
    `, [id, "b".repeat(40), publication.pushedSha ?? null,
      publication.dispatching, publication.outcome ?? "intent", `reply:${id}`]);
    return { id, attemptId };
  }

  it("keeps reply markers independent for concurrently retained jobs", async () => {
    const first = await insertJob(`reply-marker-${randomUUID()}`, { dispatching: "reply" });
    const second = await insertJob(`reply-marker-${randomUUID()}`, { dispatching: "reply" });

    const { rows } = await database.pool.query<{ reply_marker: string }>(`
      SELECT reply_marker FROM autoworker.publications
      WHERE job_id = ANY($1::uuid[])
    `, [[first.id, second.id]]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.reply_marker))).toEqual(new Set([
      `reply:${first.id}`,
      `reply:${second.id}`,
    ]));
  });

  function attemptFor(jobId: string, attemptId: string) {
    const transaction = <T>(action: (tx: RuntimeTransaction) => Promise<T>) => database.transaction(action);
    return {
      jobId,
      attemptId,
      signal: new AbortController().signal,
      transaction,
      settlementTransaction: transaction,
      assertQueueClaim: async () => undefined,
    };
  }

  it("retains the cancellation reason when a rejected draft needs attention after a push", async () => {
    const { id, attemptId } = await insertJob(`cancel-${randomUUID()}`, {
      dispatching: "draft", pushedSha: "c".repeat(40),
    });
    const { job } = await cancelJob(database.store, id);
    await finishRejectedEffect(database.store, attemptFor(id, attemptId), "draft", "PROVIDER_VALIDATION_REJECTED");

    expect((await getJob(database.store, id)).job).toMatchObject({
      state: "needs_attention",
      reasonCode: "PROVIDER_VALIDATION_REJECTED",
      cancelReasonCode: "MANUAL_CANCEL",
      cancelRequestedAt: job.cancelRequestedAt,
    });
  });

  it("releases the repository claim after rejection but retains the fence for ambiguity", async () => {
    const rejectedRepository = `rejected-${randomUUID()}`;
    const rejected = await insertJob(rejectedRepository, { dispatching: "draft" });
    const unrelatedAfterReject = randomUUID();
    createdJobs.push(unrelatedAfterReject);
    await database.pool.query(`
      INSERT INTO autoworker.jobs
        (id, config_revision, binding_id, work_item_source_id, work_item_project_key,
         work_item_iid, repository_source_id, repository_key, action, not_before, state)
      VALUES ($1, $2, 'feedback', 'gitlab', 'other-project', 2, 'gitlab', $3,
              'reply', clock_timestamp(), 'waiting')
    `, [unrelatedAfterReject, "a".repeat(40), rejectedRepository]);

    await expect(database.pool.connect().then(async client => {
      try {
        await client.query("BEGIN");
        const tx = {
          executeSql: async <Row>(text: string, values?: unknown[]) => {
            const result = await client.query(text, values);
            return { rows: result.rows as Row[] };
          },
        } as RuntimeTransaction;
        const claim = await database.store.claimRun(tx, unrelatedAfterReject);
        await client.query("ROLLBACK");
        return claim;
      } finally {
        client.release();
      }
    })).resolves.toBeNull();

    await finishRejectedEffect(database.store, attemptFor(rejected.id, rejected.attemptId), "draft",
      "PROVIDER_VALIDATION_REJECTED");
    const { rows: [rejectedJob] } = await database.pool.query(
      "SELECT state, reason_code FROM autoworker.jobs WHERE id = $1", [rejected.id],
    );
    const { rows: [rejectedPublication] } = await database.pool.query(
      "SELECT dispatching, outcome FROM autoworker.publications WHERE job_id = $1", [rejected.id],
    );
    expect(rejectedJob).toEqual({ state: "failed", reason_code: "PROVIDER_VALIDATION_REJECTED" });
    expect(rejectedPublication).toEqual({ dispatching: null, outcome: "abandoned" });
    const claimAfterRejection = await database.transaction(tx => database.store.claimRun(tx, unrelatedAfterReject));
    expect(claimAfterRejection).not.toBeNull();

    const ambiguousRepository = `ambiguous-${randomUUID()}`;
    await insertJob(ambiguousRepository, { dispatching: "reply", outcome: "ambiguous" });
    const unrelatedDuringAmbiguity = randomUUID();
    createdJobs.push(unrelatedDuringAmbiguity);
    await database.pool.query(`
      INSERT INTO autoworker.jobs
        (id, config_revision, binding_id, work_item_source_id, work_item_project_key,
         work_item_iid, repository_source_id, repository_key, action, not_before, state)
      VALUES ($1, $2, 'feedback', 'gitlab', 'other-project', 3, 'gitlab', $3,
              'reply', clock_timestamp(), 'waiting')
    `, [unrelatedDuringAmbiguity, "a".repeat(40), ambiguousRepository]);
    const claimDuringAmbiguity = await database.transaction(tx => database.store.claimRun(tx, unrelatedDuringAmbiguity));
    expect(claimDuringAmbiguity).toBeNull();
  });

  it("rolls back marker clearing when terminal job settlement fails", async () => {
    const repository = `rollback-${randomUUID()}`;
    const fixture = await insertJob(repository, { dispatching: "reply" });
    await database.pool.query("DROP TRIGGER IF EXISTS test_fail_publication_settlement ON autoworker.jobs");
    await database.pool.query(`
      CREATE OR REPLACE FUNCTION autoworker.test_fail_publication_settlement()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${fixture.id}'::uuid AND NEW.terminal_at IS NOT NULL THEN
          RAISE EXCEPTION 'injected terminal settlement failure';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await database.pool.query(`
      CREATE TRIGGER test_fail_publication_settlement
      BEFORE UPDATE ON autoworker.jobs
      FOR EACH ROW EXECUTE FUNCTION autoworker.test_fail_publication_settlement()
    `);

    try {
      await expect(finishRejectedEffect(database.store, attemptFor(fixture.id, fixture.attemptId), "reply",
        "PROVIDER_AUTHENTICATION_REJECTED")).rejects.toThrow("injected terminal settlement failure");
      const { rows: [publication] } = await database.pool.query(
        "SELECT dispatching, outcome FROM autoworker.publications WHERE job_id = $1", [fixture.id],
      );
      const { rows: [job] } = await database.pool.query(
        "SELECT state, reason_code FROM autoworker.jobs WHERE id = $1", [fixture.id],
      );
      expect(publication).toEqual({ dispatching: "reply", outcome: "intent" });
      expect(job).toMatchObject({ state: "publishing", reason_code: null });
    } finally {
      await database.pool.query("DROP TRIGGER IF EXISTS test_fail_publication_settlement ON autoworker.jobs");
      await database.pool.query("DROP FUNCTION IF EXISTS autoworker.test_fail_publication_settlement()");
    }
  });
});
