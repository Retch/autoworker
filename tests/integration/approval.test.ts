import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConfigRepository, type ConfigSnapshot } from "../../src/config/revisions.js";
import { describeDatabase, openIsolatedTestDatabase, type IsolatedTestDatabase } from "../support/database.js";
import { FakeProvider } from "../support/fake-provider.js";
import { approvedIssue, issue, normalizedEvent, revision, source } from "../support/fixtures.js";
import { cancelJob, getJob } from "../../src/cli/jobs.js";
import { createEventHandler } from "../../src/workflows/events.js";
import { commentDigest } from "../../src/workflows/review.js";
import { repositoryKey, resolveConfig } from "../../src/config/resolve.js";
import { RunControl } from "../../src/worker/control.js";
import type { AttemptRef } from "../../src/db/store.js";
import { requestJobCancellation } from "../../src/db/cancellation.js";
import {
  approvalScope, grantApproval, lockApprovalItem, revokeFromAuthenticatedEvent, revokeOnRevisionChange,
} from "../../src/workflows/approval.js";
import { RuntimeQueue } from "../../src/queue/pg-boss.js";

const start = new Date("2026-12-01T10:00:00.000Z");
const sourceFile = [
  "id: gitlab", "provider: gitlab", "baseUrl: https://gitlab.example.test", "projectId: 5",
  "webhookSecretRef: TEST_WEBHOOK", "webhookVerification: legacy-secret", "botTokenRef: TEST_BOT",
  "policy:", "  botUserId: 900", "  authorizedActorIds: [17]",
].join("\n");

type MutableConfigSnapshot = Omit<ConfigSnapshot, "files"> & { files: Map<string, string> };

function configSnapshot(
  bindingId: string,
  configRevision: string,
  waitSeconds?: number,
  profileId = "pilot",
): MutableConfigSnapshot {
  const approvalDelay = waitSeconds === undefined ? "" : `  waitSeconds: ${waitSeconds}\n`;
  return {
    revision: configRevision,
    diagnostics: [],
    files: new Map([
      ["autoworker.yaml", "schemaVersion: 1\nrunner:\n  transport: acp-stdio\n  command: npx\n  args: [--yes, --package=@opencode/cli@2.5.1, --, opencode, acp]\n"],
      ["sources/gitlab.yaml", `${sourceFile}\n`],
      ["profiles/pilot.yaml", `id: pilot\nmodel: openai/test-model\ninstructions: Use task context.\npermittedActions: [implement]\n`],
      ["profiles/changed.yaml", `id: changed\nmodel: openai/test-model\ninstructions: Updated instructions.\npermittedActions: [implement]\n`],
      ["workflows/implement.yaml", [
        "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100",
        `profile: ${profileId}`, "slots:", "  workItems: issues", "  repository: target", "approval:",
        "  label: agent:ready", approvalDelay, "action:", "  type: implement",
      ].filter(Boolean).join("\n")],
      [`bindings/${bindingId}.yaml`, `id: ${bindingId}\nworkflow: implement\nslots:\n  issues: gitlab\n  target: gitlab\n`],
      ["skills/catalog.yaml", "skills: {}\n"],
      ["skills.lock.yaml", "skills: {}\n"],
    ]),
  };
}

