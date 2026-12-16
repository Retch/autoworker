import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { describeDatabase, openIsolatedTestDatabase, type IsolatedTestDatabase } from "../support/database.js";
import {
  botBranch, findPendingBotBranch, findWorkLink, hasUnresolvedBranchPublication, insertPublication,
  PendingBotBranchConflict, recordEffect, recordPendingBotBranch,
} from "../../src/db/publication.js";
import type { JobRecord, RuntimeStore, RuntimeTransaction } from "../../src/db/store.js";
import { Publisher } from "../../src/worker/publish.js";
import { pushCandidate, remoteHead } from "../../src/worker/git.js";
import { resolveConfig } from "../../src/config/resolve.js";

vi.mock("../../src/worker/git.js", () => ({
  remoteHead: vi.fn(),
  commitChanges: vi.fn(),
  pushCandidate: vi.fn(),
}));
vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});

const revision = "a".repeat(40);
const shaA = "b".repeat(40);
const shaB = "c".repeat(40);
const testIidBase = 1_000_000 + Number.parseInt(randomUUID().replaceAll("-", "").slice(0, 7), 16);
let generatedIid = 0;

describeDatabase("PostgreSQL pending bot-branch recovery", () => {
  let database: IsolatedTestDatabase;
  let pool: Pool;
  let store: RuntimeStore;
  const createdJobs: string[] = [];
  const createdApprovals: string[] = [];
  const createdLinkBranches: string[] = [];

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("pending-branch-recovery");
    pool = database.pool;
    store = database.store;
  });

  // An armed publication fences the entire repository, including unrelated test jobs.
  afterEach(async () => {
    if (!database) return;
    await database.cleanup(async isolatedPool => {
      if (createdJobs.length) {
        await isolatedPool.query(`
          DELETE FROM autoworker.pending_bot_branches
          WHERE confirmed_job_id = ANY($1::uuid[])
        `, [createdJobs]);
        await isolatedPool.query(`
          DELETE FROM autoworker.work_links
          WHERE repository_key = 'gitlab:https://gitlab.example.com:5'
            AND bot_branch = ANY($1::text[])
        `, [createdLinkBranches]);
        await isolatedPool.query("DELETE FROM autoworker.jobs WHERE id = ANY($1::uuid[])", [createdJobs]);
        await isolatedPool.query("DELETE FROM autoworker.approval_generations WHERE id = ANY($1::uuid[])", [createdApprovals]);
      }
    });
    createdJobs.length = createdApprovals.length = createdLinkBranches.length = 0;
  });

  afterAll(async () => database?.close());

  async function createJob(options: {
    action?: "implement" | "follow_up";
    itemIid?: number;
    bindingId?: string;
    state?: JobRecord["state"];
    terminal?: boolean;
    attempt?: boolean;
  } = {}) {
    const id = randomUUID();
    const attemptId = randomUUID();
    const approvalId = randomUUID();
    createdApprovals.push(approvalId);
    const itemIid = testIidBase + (options.itemIid ?? generatedIid++);
    const bindingId = options.bindingId ?? "implement";
    await pool.query(`
      UPDATE autoworker.approval_generations
      SET revoked_at = clock_timestamp(), revocation_reason = 'TEST_REPLACED'
      WHERE binding_id = $1 AND work_item_source_id = 'gitlab'
        AND work_item_project_key = 'gitlab:https://gitlab.example.com:5'
        AND work_item_iid = $2 AND revoked_at IS NULL
    `, [bindingId, itemIid]);
    const { rows: [next] } = await pool.query(`
      SELECT COALESCE(MAX(generation), 0) + 1 AS generation
      FROM autoworker.approval_generations
      WHERE binding_id = $1 AND work_item_source_id = 'gitlab'
        AND work_item_project_key = 'gitlab:https://gitlab.example.com:5'
        AND work_item_iid = $2
    `, [bindingId, itemIid]);
    await pool.query(`
      INSERT INTO autoworker.approval_generations
        (id, binding_id, work_item_source_id, work_item_project_key, work_item_iid,
         repository_key, generation, config_revision, granted_at)
      VALUES ($1, $2, 'gitlab', 'gitlab:https://gitlab.example.com:5', $3,
        'gitlab:https://gitlab.example.com:5', $4, $5, clock_timestamp())
    `, [approvalId, bindingId, itemIid, next.generation, revision]);
    createdJobs.push(id);
    await pool.query(`
      INSERT INTO autoworker.jobs
        (id, config_revision, binding_id, approval_id, work_item_source_id, work_item_project_key,
         work_item_iid, repository_source_id, repository_key, action, not_before, state,
         terminal_at, attempt_id)
      VALUES ($1, $2, $3, $4, 'gitlab', 'gitlab:https://gitlab.example.com:5', $5,
              'gitlab', 'gitlab:https://gitlab.example.com:5', $6, clock_timestamp(), $7,
              CASE WHEN $8 THEN clock_timestamp() END, CASE WHEN $9 THEN $10::uuid END)
    `, [
      id, revision, bindingId, approvalId, itemIid,
      options.action ?? "implement", options.state ?? "running", options.terminal ?? false,
      options.attempt ?? false, attemptId,
    ]);
    return { id, attemptId, job: await store.getJob(id) };
  }

  function attemptFor(job: JobRecord) {
    const transaction = <T>(action: (tx: RuntimeTransaction) => Promise<T>) => store.transaction(action);
    return {
      jobId: job.id,
      attemptId: job.attemptId!,
      signal: new AbortController().signal,
      transaction,
      settlementTransaction: transaction,
      assertQueueClaim: vi.fn(async () => undefined),
    };
  }

  function implementationBinding(repositoryKey: string) {
    const source = {
      id: "gitlab",
      provider: "gitlab",
      baseUrl: "https://gitlab.example.com",
      projectId: 5,
      policy: { botUserId: 900, authorizedActorIds: [17] },
    };
    return {
      enabled: true,
      repositoryKey,
      repository: source,
      workItems: source,
    };
  }

  function botReview(branch: string, iid: number) {
    return {
      ref: { sourceId: "gitlab", projectId: 5, kind: "review", iid },
      state: "opened",
      author: { sourceId: "gitlab", userId: 900 },
      sourceProjectId: 5,
      sourceBranch: branch,
      targetBranch: "main",
      headSha: shaA,
      draft: true,
      url: `https://gitlab.example.com/project/-/merge_requests/${iid}`,
    };
  }

  it("serializes concurrent review jobs for the same target repository", async () => {
    const first = await createJob({ action: "follow_up", state: "running", attempt: true, itemIid: 123 });
    const second = await createJob({ action: "follow_up", state: "running", attempt: true, itemIid: 124 });
    let markFirstEntered!: () => void;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
    const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
    const firstLease = store.withRunLease(first.id, async () => {
      markFirstEntered();
      await holdFirst;
      return "first";
    }, first.job!.repositoryKey);
    await firstEntered;
    const secondCallback = vi.fn(async () => "second");

    const secondLease = await store.withRunLease(
      second.id, secondCallback, second.job!.repositoryKey,
    );
    expect(secondLease).toEqual({ acquired: false });
    expect(secondCallback).not.toHaveBeenCalled();

    releaseFirst();
    await expect(firstLease).resolves.toEqual({ acquired: true, value: "first" });
  });

  async function insertPushIntent(id: string, branch: string, dispatching: "push" | "draft" | null = "push") {
    await pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, dispatching)
      VALUES ($1, $2, 'main', NULL, $3, $4)
    `, [id, branch, shaA, dispatching]);
  }

  async function interruptedDraft(iid: number) {
    const interrupted = await createJob({ state: "publishing", attempt: true, itemIid: iid });
    const job = interrupted.job!;
    const branch = botBranch(job);
    createdLinkBranches.push(branch);
    const review = botReview(branch, iid);
    await pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, pushed_sha,
         dispatching, outcome)
      VALUES ($1, $2, 'main', $3, $3, 'draft', 'ambiguous')
    `, [job.id, branch, shaA]);
    const provider = {
      findOpenReviewByBranch: vi.fn(async () => review),
      createDraftReview: vi.fn(),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", implementationBinding(job.repositoryKey)]]),
    } as never);
    const publisher = new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {} as never,
      providers: { get: () => provider } as never,
      worktrees: {} as never,
    });
    return { job, branch, review, provider, publisher };
  }

  it("reconciles an MR created before its response was lost without creating a duplicate", async () => {
    const { job, branch, review, provider, publisher } = await interruptedDraft(125);
    await store.transaction(tx => recordPendingBotBranch(tx, job, branch, "main", shaA, null));
    await expect(publisher.resumePublication(job.id, attemptFor(job))).resolves.toBe("succeeded");
    await expect(publisher.resumePublication(job.id, attemptFor(job))).resolves.toBe("succeeded");
    expect(await store.transaction(tx => findWorkLink(tx, job.repositoryKey, { branch })))
      .toMatchObject({ reviewIid: review.ref.iid, targetBranch: "main", confirmedSha: shaA });
    expect(await store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch))).toBeNull();

    const { rows: [publication] } = await pool.query(`
      SELECT pushed_sha, review_iid, review_url, review_head_sha, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [job.id]);
    expect(publication).toEqual({
      pushed_sha: shaA,
      review_iid: String(review.ref.iid),
      review_url: review.url,
      review_head_sha: shaA,
      dispatching: null,
      outcome: "confirmed",
    });
    expect(provider.findOpenReviewByBranch).toHaveBeenCalledTimes(1);
    expect(provider.createDraftReview).not.toHaveBeenCalled();
  });

  it.each([
    ["active", 126, "missing"],
    ["settled", 127, "changed head"],
    ["active", 128, "different binding"],
    ["settled", 129, "different target"],
    ["settled", 130, "missing owner and changed MR head"],
  ] as const)("keeps %s draft recovery fenced for %i on ownership conflict: %s", async (mode, iid, conflict) => {
    const { job, branch, review, publisher, provider } = await interruptedDraft(iid);
    if (conflict === "missing owner and changed MR head") {
      review.headSha = shaB;
    } else if (conflict !== "missing") {
      const owner = conflict === "different binding" ? { ...job, bindingId: "other" } : job;
      await store.transaction(tx => recordPendingBotBranch(tx, owner, branch,
        conflict === "different target" ? "release" : "main", conflict === "changed head" ? shaB : shaA, null));
    }
    const readOwner = () => store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch));
    const before = await readOwner();
    if (mode === "active") {
      await expect(publisher.resumePublication(job.id, attemptFor(job))).resolves.toBe("needs_attention");
    } else {
      await store.transaction(tx => publisher.reconcileSettled(tx, job));
    }
    expect(await store.getJob(job.id)).toMatchObject({
      state: "needs_attention", reasonCode: "PENDING_BRANCH_OWNERSHIP_CONFLICT",
    });
    const { rows: [publication] } = await pool.query(`
      SELECT dispatching, outcome, review_iid, review_head_sha, pushed_sha
      FROM autoworker.publications WHERE job_id = $1
    `, [job.id]);
    expect(publication).toEqual({
      dispatching: "draft", outcome: "conflict", review_iid: null, review_head_sha: null, pushed_sha: shaA,
    });
    expect(await store.transaction(tx => findWorkLink(tx, job.repositoryKey, { branch }))).toBeNull();
    expect(await readOwner()).toEqual(before);
    expect(provider.createDraftReview).not.toHaveBeenCalled();
    const unrelated = await createJob({ state: "waiting" });
    await expect(store.transaction(tx => store.claimRun(tx, unrelated.id))).resolves.toBeNull();
  });

  it("registers all runtime migrations and retains branch ownership independently of jobs", async () => {
    const { rows } = await pool.query("SELECT version FROM autoworker.schema_migrations ORDER BY version");
    expect(rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const { rows: table } = await pool.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'autoworker' AND table_name = 'pending_bot_branches'
    `);
    expect(table).toHaveLength(1);

    const original = await createJob({ state: "succeeded", terminal: true, itemIid: 100 });
    const branch = botBranch(original.job!);
    await pool.query(`
      INSERT INTO autoworker.pending_bot_branches
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         implementation_binding_id, confirmed_approval_id, target_branch, confirmed_sha, confirmed_job_id)
      VALUES ('gitlab:https://gitlab.example.com:5', $1, 'gitlab',
        'gitlab:https://gitlab.example.com:5', $5, 'implement', $2, 'main', $3, $4)
    `, [branch, original.job!.approvalId, shaA, original.id, original.job!.workItemIid]);

    await pool.query("DELETE FROM autoworker.jobs WHERE id = $1", [original.id]);

    const pending = await store.transaction(tx =>
      findPendingBotBranch(tx, "gitlab:https://gitlab.example.com:5", branch));
    expect(pending).toMatchObject({ confirmedSha: shaA, confirmedJobId: original.id });
    expect(await store.getJob(original.id)).toBeNull();
  });

  it("backfills only uniquely provable pushes and excludes linked or unresolved history", async () => {
    const schema = `pending_backfill_${randomUUID().replaceAll("-", "")}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`
        CREATE TABLE ${schema}.jobs (
          id uuid PRIMARY KEY, repository_key text NOT NULL, action text NOT NULL,
          work_item_source_id text NOT NULL, work_item_project_key text NOT NULL,
          work_item_iid bigint NOT NULL, binding_id text NOT NULL, approval_id uuid NOT NULL
        );
        CREATE TABLE ${schema}.publications (
          job_id uuid NOT NULL, bot_branch text, target_branch text, pushed_sha text,
          review_iid bigint, dispatching text, outcome text NOT NULL, updated_at timestamptz NOT NULL
        );
        CREATE TABLE ${schema}.work_links (repository_key text NOT NULL, bot_branch text NOT NULL)
      `);
      const repository = `backfill-${randomUUID()}`;
      const insert = async (options: {
        branch: string;
        target?: string | null;
        outcome?: "intent" | "confirmed" | "ambiguous" | "abandoned";
        dispatching?: "push" | "draft" | null;
        reviewIid?: number | null;
        pushedSha?: string | null;
      }) => {
        const id = randomUUID();
        await client.query(`
          INSERT INTO ${schema}.jobs
            (id, repository_key, action, work_item_source_id, work_item_project_key,
             work_item_iid, binding_id, approval_id)
          VALUES ($1, $2, 'implement', 'gitlab', 'project', 42, 'implement', $3)
        `, [id, repository, randomUUID()]);
        await client.query(`
          INSERT INTO ${schema}.publications
            (job_id, bot_branch, target_branch, pushed_sha, review_iid, dispatching, outcome, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
        `, [
          id, options.branch, options.target === undefined ? "main" : options.target,
          options.pushedSha === undefined ? shaA : options.pushedSha,
          options.reviewIid ?? null, options.dispatching ?? null, options.outcome ?? "abandoned",
        ]);
      };

      await insert({ branch: "autoworker/eligible" });
      await insert({ branch: "autoworker/intent", outcome: "intent" });
      await insert({ branch: "autoworker/no-target", target: null });
      await insert({ branch: "autoworker/linked", reviewIid: 7 });
      await client.query(
        `INSERT INTO ${schema}.work_links (repository_key, bot_branch) VALUES ($1, $2)`,
        [repository, "autoworker/linked-by-work-link"],
      );
      await insert({ branch: "autoworker/linked-by-work-link" });
      await insert({ branch: "autoworker/duplicate" });
      await insert({ branch: "autoworker/duplicate" });
      await insert({ branch: "autoworker/armed", dispatching: "push" });
      await insert({ branch: "autoworker/ambiguous", outcome: "ambiguous" });
      await insert({ branch: "autoworker/no-sha", pushedSha: null });

      const migration = await readFile(
        new URL("../../db/migrations/005_pending_bot_branches.sql", import.meta.url), "utf8",
      );
      await client.query(migration.replaceAll("autoworker.", `${schema}.`));
      const { rows } = await client.query(
        `SELECT bot_branch FROM ${schema}.pending_bot_branches ORDER BY bot_branch`,
      );
      expect(rows.map(row => row.bot_branch)).toEqual(["autoworker/eligible", "autoworker/intent"]);
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  it("records push ownership, retries same effects idempotently, and advances only from the expected SHA", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 101 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch);
    const job = await store.getJob(original.id);
    if (!job) throw new Error("Missing test job.");

    await store.transaction(tx => recordEffect(tx, job, { kind: "push", sha: shaA }));
    await store.transaction(tx => recordPendingBotBranch(tx, job, branch, "main", shaA, null));
    await store.transaction(tx => recordPendingBotBranch(tx, job, branch, "main", shaA, null));
    const next = await createJob({ state: "publishing", attempt: true, itemIid: 101 });
    const ownerBeforeAdvance = await store.transaction(tx =>
      findPendingBotBranch(tx, job.repositoryKey, branch));
    expect(ownerBeforeAdvance).toMatchObject({
      repositoryKey: job.repositoryKey,
      branch,
      workItemSourceId: job.workItemSourceId,
      workItemProjectKey: job.workItemProjectKey,
      workItemIid: job.workItemIid,
      implementationBindingId: job.bindingId,
      confirmedApprovalId: job.approvalId,
      targetBranch: "main",
      confirmedSha: shaA,
      confirmedJobId: job.id,
    });

    await expect(store.transaction(tx =>
      recordPendingBotBranch(tx, next.job!, branch, "main", shaB, "d".repeat(40))))
      .rejects.toBeInstanceOf(PendingBotBranchConflict);
    expect(await store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch)))
      .toEqual(ownerBeforeAdvance);

    await store.transaction(tx => recordPendingBotBranch(tx, next.job!, branch, "main", shaB, shaA));
    const ownerAfterAdvance = await store.transaction(tx =>
      findPendingBotBranch(tx, job.repositoryKey, branch));
    expect(ownerAfterAdvance).toMatchObject({
      repositoryKey: job.repositoryKey,
      branch,
      workItemSourceId: job.workItemSourceId,
      workItemProjectKey: job.workItemProjectKey,
      workItemIid: job.workItemIid,
      implementationBindingId: job.bindingId,
      targetBranch: "main",
      confirmedApprovalId: next.job!.approvalId,
      confirmedSha: shaB,
      confirmedJobId: next.id,
    });

    await store.transaction(tx => recordPendingBotBranch(tx, next.job!, branch, "main", shaB, shaA));
    expect(await store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch)))
      .toEqual(ownerAfterAdvance);
  });

  it("persists an adopted SHA as confirmed without fabricating a push or succeeding before a draft", async () => {
    const confirmed = await createJob({ state: "publishing", attempt: true, itemIid: 102 });
    const branch = botBranch(confirmed.job!);
    await insertPushIntent(confirmed.id, branch);
    await store.transaction(tx => recordEffect(tx, confirmed.job!, { kind: "push", sha: shaA }));
    await pool.query("UPDATE autoworker.publications SET outcome = 'abandoned' WHERE job_id = $1", [confirmed.id]);

    const fresh = await createJob({ state: "running", attempt: true, itemIid: 102 });
    const inserted = await store.transaction(transaction => insertPublication(transaction, fresh.job!, {
      branch,
      target: "main",
      expectedSha: shaA,
      candidateSha: null,
      reviewIid: null,
      reviewUrl: null,
      replyMarker: null,
      adoptedSha: shaA,
    }));

    expect(inserted).toBe(true);
    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, review_iid FROM autoworker.publications WHERE job_id = $1
    `, [fresh.id]);
    expect(publication).toEqual({ candidate_sha: null, pushed_sha: shaA, review_iid: null });
    const { rows: [state] } = await pool.query(
      "SELECT state, completed_steps FROM autoworker.jobs WHERE id = $1", [fresh.id],
    );
    expect(state.state).toBe("publishing");
    expect(state.completed_steps).toContain("pending_branch_adopted");
    expect(state.completed_steps).not.toContain("pushed");
    expect(await store.transaction(tx => findPendingBotBranch(tx, fresh.job!.repositoryKey, branch)))
      .toMatchObject({ confirmedSha: shaA });
  });

  it("reconciles an accepted push after restart in the same transaction as ownership, then drafts once", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 116 });
    const branch = botBranch(original.job!);
    createdLinkBranches.push(branch);
    await insertPushIntent(original.id, branch);
    const review = botReview(branch, 116);
    const binding = implementationBinding(original.job!.repositoryKey);
    const ownershipObservedBeforeDraft = vi.fn(async () => {
      const { rows: [publication] } = await pool.query(
        "SELECT pushed_sha, dispatching FROM autoworker.publications WHERE job_id = $1", [original.id],
      );
      const pending = await store.transaction(tx =>
        findPendingBotBranch(tx, original.job!.repositoryKey, branch));
      expect(publication).toEqual({ pushed_sha: shaA, dispatching: null });
      expect(pending).toMatchObject({ confirmedSha: shaA, confirmedApprovalId: original.job!.approvalId });
    });
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
      createDraftReview: vi.fn(async (
        _source: unknown,
        _request: unknown,
        dispatch: <T>(begin: () => Promise<T>) => Promise<T>,
      ) => {
        await ownershipObservedBeforeDraft();
        return dispatch(async () => review);
      }),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", binding]]),
    } as never);
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    const pushCalls = vi.mocked(pushCandidate).mock.calls.length;
    const dependencies = {
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {
        guardedDispatch: vi.fn((_input: unknown, preflight?: () => Promise<void>) =>
          async <T>(begin: () => Promise<T>) => {
            await preflight?.();
            return begin();
          }),
      } as never,
      providers: { get: () => provider } as never,
      worktrees: {
        pushRejectedBeforeUpdate: vi.fn(async () => false),
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
        pushRejectionPath: vi.fn(() => "/private/push-rejected"),
      } as never,
    };
    const attempt = attemptFor(original.job!);
    const publisher = new Publisher(dependencies);

    await expect(publisher.resumePublication(original.id, attempt)).resolves.toBe("succeeded");
    await expect(new Publisher(dependencies).resumePublication(original.id, attempt)).resolves.toBe("succeeded");

    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, review_iid, review_url, review_head_sha, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [original.id]);
    expect(publication).toEqual({
      candidate_sha: shaA,
      pushed_sha: shaA,
      review_iid: "116",
      review_url: review.url,
      review_head_sha: shaA,
      dispatching: null,
      outcome: "confirmed",
    });
    expect(await store.transaction(tx =>
      findPendingBotBranch(tx, original.job!.repositoryKey, branch))).toBeNull();
    expect(ownershipObservedBeforeDraft).toHaveBeenCalledTimes(1);
    expect(provider.createDraftReview).toHaveBeenCalledTimes(1);
    expect(pushCandidate).toHaveBeenCalledTimes(pushCalls);
    const { rows: [job] } = await pool.query(
      "SELECT completed_steps FROM autoworker.jobs WHERE id = $1", [original.id],
    );
    expect(job.completed_steps).toEqual(["pushed", "draft_created"]);
  });

  it("records a recovered push after cancellation without creating its draft", async () => {
    const cancelled = await createJob({ state: "cancel_requested", attempt: true, itemIid: 122 });
    const branch = botBranch(cancelled.job!);
    await insertPushIntent(cancelled.id, branch);
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      createDraftReview: vi.fn(),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", implementationBinding(cancelled.job!.repositoryKey)]]),
    } as never);
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    const publisher = new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {} as never,
      providers: { get: () => provider } as never,
      worktrees: {
        pushRejectedBeforeUpdate: vi.fn(async () => false),
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      } as never,
    });

    await expect(publisher.resumePublication(cancelled.id, attemptFor(cancelled.job!))).resolves.toBe("cancelled");

    const { rows: [publication] } = await pool.query(`
      SELECT pushed_sha, review_iid, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [cancelled.id]);
    expect(publication).toEqual({
      pushed_sha: shaA,
      review_iid: null,
      dispatching: null,
      outcome: "confirmed",
    });
    expect(await store.transaction(tx =>
      findPendingBotBranch(tx, cancelled.job!.repositoryKey, branch))).toMatchObject({ confirmedSha: shaA });
    expect(provider.createDraftReview).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "default target changed",
      itemIid: 118,
      defaultBranch: "release",
      head: shaA,
      existingReview: false,
      reason: "PENDING_BRANCH_TARGET_CHANGED",
    },
    {
      label: "matching open MR already exists",
      itemIid: 119,
      defaultBranch: "main",
      head: shaA,
      existingReview: true,
      reason: "REVIEW_ALREADY_EXISTS",
    },
    {
      label: "remote head changed after verification",
      itemIid: 120,
      defaultBranch: "main",
      head: shaB,
      existingReview: false,
      reason: "REMOTE_BRANCH_CHANGED",
    },
  ])("blocks the final draft preflight when $label", async scenario => {
    const active = await createJob({ state: "publishing", attempt: true, itemIid: scenario.itemIid });
    const branch = botBranch(active.job!);
    await pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, pushed_sha)
      VALUES ($1, $2, 'main', $3, NULL, $3)
    `, [active.id, branch, shaA]);
    let submitted = 0;
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: scenario.defaultBranch,
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () =>
        scenario.existingReview ? botReview(branch, scenario.itemIid) : null),
      createDraftReview: vi.fn(async (
        _source: unknown,
        _request: unknown,
        dispatch: <T>(begin: () => Promise<T>) => Promise<T>,
      ) => dispatch(async () => {
        submitted++;
        return botReview(branch, scenario.itemIid);
      })),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", implementationBinding(active.job!.repositoryKey)]]),
    } as never);
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValue(scenario.head);
    const publisher = new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {
        guardedDispatch: vi.fn((_input: unknown, preflight?: () => Promise<void>) =>
          async <T>(begin: () => Promise<T>) => {
            await preflight?.();
            return begin();
          }),
      } as never,
      providers: { get: () => provider } as never,
      worktrees: { repositoryDirectory: vi.fn(async () => "/private/repository-cache") } as never,
    });

    await expect(publisher.resumePublication(active.id, attemptFor(active.job!))).resolves.toBe("needs_attention");

    const { rows: [job] } = await pool.query(
      "SELECT reason_code FROM autoworker.jobs WHERE id = $1", [active.id],
    );
    expect(job.reason_code).toBe(scenario.reason);
    expect(submitted).toBe(0);
  });

  it("blocks adoption while any publication for that bot branch is unresolved", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 108 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch, null);
    const fresh = await createJob({ state: "running", attempt: true, itemIid: 108 });
    await store.transaction(tx =>
      recordPendingBotBranch(tx, original.job!, branch, "main", shaA, null));

    await expect(store.transaction(tx => hasUnresolvedBranchPublication(tx, fresh.job!.repositoryKey, branch)))
      .resolves.toBe(true);
    await expect(store.transaction(tx => insertPublication(tx, fresh.job!, {
      branch,
      target: "main",
      expectedSha: shaA,
      candidateSha: null,
      reviewIid: null,
      reviewUrl: null,
      replyMarker: null,
      adoptedSha: shaA,
      }))).rejects.toMatchObject({ code: "PENDING_BRANCH_PUBLICATION_UNRESOLVED" });
  });

  it("does not claim a fresh approval for adoption before its persisted delay", async () => {
    const original = await createJob({ state: "cancelled", terminal: true, itemIid: 121 });
    const branch = botBranch(original.job!);
    await store.transaction(tx =>
      recordPendingBotBranch(tx, original.job!, branch, "main", shaA, null));
    const fresh = await createJob({ state: "waiting", itemIid: 121 });
    expect(fresh.job!.approvalId).not.toBe(original.job!.approvalId);
    await pool.query(
      "UPDATE autoworker.jobs SET not_before = clock_timestamp() + interval '1 hour' WHERE id = $1",
      [fresh.id],
    );

    await expect(store.transaction(tx => store.claimRun(tx, fresh.id))).resolves.toBeNull();
    const { rows: [job] } = await pool.query(
      "SELECT state FROM autoworker.jobs WHERE id = $1", [fresh.id],
    );
    expect(job.state).toBe("waiting");
    const { rows: publications } = await pool.query(
      "SELECT job_id FROM autoworker.publications WHERE job_id = $1", [fresh.id],
    );
    expect(publications).toHaveLength(0);
    await pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [fresh.id]);
    await expect(store.transaction(tx => store.claimRun(tx, fresh.id))).resolves.toBeTruthy();
  });

  it("keeps an ambiguous publication fenced even if its dispatch marker was cleared", async () => {
    const original = await createJob({ state: "needs_attention", terminal: true, itemIid: 109 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch, null);
    await pool.query(`
      UPDATE autoworker.publications SET outcome = 'ambiguous'
      WHERE job_id = $1
    `, [original.id]);
    await store.transaction(tx =>
      recordPendingBotBranch(tx, original.job!, branch, "main", shaA, null));

    await expect(store.transaction(tx => hasUnresolvedBranchPublication(tx, original.job!.repositoryKey, branch)))
      .resolves.toBe(true);
  });

  it("atomically links an exact existing bot review and retires only its adopted head", async () => {
    const original = await createJob({ state: "cancelled", terminal: true, itemIid: 110 });
    const branch = botBranch(original.job!);
    createdLinkBranches.push(branch);
    await store.transaction(tx =>
      recordPendingBotBranch(tx, original.job!, branch, "main", shaA, null));
    const adopter = await createJob({ state: "running", attempt: true, itemIid: 110 });
    const reviewUrl = "https://gitlab.example.com/project/-/merge_requests/110";

    await store.transaction(tx => insertPublication(tx, adopter.job!, {
      branch,
      target: "main",
      expectedSha: shaA,
      candidateSha: null,
      reviewIid: null,
      reviewUrl: null,
      replyMarker: null,
      adoptedSha: shaA,
      adoptedReview: { iid: 110, url: reviewUrl, headSha: shaA },
    }));

    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, review_iid, review_url, review_head_sha
      FROM autoworker.publications WHERE job_id = $1
    `, [adopter.id]);
    expect(publication).toEqual({
      candidate_sha: null,
      pushed_sha: shaA,
      review_iid: "110",
      review_url: reviewUrl,
      review_head_sha: shaA,
    });
    expect(await store.transaction(tx => findPendingBotBranch(tx, adopter.job!.repositoryKey, branch))).toBeNull();
    const link = await store.transaction(tx => tx.executeSql(`
      SELECT bot_branch, review_iid, review_url, work_item_iid
      FROM autoworker.work_links WHERE repository_key = $1 AND bot_branch = $2
    `, [adopter.job!.repositoryKey, branch]));
    expect(link.rows[0]).toEqual({
      bot_branch: branch,
      review_iid: "110",
      review_url: reviewUrl,
      work_item_iid: String(adopter.job!.workItemIid),
    });
    const { rows: [state] } = await pool.query(
      "SELECT completed_steps FROM autoworker.jobs WHERE id = $1", [adopter.id],
    );
    expect(state.completed_steps).toEqual(["pending_branch_adopted", "draft_created"]);
  });

  it("keeps an adopted pushed SHA incomplete during settled-job reconciliation without writing", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 111 });
    const branch = botBranch(original.job!);
    await pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, pushed_sha)
      VALUES ($1, $2, 'main', $3, NULL, $3)
    `, [original.id, branch, shaA]);
    const access = vi.fn();
    const publisher = new Publisher({
      store,
      config: {} as never,
      control: {} as never,
      providers: { get: () => ({ repositoryAccess: access }) } as never,
      worktrees: {} as never,
    });

    await store.transaction(tx => publisher.reconcileSettled(tx, original.job!));

    expect(access).not.toHaveBeenCalled();
    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, review_iid, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [original.id]);
    expect(publication).toEqual({
      candidate_sha: null, pushed_sha: shaA, review_iid: null, dispatching: null, outcome: "abandoned",
    });
    const { rows: [job] } = await pool.query(
      "SELECT state, reason_code FROM autoworker.jobs WHERE id = $1", [original.id],
    );
    expect(job).toEqual({ state: "needs_attention", reason_code: "PUBLICATION_INCOMPLETE" });
  });

  it("settles a reconciled push-owner conflict with evidence and keeps the repository fenced", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 112 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch);
    await pool.query(`
      INSERT INTO autoworker.pending_bot_branches
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         implementation_binding_id, confirmed_approval_id, target_branch, confirmed_sha, confirmed_job_id)
      VALUES ($1, $2, 'gitlab', 'gitlab:https://gitlab.example.com:5', 999, 'other-binding',
        $3, 'main', $4, $5)
    `, [original.job!.repositoryKey, branch, original.job!.approvalId, shaB, original.id]);
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", {
        enabled: true,
        repositoryKey: original.job!.repositoryKey,
        repository: { id: "gitlab", provider: "gitlab", projectId: 5 },
      }]]),
    } as never);
    const publisher = new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {} as never,
      providers: { get: () => provider } as never,
      worktrees: {
        pushRejectedBeforeUpdate: vi.fn(async () => false),
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      } as never,
    });

    await store.transaction(tx => publisher.reconcileSettled(tx, original.job!));

    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [original.id]);
    expect(publication).toEqual({
      candidate_sha: shaA, pushed_sha: null, dispatching: "push", outcome: "conflict",
    });
    const { rows: [job] } = await pool.query(
      "SELECT state, reason_code FROM autoworker.jobs WHERE id = $1", [original.id],
    );
    expect(job).toEqual({ state: "needs_attention", reason_code: "PENDING_BRANCH_OWNERSHIP_CONFLICT" });
    expect(await store.transaction(tx =>
      findPendingBotBranch(tx, original.job!.repositoryKey, branch))).toMatchObject({
      workItemIid: 999, confirmedSha: shaB,
    });
    const unrelated = await createJob({ state: "waiting", itemIid: 113 });
    await expect(store.transaction(tx => store.claimRun(tx, unrelated.id))).resolves.toBeNull();
  });

  it("settles a direct restart push-owner conflict and never retries the observed push", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 117 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch);
    await pool.query(`
      INSERT INTO autoworker.pending_bot_branches
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         implementation_binding_id, confirmed_approval_id, target_branch, confirmed_sha, confirmed_job_id)
      VALUES ($1, $2, 'gitlab', 'gitlab:https://gitlab.example.com:5', 999, 'other-binding',
        $3, 'main', $4, $5)
    `, [original.job!.repositoryKey, branch, original.job!.approvalId, shaB, original.id]);
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      createDraftReview: vi.fn(),
    };
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([["implement", implementationBinding(original.job!.repositoryKey)]]),
    } as never);
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    const pushCalls = vi.mocked(pushCandidate).mock.calls.length;
    const publisher = new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {} as never,
      providers: { get: () => provider } as never,
      worktrees: {
        pushRejectedBeforeUpdate: vi.fn(async () => false),
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      } as never,
    });
    const attempt = attemptFor(original.job!);

    await expect(publisher.resumePublication(original.id, attempt)).resolves.toBe("needs_attention");
    const observations = vi.mocked(remoteHead).mock.calls.length;
    await expect(new Publisher({
      store,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: {} as never,
      providers: { get: () => provider } as never,
      worktrees: {} as never,
    }).resumePublication(original.id, attempt)).resolves.toBe("needs_attention");

    const { rows: [publication] } = await pool.query(`
      SELECT candidate_sha, pushed_sha, dispatching, outcome
      FROM autoworker.publications WHERE job_id = $1
    `, [original.id]);
    expect(publication).toEqual({
      candidate_sha: shaA,
      pushed_sha: null,
      dispatching: "push",
      outcome: "conflict",
    });
    expect(remoteHead).toHaveBeenCalledTimes(observations);
    expect(provider.createDraftReview).not.toHaveBeenCalled();
    expect(pushCandidate).toHaveBeenCalledTimes(pushCalls);
  });

  it("retains ownership when draft creation is rejected or the job is cancelled", async () => {
    const original = await createJob({ state: "cancelled", terminal: true, itemIid: 103 });
    const branch = botBranch(original.job!);
    await insertPushIntent(original.id, branch, null);
    await pool.query(`
      UPDATE autoworker.publications SET pushed_sha = $2, outcome = 'abandoned'
      WHERE job_id = $1
    `, [original.id, shaA]);
    const job = await store.getJob(original.id);
    if (!job) throw new Error("Missing test job.");

    await store.transaction(tx => recordPendingBotBranch(tx, job, branch, "main", shaA, null));

    expect(await store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch))).toMatchObject({
      confirmedSha: shaA,
      confirmedJobId: original.id,
    });
  });

  it("retires ownership after a matching draft link, and preserves it on head or link conflict", async () => {
    const original = await createJob({ state: "publishing", attempt: true, itemIid: 104 });
    const branch = botBranch(original.job!);
    createdLinkBranches.push(branch);
    await insertPushIntent(original.id, branch, "draft");
    await pool.query("UPDATE autoworker.publications SET pushed_sha = $2 WHERE job_id = $1", [original.id, shaA]);
    const job = await store.getJob(original.id);
    if (!job) throw new Error("Missing test job.");
    await store.transaction(tx => recordPendingBotBranch(tx, job, branch, "main", shaA, null));

    await store.transaction(tx => recordEffect(tx, job, {
      kind: "draft", branch, iid: 10, url: "https://gitlab.example.com/project/-/merge_requests/10",
      headSha: shaA, expectedSha: shaA,
    }));
    expect(await store.transaction(tx => findPendingBotBranch(tx, job.repositoryKey, branch))).toBeNull();

    const second = await createJob({ state: "publishing", attempt: true, itemIid: 105 });
    const secondBranch = botBranch(second.job!);
    createdLinkBranches.push(secondBranch);
    await insertPushIntent(second.id, secondBranch, "draft");
    await pool.query("UPDATE autoworker.publications SET pushed_sha = $2 WHERE job_id = $1", [second.id, shaA]);
    const secondJob = await store.getJob(second.id);
    if (!secondJob) throw new Error("Missing second test job.");
    await store.transaction(tx => recordPendingBotBranch(tx, secondJob, secondBranch, "main", shaA, null));
    await pool.query(`
      INSERT INTO autoworker.work_links
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         review_iid, implementation_binding_id)
      VALUES ('gitlab:https://gitlab.example.com:5', $1, 'gitlab',
        'gitlab:https://gitlab.example.com:5', 99, 99, 'implement')
    `, [secondBranch]);
    await store.transaction(tx => recordEffect(tx, secondJob, {
      kind: "draft", branch: secondBranch, iid: 11, url: "https://gitlab.example.com/project/-/merge_requests/11",
      headSha: shaA, expectedSha: shaA,
    }));
    expect(await store.transaction(tx => findPendingBotBranch(tx, secondJob.repositoryKey, secondBranch)))
      .toMatchObject({ confirmedSha: shaA });
    const { rows: [conflictSteps] } = await pool.query(
      "SELECT completed_steps FROM autoworker.jobs WHERE id = $1", [second.id],
    );
    expect(conflictSteps.completed_steps).toContain("work_link_conflict");

    const changedHead = await createJob({ state: "publishing", attempt: true, itemIid: 107 });
    const changedBranch = botBranch(changedHead.job!);
    await insertPushIntent(changedHead.id, changedBranch, "draft");
    await pool.query("UPDATE autoworker.publications SET pushed_sha = $2 WHERE job_id = $1", [changedHead.id, shaA]);
    await store.transaction(tx => recordPendingBotBranch(tx, changedHead.job!, changedBranch, "main", shaA, null));
    await store.transaction(tx => recordEffect(tx, changedHead.job!, {
      kind: "draft", branch: changedBranch, iid: 12, headSha: shaB, expectedSha: shaA,
    }));
    expect(await store.transaction(tx => findPendingBotBranch(tx, changedHead.job!.repositoryKey, changedBranch)))
      .toMatchObject({ confirmedSha: shaA });
    const { rows: [headConflictSteps] } = await pool.query(
      "SELECT completed_steps FROM autoworker.jobs WHERE id = $1", [changedHead.id],
    );
    expect(headConflictSteps.completed_steps).toContain("draft_head_conflict");
  });

  it("keeps the original implementation binding when a follow-up confirms the linked draft", async () => {
    const followUp = await createJob({
      action: "follow_up",
      bindingId: "feedback",
      state: "publishing",
      attempt: true,
      itemIid: 114,
    });
    const branch = botBranch(followUp.job!);
    createdLinkBranches.push(branch);
    await pool.query("UPDATE autoworker.jobs SET review_iid = 17 WHERE id = $1", [followUp.id]);
    await pool.query(`
      INSERT INTO autoworker.work_links
        (repository_key, bot_branch, work_item_source_id, work_item_project_key, work_item_iid,
         review_iid, review_url, implementation_binding_id, target_branch, confirmed_sha)
      VALUES ($1, $2, 'gitlab', 'gitlab:https://gitlab.example.com:5', $3,
        17, 'https://gitlab.example.com/project/-/merge_requests/17', 'implement', 'main', $4)
    `, [followUp.job!.repositoryKey, branch, followUp.job!.workItemIid, shaB]);
    await pool.query(`
      INSERT INTO autoworker.publications
        (job_id, bot_branch, target_branch, expected_branch_sha, candidate_sha, pushed_sha, dispatching)
      VALUES ($1, $2, 'main', $3, $4, $4, 'draft')
    `, [followUp.id, branch, shaA, shaB]);
    const job = await store.getJob(followUp.id);
    if (!job) throw new Error("Missing follow-up job.");

    await store.transaction(tx => recordEffect(tx, job, {
      kind: "draft",
      branch,
      iid: 17,
      url: "https://gitlab.example.com/project/-/merge_requests/17",
      headSha: shaB,
      expectedSha: shaB,
    }));

    const { rows: [link] } = await pool.query(`
      SELECT review_iid, implementation_binding_id FROM autoworker.work_links
      WHERE repository_key = $1 AND bot_branch = $2
    `, [job.repositoryKey, branch]);
    expect(link).toEqual({ review_iid: "17", implementation_binding_id: "implement" });
    const { rows: [state] } = await pool.query(
      "SELECT completed_steps FROM autoworker.jobs WHERE id = $1", [followUp.id],
    );
    expect(state.completed_steps).toContain("draft_created");
    expect(state.completed_steps).not.toContain("work_link_conflict");
  });
});
