import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { JobRecord } from "../../src/db/store.js";
import { WorkLinkConflict, findWorkLink, recordEffect, type PublicationRecord } from "../../src/db/publication.js";
import type { IsolatedTestDatabase } from "../support/database.js";
import { describeDatabase, openIsolatedTestDatabase } from "../support/database.js";

const sourceId = "gitlab";
const projectKey = "gitlab:https://gitlab.example.test:5";
const branch = "autoworker/link-evidence";
const target = "main";
const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);
const revision = "d".repeat(40);

describeDatabase("PostgreSQL linked branch evidence", () => {
  let database: IsolatedTestDatabase;
  const createdJobs: string[] = [];
  const createdApprovals: string[] = [];
  const repositories: string[] = [];
  const approvalByRepository = new Map<string, string>();

  const workItemProjectKey = (repositoryKey: string) => `${projectKey}:${repositoryKey}`;

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("linked-branch-evidence");
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.cleanup(async pool => {
        if (createdJobs.length) {
          await pool.query("DELETE FROM autoworker.jobs WHERE id = ANY($1::uuid[])", [createdJobs]);
        }
        if (createdApprovals.length) {
          await pool.query("DELETE FROM autoworker.approval_generations WHERE id = ANY($1::uuid[])", [createdApprovals]);
        }
        if (repositories.length) {
          await pool.query("DELETE FROM autoworker.work_links WHERE repository_key = ANY($1::text[])", [repositories]);
        }
      });
    } finally {
      await database.close();
    }
  });

  async function addLink(repositoryKey: string, confirmedSha: string | null) {
    repositories.push(repositoryKey);
    await database.pool.query(`
      INSERT INTO autoworker.work_links
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         review_iid, implementation_binding_id, target_branch, confirmed_sha)
      VALUES ($1, $2, $3, $4, 17, 91, 'implementation', $5, $6)
    `, [repositoryKey, branch, sourceId, workItemProjectKey(repositoryKey),
      confirmedSha === null ? null : target, confirmedSha]);
  }

  async function addPush(
    repositoryKey: string, expectedSha: string, candidateSha: string,
    action: "implement" | "follow_up" = "follow_up", ownReviewIid: number | null = 91,
  ): Promise<{ job: JobRecord; publication: PublicationRecord }> {
    const id = randomUUID();
    const attemptId = randomUUID();
    const approvalId = approvalByRepository.get(repositoryKey) ?? randomUUID();
    createdJobs.push(id);
    if (!approvalByRepository.has(repositoryKey)) {
      approvalByRepository.set(repositoryKey, approvalId);
      createdApprovals.push(approvalId);
      await database.pool.query(`
        INSERT INTO autoworker.approval_generations
          (id, binding_id, work_item_source_id, work_item_project_key, work_item_iid,
           repository_key, generation, config_revision, granted_at)
        VALUES ($1, 'implementation', $2, $3, 17, $4, 1, $5, clock_timestamp())
      `, [approvalId, sourceId, workItemProjectKey(repositoryKey), repositoryKey, revision]);
    }
    await database.pool.query(`
      INSERT INTO autoworker.jobs
        (id, approval_id, config_revision, binding_id, work_item_source_id,
         work_item_project_key, work_item_iid, repository_source_id, repository_key,
         review_iid, action, not_before, state, attempt_id)
      VALUES ($1, $2, $3, $4, $5, $6, 17, $5, $7, $8, $9,
              clock_timestamp(), 'publishing', $10)
    `, [
      id, approvalId, revision, action === "implement" ? "implementation" : "feedback",
      sourceId, workItemProjectKey(repositoryKey), repositoryKey, ownReviewIid, action, attemptId,
    ]);
    await database.pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha,
         review_iid, dispatching, outcome)
      VALUES ($1, $2, $3, $4, $5, 91, 'push', 'intent')
    `, [id, branch, target, expectedSha, candidateSha]);
    const job = {
      id, configRevision: revision, deliveryId: null, approvalId,
      bindingId: action === "implement" ? "implementation" : "feedback",
      workItemSourceId: sourceId, workItemProjectKey: workItemProjectKey(repositoryKey), workItemIid: 17,
      repositorySourceId: sourceId, repositoryKey, reviewIid: ownReviewIid,
      commentSubject: null, noteId: null, commentActorId: null, commentBodySha: null,
      action, notBefore: new Date(), state: "publishing",
      reasonCode: null, attemptId, startedAt: new Date(), runnerStartedAt: new Date(),
      cancelRequestedAt: null, cancelReasonCode: null, runnerStoppedAt: new Date(), completedSteps: [],
      checkResult: "passed", createdAt: new Date(), terminalAt: null,
    } satisfies JobRecord;
    const publication = {
      branch, target, expectedSha, candidateSha, pushedSha: null,
      reviewIid: 91, reviewUrl: null, replyMarker: null, replyNoteId: null,
      reviewHeadSha: null, dispatching: "push", outcome: "intent",
    } satisfies PublicationRecord;
    return { job, publication };
  }

  it("advances A to B and then to C for later jobs after earlier jobs are deleted", async () => {
    const repositoryKey = `linked-${randomUUID()}`;
    await addLink(repositoryKey, shaA);
    const first = await addPush(repositoryKey, shaA, shaB);

    await database.transaction(tx => recordEffect(tx, first.job, { kind: "push", sha: shaB }));
    await database.pool.query("DELETE FROM autoworker.jobs WHERE id = $1", [first.job.id]);

    const second = await addPush(repositoryKey, shaB, shaC);
    await database.transaction(tx => recordEffect(tx, second.job, { kind: "push", sha: shaC }));
    const link = await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch }));
    expect(link).toMatchObject({
      targetBranch: target,
      confirmedSha: shaC,
      implementationBindingId: "implementation",
    });
  });

  it("uses the publication review for an implement job with no own review IID", async () => {
    const repositoryKey = `linked-implement-${randomUUID()}`;
    await addLink(repositoryKey, shaA);
    const push = await addPush(repositoryKey, shaA, shaB, "implement", null);

    await database.transaction(tx => recordEffect(tx, push.job, { kind: "push", sha: shaB }));
    const link = await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch }));
    expect(link).toMatchObject({ reviewIid: 91, confirmedSha: shaB });
  });

  it("does not advance a recovered implementation push for a different binding", async () => {
    const repositoryKey = `linked-owner-${randomUUID()}`;
    await addLink(repositoryKey, shaA);
    const push = await addPush(repositoryKey, shaA, shaB, "implement", null);
    await database.pool.query(
      "UPDATE autoworker.work_links SET implementation_binding_id = 'other' WHERE repository_key = $1",
      [repositoryKey],
    );
    await expect(database.transaction(tx => recordEffect(tx, push.job, { kind: "push", sha: shaB })))
      .rejects.toBeInstanceOf(WorkLinkConflict);
    expect(await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch })))
      .toMatchObject({ implementationBindingId: "other", confirmedSha: shaA });
  });

  it("keeps the confirmed B head when a stale A intent is observed", async () => {
    const repositoryKey = `linked-stale-${randomUUID()}`;
    await addLink(repositoryKey, shaB);
    const stale = await addPush(repositoryKey, shaA, shaC);

    await expect(database.transaction(tx => recordEffect(tx, stale.job, { kind: "push", sha: shaC })))
      .rejects.toBeInstanceOf(WorkLinkConflict);
    const link = await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch }));
    const { rows: [publication] } = await database.pool.query(
      "SELECT dispatching, pushed_sha FROM autoworker.publications WHERE job_id = $1", [stale.job.id],
    );
    expect(link?.confirmedSha).toBe(shaB);
    expect(publication).toEqual({ dispatching: "push", pushed_sha: null });
  });

  it("does not infer evidence for a legacy link with a null pair", async () => {
    const repositoryKey = `linked-legacy-${randomUUID()}`;
    await addLink(repositoryKey, null);
    const push = await addPush(repositoryKey, shaA, shaB);

    await expect(database.transaction(tx => recordEffect(tx, push.job, { kind: "push", sha: shaB })))
      .rejects.toBeInstanceOf(WorkLinkConflict);
    const link = await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch }));
    expect(link).toMatchObject({ targetBranch: null, confirmedSha: null });
  });

  it("keeps the stored head unchanged when a linked job only records a reply", async () => {
    const repositoryKey = `linked-reply-${randomUUID()}`;
    await addLink(repositoryKey, shaA);
    const reply = await addPush(repositoryKey, shaA, shaB);
    await database.pool.query(`
      UPDATE autoworker.publications
      SET candidate_sha = NULL, reply_marker = $2, dispatching = 'reply'
      WHERE job_id = $1
    `, [reply.job.id, `reply:${reply.job.id}`]);

    await database.transaction(tx => recordEffect(tx, reply.job, { kind: "reply", noteId: 123 }));
    const link = await database.transaction(tx => findWorkLink(tx, repositoryKey, { branch }));
    expect(link?.confirmedSha).toBe(shaA);
  });
});