describeDatabase("PostgreSQL approval scheduling and live authorization", () => {
  let database: IsolatedTestDatabase;
  let originalRevision: string | null = null;
  const deliveryIds: string[] = [];
  const ownedBindingIds = new Set<string>();

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("approval");
    originalRevision = await database.store.getActiveRevision();
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.cleanup(async pool => {
        const bindingIds = [...ownedBindingIds];
        try {
          if (bindingIds.length) {
            await pool.query("DELETE FROM autoworker.jobs WHERE binding_id = ANY($1::text[])", [bindingIds]);
          }
          if (deliveryIds.length) {
            await pool.query("DELETE FROM autoworker.deliveries WHERE id = ANY($1::uuid[])", [deliveryIds]);
          }
          if (bindingIds.length) {
            await pool.query(
              "DELETE FROM autoworker.approval_generations WHERE binding_id = ANY($1::text[])", [bindingIds],
            );
            await pool.query(
              "DELETE FROM autoworker.approval_withdrawals WHERE binding_id = ANY($1::text[])", [bindingIds],
            );
            await pool.query(
              "DELETE FROM autoworker.binding_invalidations WHERE binding_id = ANY($1::text[])", [bindingIds],
            );
            const { rows: [remaining] } = await pool.query<{
              jobs: string;
              generations: string;
              withdrawals: string;
              invalidations: string;
            }>(`
              SELECT
                (SELECT count(*)::text FROM autoworker.jobs WHERE binding_id = ANY($1::text[])) AS jobs,
                (SELECT count(*)::text FROM autoworker.approval_generations
                 WHERE binding_id = ANY($1::text[])) AS generations,
                (SELECT count(*)::text FROM autoworker.approval_withdrawals
                 WHERE binding_id = ANY($1::text[])) AS withdrawals,
                (SELECT count(*)::text FROM autoworker.binding_invalidations
                 WHERE binding_id = ANY($1::text[])) AS invalidations
            `, [bindingIds]);
            expect(remaining).toEqual({ jobs: "0", generations: "0", withdrawals: "0", invalidations: "0" });
          }
        } finally {
          await pool.query(
            "UPDATE autoworker.active_revision SET revision = $1 WHERE singleton",
            [originalRevision],
          );
        }
      });
    } finally {
      await database.close();
    }
  });

  async function setActiveRevision(configRevision: string): Promise<void> {
    const active = await database.store.getActiveRevision();
    if (active !== configRevision) {
      const changed = await database.store.compareAndSetActiveRevision(active, configRevision);
      if (!changed) throw new Error("Could not set the isolated test configuration revision.");
    }
  }

  async function schedule(options: {
    acceptedWaitSeconds?: number;
    activeWaitSeconds?: number;
    activeProfileId?: string;
    liveApproved?: boolean;
  }) {
    const bindingId = `approval-${randomUUID()}`;
    ownedBindingIds.add(bindingId);
    const changesOnActivation = options.activeWaitSeconds !== undefined || options.activeProfileId !== undefined;
    const acceptedRevision = changesOnActivation ? "b".repeat(40) : revision;
    const activeRevision = changesOnActivation ? revision : acceptedRevision;
    const accepted = configSnapshot(bindingId, acceptedRevision, options.acceptedWaitSeconds);
    const active = changesOnActivation
      ? configSnapshot(bindingId, activeRevision, options.activeWaitSeconds, options.activeProfileId ?? "pilot")
      : accepted;
    const snapshots = new Map([[acceptedRevision, accepted], [activeRevision, active]]);
    await setActiveRevision(activeRevision);

    const event = normalizedEvent({
      occurredAt: undefined,
      workItem: { ref: { sourceId: source.id, projectId: source.projectId, kind: "work_item", iid: 10_000 + deliveryIds.length } },
    });
    const provider = new FakeProvider();
    provider.setIssue(options.liveApproved === false
      ? { ...approvedIssue({ ref: event.workItem.ref }), state: "open", labels: [] }
      : approvedIssue({ ref: event.workItem.ref }));
    provider.setNormalization("approved-event", { kind: "event", event });
    const id = await database.transaction(tx => database.store.insertDelivery(tx, {
      sourceId: source.id,
      providerDeliveryId: `approval-${randomUUID()}`,
      configRevision: acceptedRevision,
      eventType: event.type,
      body: Buffer.from(JSON.stringify({ fakeCase: "approved-event" })),
    }));
    if (!id) throw new Error("The isolated approval delivery was not inserted.");
    deliveryIds.push(id);

    const config = new ConfigRepository(".");
    config.loadConfig = async requestedRevision => {
      const value = snapshots.get(requestedRevision);
      if (!value) throw new Error(`Missing test revision ${requestedRevision}.`);
      return value;
    };
    const queueCalls: Array<{ jobId: string; notBefore: Date }> = [];
    const queue = new RuntimeQueue(new PgBoss({ connectionString: "postgres://127.0.0.1:1/not-used" }));
    queue.enqueueEvent = async () => {};
    queue.enqueueRun = async (_tx, jobId, notBefore) => {
      queueCalls.push({ jobId, notBefore });
    };
    const handler = createEventHandler({
      config,
      providers: { get: () => provider },
      store: database.store,
      queue,
      now: () => start,
    });
    const pendingDelivery = await database.transaction(tx => database.store.lockDelivery(tx, id));
    if (!pendingDelivery?.rawPayload) throw new Error("The approval delivery payload was not retained while pending.");
    const delivery = { ...pendingDelivery, rawPayload: pendingDelivery.rawPayload };
    await database.transaction(tx => handler(tx, delivery, new AbortController().signal));

    const persisted = await database.pool.query<{
      id: string;
      bindingId: string;
      notBefore: Date;
      approvalId: string;
    }>(
      'SELECT id, binding_id AS "bindingId", not_before AS "notBefore", approval_id AS "approvalId" FROM autoworker.jobs WHERE delivery_id = $1',
      [id],
    );
    return { persisted: persisted.rows, queueCalls, provider, event, config, id, bindingId };
  }

  async function disableBinding(result: Awaited<ReturnType<typeof schedule>>): Promise<void> {
    const nextRevision = "d".repeat(40);
    const previous = configSnapshot(result.bindingId, revision);
    const disabled = configSnapshot(result.bindingId, nextRevision);
    disabled.files.set(
      `bindings/${result.bindingId}.yaml`,
      `id: ${result.bindingId}\nworkflow: implement\nenabled: false\nslots:\n  issues: gitlab\n  target: gitlab\n`,
    );
    const snapshots = new Map([[revision, previous], [nextRevision, disabled]]);
    const config = new ConfigRepository(".");
    config.loadConfig = async requestedRevision => {
      const value = snapshots.get(requestedRevision);
      if (!value) throw new Error(`Missing test revision ${requestedRevision}.`);
      return value;
    };

    await database.transaction(tx => revokeOnRevisionChange(config)(tx, revision, nextRevision));
  }

  it.each([
    ["default", undefined, 30_000],
    ["custom 60-second", 60, 60_000],
    ["zero", 0, 0],
  ] as const)("persists the %s delay from injected T0", async (_label, waitSeconds, delta) => {
    const result = await schedule({ acceptedWaitSeconds: waitSeconds });
    expect(result.persisted).toHaveLength(1);
    expect(result.persisted[0].notBefore.getTime() - start.getTime()).toBe(delta);
    expect(result.queueCalls[0].notBefore.getTime() - start.getTime()).toBe(delta);
  });

  it("persists an approved review question as a follow-up without a reply template", async () => {
    const { persisted: [implementation], event } = await schedule({});
    const bindingId = `feedback-${randomUUID()}`;
    ownedBindingIds.add(bindingId);
    const body = "Why do we use a loop here?";
    const deliveryId = await database.transaction(tx => database.store.insertDelivery(tx, {
      sourceId: source.id, providerDeliveryId: randomUUID(), configRevision: revision,
      eventType: "review.comment.created", body: Buffer.from(JSON.stringify({ body })),
    }));
    if (!deliveryId) throw new Error("The review delivery was not inserted.");
    deliveryIds.push(deliveryId);

    const feedback = await database.transaction(tx => database.store.insertJob(tx, deliveryId, {
      bindingId, approvalId: implementation.approvalId, action: "follow_up", notBefore: start,
      workItemSourceId: source.id, workItemProjectKey: repositoryKey(source), workItemIid: event.workItem.ref.iid,
      repositorySourceId: source.id, repositoryKey: repositoryKey(source), reviewIid: 13,
      comment: { subject: "review", noteId: 81, actorId: 17, bodySha: commentDigest(body) },
    }));
    expect(feedback).toMatchObject({
      action: "follow_up", approvalId: implementation.approvalId, noteId: 81, commentBodySha: commentDigest(body),
    });
  });

  it("still requires a live approval label when the configured delay is zero", async () => {
    const result = await schedule({ acceptedWaitSeconds: 0, liveApproved: false });
    expect(result.persisted).toHaveLength(0);
    expect(result.queueCalls).toHaveLength(0);
    expect(result.provider.issueReads).toHaveLength(1);
  });

  it("keeps the accepted delay after compatible activation changes delay and profile", async () => {
    const result = await schedule({
      acceptedWaitSeconds: 60,
      activeWaitSeconds: 0,
      activeProfileId: "changed",
    });
    expect(result.persisted).toHaveLength(1);
    expect(result.persisted[0].notBefore.getTime() - start.getTime()).toBe(60_000);
    expect(result.queueCalls[0].notBefore.getTime() - start.getTime()).toBe(60_000);
    for (let retry = 0; retry < 2; retry++) {
      await expect(database.transaction(tx => database.store.claimRun(tx, result.persisted[0].id)))
        .resolves.toBeTruthy();
    }
    const retried = await database.pool.query<{ notBefore: Date }>(
      'SELECT not_before AS "notBefore" FROM autoworker.jobs WHERE id = $1', [result.persisted[0].id],
    );
    expect(retried.rows[0].notBefore.getTime() - start.getTime()).toBe(60_000);
  });

  it("cancels a default-delay job withdrawn at T0 plus five seconds", async () => {
    const result = await schedule({});
    const withdrawal = {
      ...result.event,
      type: "work_item.updated" as const,
      occurredAt: new Date(start.getTime() + 5_000).toISOString(),
      workItem: { ...result.event.workItem, labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsAdded: [],
      labelsRemoved: ["agent:ready"],
    };
    const config = resolveConfig(configSnapshot(result.bindingId, revision));
    await database.transaction(tx => revokeFromAuthenticatedEvent(tx, withdrawal, config));
    const state = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1',
      [result.persisted[0].id],
    );

    expect(state.rows[0]).toMatchObject({ state: "cancelled", reasonCode: "APPROVAL_LABEL_REMOVED" });
    await expect(database.transaction(tx => database.store.claimRun(tx, result.persisted[0].id)))
      .resolves.toBeNull();
    expect(result.provider.draftWrites).toHaveLength(0);
  });

  async function addWaitingSibling(jobId: string) {
    const { rows: [sibling] } = await database.pool.query<{ id: string }>(`
      INSERT INTO autoworker.jobs
        (id, delivery_id, approval_id, config_revision, binding_id, work_item_source_id,
         work_item_project_key, work_item_iid, repository_source_id, repository_key, action, not_before)
      SELECT $2, delivery_id, approval_id, config_revision, binding_id, work_item_source_id,
             work_item_project_key, work_item_iid, repository_source_id, repository_key, action, not_before
      FROM autoworker.jobs WHERE id = $1
      RETURNING id
    `, [jobId, randomUUID()]);
    if (!sibling) throw new Error("The sibling approval job was not inserted.");
    return sibling;
  }

  it("backfills only cancellation reasons still present before migration 008", async () => {
    const sql = await readFile(new URL("../../db/migrations/008_cancel_reason.sql", import.meta.url), "utf8");
    await database.transaction(async tx => {
      await tx.executeSql(`
        CREATE TEMP TABLE legacy_jobs (state text, reason_code text, cancel_requested_at timestamptz) ON COMMIT DROP;
        INSERT INTO legacy_jobs VALUES
          ('cancel_requested', 'MANUAL_CANCEL', now()),
          ('cancelled', 'APPROVAL_LABEL_REMOVED', now()),
          ('cancelled', 'RUN_CANCELLED', now()),
          ('needs_attention', 'RUNNER_STOP_UNCONFIRMED', now()),
          ('cancelled', 'BINDING_CHANGED', NULL)
      `);
      await tx.executeSql(sql.replaceAll("autoworker.jobs", "legacy_jobs"));
      const { rows } = await tx.executeSql('SELECT reason_code, cancel_reason_code FROM legacy_jobs ORDER BY reason_code COLLATE "C"');
      expect(rows).toEqual([
        { reason_code: "APPROVAL_LABEL_REMOVED", cancel_reason_code: "APPROVAL_LABEL_REMOVED" },
        { reason_code: "BINDING_CHANGED", cancel_reason_code: null },
        { reason_code: "MANUAL_CANCEL", cancel_reason_code: "MANUAL_CANCEL" },
        { reason_code: "RUNNER_STOP_UNCONFIRMED", cancel_reason_code: null },
        { reason_code: "RUN_CANCELLED", cancel_reason_code: null },
      ]);
    });
  });

  it("keeps manual cancellation local while a sibling waits for approval withdrawal", async () => {
    const result = await schedule({});
    const first = result.persisted[0];
    if (!first) throw new Error("The approved run was not persisted.");
    const sibling = await addWaitingSibling(first.id);

    const cancelled = await cancelJob(database.store, first.id);
    expect(cancelled).toMatchObject({
      cancellationChanged: true,
      job: { state: "cancelled", reasonCode: "MANUAL_CANCEL", cancelReasonCode: "MANUAL_CANCEL", terminalAt: expect.any(Date) },
    });
    await expect(cancelJob(database.store, first.id)).resolves.toMatchObject({
      cancellationChanged: false, job: { terminalAt: cancelled.job.terminalAt },
    });
    const beforeWithdrawal = await database.pool.query<{ id: string; state: string; reasonCode: string | null }>(`
      SELECT id, state, reason_code AS "reasonCode"
      FROM autoworker.jobs WHERE id = ANY($1::uuid[]) ORDER BY id
    `, [[first.id, sibling.id]]);
    expect(beforeWithdrawal.rows).toEqual([
      { id: first.id, state: "cancelled", reasonCode: "MANUAL_CANCEL" },
      { id: sibling.id, state: "waiting", reasonCode: null },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    await expect(database.transaction(tx => database.store.getApproval(first.approvalId!, tx)))
      .resolves.not.toBeNull();

    const withdrawal = {
      ...result.event,
      type: "work_item.updated" as const,
      occurredAt: new Date(start.getTime() + 5_000).toISOString(),
      workItem: { ...result.event.workItem, labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsAdded: [],
      labelsRemoved: ["agent:ready"],
    };
    await database.transaction(tx => revokeFromAuthenticatedEvent(
      tx, withdrawal, resolveConfig(configSnapshot(result.bindingId, revision)),
    ));
    const afterWithdrawal = await database.pool.query<{ id: string; state: string; reasonCode: string | null }>(`
      SELECT id, state, reason_code AS "reasonCode"
      FROM autoworker.jobs WHERE id = ANY($1::uuid[]) ORDER BY id
    `, [[first.id, sibling.id]]);
    expect(afterWithdrawal.rows).toEqual([
      { id: first.id, state: "cancelled", reasonCode: "MANUAL_CANCEL" },
      { id: sibling.id, state: "cancelled", reasonCode: "APPROVAL_LABEL_REMOVED" },
    ].sort((a, b) => a.id.localeCompare(b.id)));
  });

  it("preserves an active job's manual cancellation through a repeat and approval withdrawal", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query(
      "UPDATE autoworker.jobs SET state = 'running', attempt_id = $2 WHERE id = $1",
      [run.id, randomUUID()],
    );
    const first = await cancelJob(database.store, run.id);
    expect(first.cancellationChanged).toBe(true);
    expect(first.job.cancelReasonCode).toBe("MANUAL_CANCEL");
    expect(first.job.cancelRequestedAt).toBeInstanceOf(Date);
    await expect(cancelJob(database.store, run.id)).resolves.toMatchObject({ cancellationChanged: false });
    await database.transaction(tx => revokeFromAuthenticatedEvent(tx, {
      ...result.event,
      type: "work_item.updated",
      workItem: { ...result.event.workItem, labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsAdded: [],
      labelsRemoved: ["agent:ready"],
    }, resolveConfig(configSnapshot(result.bindingId, revision))));
    await expect(database.transaction(tx => database.store.getApproval(run.approvalId, tx))).resolves.toBeNull();
    expect(await database.store.getJob(run.id)).toMatchObject({
      cancelRequestedAt: first.job.cancelRequestedAt,
      cancelReasonCode: "MANUAL_CANCEL",
      reasonCode: "MANUAL_CANCEL",
      state: "cancel_requested",
      terminalAt: null,
    });
  });

  it("blocks a late generation-one result from publishing after generation two is approved", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    expect(attemptId).toBeTruthy();
    const withdrawal = {
      ...result.event,
      type: "work_item.updated" as const,
      occurredAt: new Date(start.getTime() + 5_000).toISOString(),
      workItem: { ...result.event.workItem, labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsAdded: [],
      labelsRemoved: ["agent:ready"],
    };
    await database.transaction(tx => revokeFromAuthenticatedEvent(
      tx, withdrawal, resolveConfig(configSnapshot(result.bindingId, revision)),
    ));
    const state = await database.pool.query<{ state: string; reasonCode: string; terminalAt: Date | null }>(
      'SELECT state, reason_code AS "reasonCode", terminal_at AS "terminalAt" FROM autoworker.jobs WHERE id = $1',
      [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancel_requested", reasonCode: "APPROVAL_LABEL_REMOVED" });
    expect(state.rows[0].terminalAt).toBeNull();

    const configSnapshotForReapproval = configSnapshot(result.bindingId, revision);
    const config = new ConfigRepository(".");
    config.loadConfig = async () => configSnapshotForReapproval;
    const activeConfig = resolveConfig(configSnapshotForReapproval);
    const binding = activeConfig.bindings.get(result.bindingId);
    if (!binding) throw new Error("The implementation binding is missing.");
    result.provider.setIssueLabels(result.event.workItem.ref, ["agent:ready"]);
    const nextApprovalId = await database.transaction(tx => grantApproval(
      tx,
      approvalScope(binding, result.event.workItem.ref.iid),
      revision,
      new Date(start.getTime() + 10_000).toISOString(),
    ));
    expect(nextApprovalId).toBeTruthy();
    expect(nextApprovalId).not.toBe(run.approvalId);
    await expect(database.transaction(tx => database.store.getApproval(run.approvalId!, tx)))
      .resolves.toBeNull();

    // This is the old runner's late write result, after a distinct approval generation exists.
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId: attemptId!,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const control = new RunControl(database.store, config, { get: () => result.provider });
    await expect(control.assertWriteAllowed({ ...attempt, effect: "repository" }))
      .rejects.toMatchObject({ code: "RUN_CANCELLED" });
    expect(result.provider.draftWrites).toHaveLength(0);
  });

  it("revokes a waiting generation when its binding is disabled by configuration activation", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");

    await disableBinding(result);
    const state = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1', [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancelled", reasonCode: "BINDING_CHANGED" });
    expect(result.provider.draftWrites).toHaveLength(0);
  });

  it("keeps a second binding schedulable after the first binding is disabled", async () => {
    const first = await schedule({});
    const firstJob = first.persisted[0];
    if (!firstJob) throw new Error("The first approved run was not persisted.");

    await disableBinding(first);
    const second = await schedule({});

    const firstState = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1',
      [firstJob.id],
    );
    expect(firstState.rows[0]).toEqual({ state: "cancelled", reasonCode: "BINDING_CHANGED" });
    expect(second.event.occurredAt).toBeUndefined();
    expect(second.persisted).toHaveLength(1);
    expect(second.queueCalls).toHaveLength(1);

    const invalidations = await database.pool.query<{ bindingId: string }>(
      'SELECT binding_id AS "bindingId" FROM autoworker.binding_invalidations WHERE binding_id = $1',
      [firstJob.bindingId],
    );
    expect(invalidations.rows).toEqual([{ bindingId: firstJob.bindingId }]);
  });

  it("revokes a waiting generation when its binding is repointed to another target", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    const nextRevision = "e".repeat(40);
    const previous = configSnapshot(result.bindingId, revision);
    const repointed = configSnapshot(result.bindingId, nextRevision);
    repointed.files.set("sources/alternate.yaml", [
      "id: alternate", "provider: gitlab", "baseUrl: https://gitlab.example.test", "projectId: 6",
      "webhookSecretRef: TEST_WEBHOOK", "webhookVerification: legacy-secret", "botTokenRef: TEST_BOT",
      "policy:", "  botUserId: 900", "  authorizedActorIds: [17]",
    ].join("\n"));
    repointed.files.set(
      `bindings/${result.bindingId}.yaml`,
      `id: ${result.bindingId}\nworkflow: implement\nslots:\n  issues: gitlab\n  target: alternate\n`,
    );
    const snapshots = new Map([[revision, previous], [nextRevision, repointed]]);
    const config = new ConfigRepository(".");
    config.loadConfig = async requestedRevision => {
      const value = snapshots.get(requestedRevision);
      if (!value) throw new Error(`Missing test revision ${requestedRevision}.`);
      return value;
    };

    await database.transaction(tx => revokeOnRevisionChange(config)(tx, revision, nextRevision));
    const state = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1', [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancelled", reasonCode: "BINDING_CHANGED" });
    expect(result.provider.draftWrites).toHaveLength(0);
  });

  it("denies a final repository write after live approval disappears without a webhook", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    result.provider.setIssueLabels(result.event.workItem.ref, []);

    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const control = new RunControl(database.store, result.config, { get: () => result.provider });
    await expect(control.assertWriteAllowed({ ...attempt, effect: "repository" }))
      .rejects.toMatchObject({ code: "APPROVAL_REVOKED" });

    const state = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1', [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancel_requested", reasonCode: "APPROVAL_NOT_LIVE" });
    expect(result.provider.draftWrites).toHaveLength(0);
  });

  it("rechecks cancellation after provider preflight and never enters the write callback", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const preflightStarted = Promise.withResolvers<void>();
    const releasePreflight = Promise.withResolvers<void>();
    const control = new RunControl(database.store, result.config, { get: () => result.provider });
    const begin = vi.fn(async () => "submitted");
    const dispatch = control.guardedDispatch({ ...attempt, effect: "repository" }, async () => {
      preflightStarted.resolve();
      await releasePreflight.promise;
    });
    const pending = dispatch(begin);
    await preflightStarted.promise;
    await database.transaction(tx => requestJobCancellation(tx, run.id));
    releasePreflight.resolve();

    await expect(pending).rejects.toMatchObject({ code: "RUN_CANCELLED" });
    expect(begin).not.toHaveBeenCalled();
    const state = await database.pool.query<{ state: string; terminalAt: Date | null }>(
      'SELECT state, terminal_at AS "terminalAt" FROM autoworker.jobs WHERE id = $1',
      [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancel_requested", terminalAt: null });
  });

  async function prepareGuardedRun() {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const nextRevision = "c".repeat(40);
    const snapshots = new Map([
      [revision, configSnapshot(run.bindingId, revision)],
      [nextRevision, configSnapshot(run.bindingId, nextRevision, undefined, "changed")],
    ]);
    result.config.loadConfig = async requestedRevision => {
      const snapshot = snapshots.get(requestedRevision);
      if (!snapshot) throw new Error(`Missing test revision ${requestedRevision}.`);
      return snapshot;
    };
    const control = new RunControl(database.store, result.config, { get: () => result.provider });
    return { control, attempt, run, nextRevision, provider: result.provider, ref: result.event.workItem.ref };
  }

  it("reports the original cancellation alongside an unconfirmed runner stop after recovery", async () => {
    const { run } = await prepareGuardedRun();
    await database.pool.query("UPDATE autoworker.jobs SET runner_started_at = clock_timestamp() WHERE id = $1", [run.id]);
    const { job } = await cancelJob(database.store, run.id);
    await database.store.reconcileRun(run.id, async () => "failed");

    expect((await getJob(database.store, run.id)).job).toMatchObject({
      state: "needs_attention",
      reasonCode: "RUNNER_STOP_UNCONFIRMED",
      cancelReasonCode: "MANUAL_CANCEL",
      cancelRequestedAt: job.cancelRequestedAt,
    });
  });

  it("revokes the generation when manual cancellation wins during a negative live read", async () => {
    const { control, attempt, run, provider, ref } = await prepareGuardedRun();
    const sibling = await addWaitingSibling(run.id);
    let cancelledAt: Date | null = null;
    provider.loadWorkItem = async () => {
      cancelledAt = (await cancelJob(database.store, run.id)).job.cancelRequestedAt;
      return issue({ ref, labels: [] });
    };
    const preflight = vi.fn(async () => {});
    const begin = vi.fn(async () => "submitted");
    const dispatch = control.guardedDispatch({ ...attempt, effect: "repository" }, preflight);

    await expect(dispatch(begin)).rejects.toMatchObject({ code: "RUN_CANCELLED" });
    expect(preflight).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(await database.store.getJob(run.id)).toMatchObject({
      state: "cancel_requested", reasonCode: "MANUAL_CANCEL", cancelRequestedAt: cancelledAt,
    });
    expect(await database.store.getJob(sibling.id)).toMatchObject({
      state: "cancelled", reasonCode: "APPROVAL_NOT_LIVE", cancelReasonCode: "APPROVAL_NOT_LIVE",
    });
    await expect(database.transaction(tx => database.store.getApproval(run.approvalId, tx))).resolves.toBeNull();
  });

  it("revokes the observed approval even if a compatible revision activates during the live read", async () => {
    const { control, attempt, run, nextRevision, provider, ref } = await prepareGuardedRun();
    provider.loadWorkItem = async () => {
      await setActiveRevision(nextRevision);
      return issue({ ref, labels: [] });
    };
    const preflight = vi.fn(async () => {});
    const begin = vi.fn(async () => "submitted");
    const dispatch = control.guardedDispatch({ ...attempt, effect: "repository" }, preflight);

    await expect(dispatch(begin)).rejects.toMatchObject({ code: "APPROVAL_REVOKED" });
    expect(preflight).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(await database.store.getJob(run.id)).toMatchObject({
      state: "cancel_requested", reasonCode: "APPROVAL_NOT_LIVE",
    });
    await expect(database.transaction(tx => database.store.getApproval(run.approvalId, tx))).resolves.toBeNull();
  });

  it("rejects a compatible active-revision move made during preflight", async () => {
    const { control, attempt, nextRevision } = await prepareGuardedRun();
    const preflightStarted = Promise.withResolvers<void>();
    const releasePreflight = Promise.withResolvers<void>();
    const begin = vi.fn(async () => "submitted");
    const pending = control.guardedDispatch({ ...attempt, effect: "repository" }, async () => {
      preflightStarted.resolve();
      await releasePreflight.promise;
    })(begin);
    await preflightStarted.promise;
    const changed = await database.store.compareAndSetActiveRevision(revision, nextRevision);
    expect(changed).toBe(true);
    releasePreflight.resolve();

    await expect(pending).rejects.toMatchObject({ code: "ACTIVE_REVISION_MOVED" });
    expect(begin).not.toHaveBeenCalled();
  });

  it("does not enter the callback when the queue claim is lost during preflight", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    const preflightStarted = Promise.withResolvers<void>();
    const releasePreflight = Promise.withResolvers<void>();
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {
        await releasePreflight.promise;
        throw new Error("queue claim lost");
      },
    };
    const control = new RunControl(database.store, result.config, { get: () => result.provider });
    const begin = vi.fn(async () => "submitted");
    const pending = control.guardedDispatch({ ...attempt, effect: "repository" }, async () => {
      preflightStarted.resolve();
      await releasePreflight.promise;
    })(begin);
    await preflightStarted.promise;
    releasePreflight.resolve();

    await expect(pending).rejects.toThrow("queue claim lost");
    expect(begin).not.toHaveBeenCalled();
  });

  it("does not let a delayed generation-one read revoke generation two", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const readStarted = Promise.withResolvers<void>();
    const delayedRead = Promise.withResolvers<Awaited<ReturnType<FakeProvider["loadWorkItem"]>>>();
    result.provider.loadWorkItem = async () => {
      readStarted.resolve();
      return delayedRead.promise;
    };
    const control = new RunControl(database.store, result.config, { get: () => result.provider });
    const begin = vi.fn(async () => "sent");
    const preflight = vi.fn(async () => {});
    const oldGenerationGuard = control.guardedDispatch({ ...attempt, effect: "repository" }, preflight)(begin);
    await readStarted.promise;

    const withdrawal = {
      ...result.event,
      type: "work_item.updated" as const,
      occurredAt: new Date(start.getTime() + 5_000).toISOString(),
      workItem: { ...result.event.workItem, labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsAdded: [],
      labelsRemoved: ["agent:ready"],
    };
    const implementation = resolveConfig(configSnapshot(result.bindingId, revision))
      .bindings.get(result.bindingId);
    if (!implementation) throw new Error("The implementation binding is missing.");
    await database.transaction(tx => revokeFromAuthenticatedEvent(
      tx, withdrawal, resolveConfig(configSnapshot(result.bindingId, revision)),
    ));
    result.provider.setIssueLabels(result.event.workItem.ref, ["agent:ready"]);
    const scope = approvalScope(implementation, result.event.workItem.ref.iid);
    const nextApprovalId = await database.transaction(async tx => {
      await lockApprovalItem(tx, scope);
      return grantApproval(tx, scope, revision, new Date(start.getTime() + 10_000).toISOString());
    });
    if (!nextApprovalId) throw new Error("The second approval generation was not created.");

    delayedRead.resolve(issue({ ref: result.event.workItem.ref, labels: [] }));
    await expect(oldGenerationGuard).rejects.toMatchObject({ code: "RUN_CANCELLED" });
    expect(preflight).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(nextApprovalId).not.toBe(run.approvalId);
    await expect(database.transaction(tx => database.store.getApproval(nextApprovalId, tx)))
      .resolves.not.toBeNull();
    const state = await database.pool.query<{ state: string; reasonCode: string }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1',
      [run.id],
    );
    expect(state.rows[0]).toMatchObject({ state: "cancel_requested", reasonCode: "APPROVAL_LABEL_REMOVED" });
  });

  it("keeps an unavailable live approval read fail-closed without revoking evidence", async () => {
    const result = await schedule({});
    const run = result.persisted[0];
    if (!run) throw new Error("The approved run was not persisted.");
    await database.pool.query("UPDATE autoworker.jobs SET not_before = clock_timestamp() WHERE id = $1", [run.id]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, run.id));
    if (!attemptId) throw new Error("The approved run could not be claimed.");
    const attempt: AttemptRef = {
      jobId: run.id,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    result.provider.loadWorkItem = async () => { throw new Error("provider unavailable"); };
    const control = new RunControl(database.store, result.config, { get: () => result.provider });

    const begin = vi.fn(async () => "sent");
    await expect(control.guardedDispatch({ ...attempt, effect: "repository" })(begin))
      .rejects.toMatchObject({ code: "APPROVAL_CHECK_UNAVAILABLE" });
    expect(begin).not.toHaveBeenCalled();
    await expect(database.transaction(tx => database.store.getApproval(run.approvalId!, tx)))
      .resolves.not.toBeNull();
    const state = await database.pool.query<{ state: string; reasonCode: string | null }>(
      'SELECT state, reason_code AS "reasonCode" FROM autoworker.jobs WHERE id = $1',
      [run.id],
    );
    expect(state.rows[0]).toEqual({ state: "running", reasonCode: null });
  });

  it("does not perform an approval read for an independent reply", async () => {
    const bindingId = `reply-${randomUUID()}`;
    ownedBindingIds.add(bindingId);
    const snapshot = configSnapshot(bindingId, revision);
    snapshot.files.set(
      "workflows/implement.yaml",
      snapshot.files.get("workflows/implement.yaml")!
        .replace("work_item.created, work_item.updated", "work_item.comment.created")
        .replace("type: implement", "type: reply"),
    );
    snapshot.files.set(
      "profiles/pilot.yaml",
      snapshot.files.get("profiles/pilot.yaml")!.replace("permittedActions: [implement]", "permittedActions: [reply]"),
    );
    const config = new ConfigRepository(".");
    config.loadConfig = async requestedRevision => {
      if (requestedRevision !== revision) throw new Error(`Missing test revision ${requestedRevision}.`);
      return snapshot;
    };
    await setActiveRevision(revision);
    const jobId = randomUUID();
    await database.pool.query(`
      INSERT INTO autoworker.jobs
        (id, config_revision, binding_id, work_item_source_id, work_item_project_key,
         work_item_iid, repository_source_id, repository_key, review_iid, comment_subject, note_id, action, not_before)
      VALUES ($1, $2, $3, $4, $5, 771, $4, $5, 773, 'work_item', 772, 'reply', clock_timestamp())
    `, [jobId, revision, bindingId, source.id, repositoryKey(source)]);
    const attemptId = await database.transaction(tx => database.store.claimRun(tx, jobId));
    if (!attemptId) throw new Error("The independent reply job could not be claimed.");
    const attempt: AttemptRef = {
      jobId,
      attemptId,
      signal: new AbortController().signal,
      transaction: action => database.transaction(action),
      settlementTransaction: action => database.transaction(action),
      assertQueueClaim: async () => {},
    };
    const provider = new FakeProvider();
    const loadWorkItem = vi.spyOn(provider, "loadWorkItem");
    const control = new RunControl(database.store, config, { get: () => provider });

    const checkClaim = vi.fn(async () => {});
    const send = control.guardedDispatch({ ...attempt, effect: "reply", assertQueueClaim: checkClaim });
    await expect(send(async () => "reply sent"))
      .resolves.toBe("reply sent");
    expect(checkClaim).toHaveBeenCalledOnce();
    await database.pool.query(
      "UPDATE autoworker.jobs SET note_id = NULL, comment_subject = NULL WHERE id = $1", [jobId],
    );
    const begin = vi.fn(async () => "sent");
    await expect(send(begin)).rejects.toMatchObject({ code: "ACTION_NOT_PERMITTED" });
    expect(begin).not.toHaveBeenCalled();
    expect(loadWorkItem).not.toHaveBeenCalled();
  });
});
