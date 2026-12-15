import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigRepository, type ConfigSnapshot } from "../../src/config/revisions.js";
import { EVENT_QUEUE, RuntimeQueue } from "../../src/queue/pg-boss.js";
import { DeliveryAcceptor } from "../../src/webhooks/accept.js";
import type { NormalizedEvent } from "../../src/providers/contracts.js";
import { describeDatabase, openIsolatedTestDatabase, type IsolatedTestDatabase } from "../support/database.js";
import { FakeProvider } from "../support/fake-provider.js";
import { normalizedEvent, revision, source } from "../support/fixtures.js";
import type { RuntimeTransaction } from "../../src/db/store.js";

const configSnapshot: ConfigSnapshot = {
  revision,
  diagnostics: [],
  files: new Map([
    ["autoworker.yaml", "schemaVersion: 1\nrunner:\n  transport: acp-stdio\n  command: npx\n  args: [--yes, --package=@opencode/cli@2.5.1, --, opencode, acp]\n"],
    ["sources/gitlab.yaml", [
      `id: ${source.id}`, `provider: ${source.provider}`, `baseUrl: ${source.baseUrl}`, `projectId: ${source.projectId}`,
      `webhookSecretRef: ${source.webhookSecretRef}`, `webhookVerification: ${source.webhookVerification}`,
      `botTokenRef: ${source.botTokenRef}`, "policy:", `  botUserId: ${source.policy.botUserId}`,
      `  authorizedActorIds: [${source.policy.authorizedActorIds.join(", ")}]`,
    ].join("\n")],
    ["profiles/pilot.yaml", "id: pilot\nmodel: openai/test-model\ninstructions: Use task context.\npermittedActions: [implement]\n"],
    ["workflows/implement.yaml", [
      "id: implement", "events: [work_item.created, work_item.updated]", "priority: 100", "profile: pilot",
      "slots:", "  workItems: issues", "  repository: target", "approval:", "  label: agent:ready",
      "action:", "  type: implement",
    ].join("\n")],
    ["bindings/implement.yaml", "id: implement\nworkflow: implement\nslots:\n  issues: gitlab\n  target: gitlab\n"],
    ["skills/catalog.yaml", "skills: {}\n"],
    ["skills.lock.yaml", "skills: {}\n"],
  ]),
};

describeDatabase("PostgreSQL webhook ingress", () => {
  let database: IsolatedTestDatabase;
  let originalRevision: string | null = null;
  const deliveryIds: string[] = [];

  beforeAll(async () => {
    database = await openIsolatedTestDatabase("ingress");
    originalRevision = await database.store.getActiveRevision();
    await database.pool.query(`
      CREATE TABLE IF NOT EXISTS autoworker.test_event_jobs (
        delivery_id uuid PRIMARY KEY REFERENCES autoworker.deliveries(id) ON DELETE CASCADE
      )
    `);
    const active = await database.store.getActiveRevision();
    if (active !== revision && !await database.store.compareAndSetActiveRevision(active, revision)) {
      throw new Error("Could not activate the isolated test configuration.");
    }
  });

  afterAll(async () => {
    if (!database) return;
    try {
      await database.cleanup(async pool => {
        if (deliveryIds.length) {
          await pool.query("DELETE FROM autoworker.deliveries WHERE id = ANY($1::uuid[])", [deliveryIds]);
        }
      });
      await database.pool.query(
        "UPDATE autoworker.active_revision SET revision = $1 WHERE singleton",
        [originalRevision],
      );
    } finally {
      await database.close();
    }
  });

  function makeAcceptor(options: {
    provider: FakeProvider;
    failQueue?: boolean;
    secret?: string;
  }) {
    const config = new ConfigRepository(".");
    config.loadConfig = async () => configSnapshot;
    const queue = {
      enqueueEvent: async (tx: RuntimeTransaction, id: string) => {
        await tx.executeSql("INSERT INTO autoworker.test_event_jobs (delivery_id) VALUES ($1)", [id]);
        if (options.failQueue) throw new Error("injected queue insertion failure");
      },
    } as RuntimeQueue;
    return new DeliveryAcceptor({
      config,
      store: database.store,
      queue,
      providers: { get: () => options.provider },
      readWebhookSecret: () => options.secret ?? "fake-webhook-secret",
    });
  }

  function delivery(providerDeliveryId: string, projectId = source.projectId) {
    return {
      sourceId: source.id,
      headers: { "webhook-id": providerDeliveryId },
      body: Buffer.from(JSON.stringify({ project_id: projectId, fakeCase: "ready-event" })),
    };
  }

  function registerEvent(provider: FakeProvider, event: NormalizedEvent = normalizedEvent()): void {
    provider.setNormalization("ready-event", { kind: "event", event });
  }

  it("commits accepted delivery and queue row atomically, then deduplicates redelivery", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const acceptor = makeAcceptor({ provider });
    const providerDeliveryId = `ingress-${randomUUID()}`;
    const first = await acceptor.acceptDelivery(delivery(providerDeliveryId));
    expect(first.kind).toBe("accepted");
    if (first.kind !== "accepted") throw new Error("The ingress request was not accepted.");
    deliveryIds.push(first.deliveryId);

    const duplicate = await acceptor.acceptDelivery(delivery(providerDeliveryId));
    expect(duplicate).toEqual({ kind: "duplicate" });
    const rows = await database.pool.query<{ deliveries: string; queueRows: string }>(`
      SELECT
        (SELECT count(*)::text FROM autoworker.deliveries WHERE id = $1) AS deliveries,
        (SELECT count(*)::text FROM autoworker.test_event_jobs WHERE delivery_id = $1) AS "queueRows"
    `, [first.deliveryId]);
    expect(rows.rows[0]).toEqual({ deliveries: "1", queueRows: "1" });
  });

  it("rolls back both accepted delivery and queue row when queue insertion fails", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const deliveryId = `rollback-${randomUUID()}`;
    await expect(makeAcceptor({ provider, failQueue: true }).acceptDelivery(delivery(deliveryId)))
      .rejects.toThrow("injected queue insertion failure");
    const rows = await database.pool.query(`
      SELECT count(*)::text AS count FROM autoworker.deliveries
      WHERE source_id = $1 AND provider_delivery_id = $2
    `, [source.id, deliveryId]);
    expect(rows.rows[0].count).toBe("0");
  });

  it("rejects invalid authentication and wrong-project events without inbox or queue writes", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const invalidAuthId = `bad-auth-${randomUUID()}`;
    const wrongProjectId = `wrong-project-${randomUUID()}`;
    const invalidAuth = await makeAcceptor({ provider, secret: "not-the-test-secret" })
      .acceptDelivery(delivery(invalidAuthId));
    const wrongProject = await makeAcceptor({ provider })
      .acceptDelivery(delivery(wrongProjectId, source.projectId + 1));
    expect(invalidAuth).toMatchObject({ kind: "rejected", code: "INVALID_AUTH" });
    expect(wrongProject).toMatchObject({ kind: "rejected", code: "WRONG_PROJECT" });
    expect(provider.issueReads).toHaveLength(0);
    expect(provider.draftWrites).toHaveLength(0);
    const persisted = await database.pool.query<{ deliveries: string; queueRows: string }>(`
      SELECT
        (SELECT count(*)::text FROM autoworker.deliveries
         WHERE source_id = $1 AND provider_delivery_id = ANY($2::text[])) AS deliveries,
        (SELECT count(*)::text FROM autoworker.test_event_jobs q
         JOIN autoworker.deliveries d ON d.id = q.delivery_id
         WHERE d.source_id = $1 AND d.provider_delivery_id = ANY($2::text[])) AS "queueRows"
    `, [source.id, [invalidAuthId, wrongProjectId]]);
    expect(persisted.rows[0]).toEqual({ deliveries: "0", queueRows: "0" });
  });

  it("drops pending raw payload after terminal processing and does not retain ignored internal bodies", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const acceptor = makeAcceptor({ provider });
    const accepted = await acceptor.acceptDelivery(delivery(`terminal-${randomUUID()}`));
    if (accepted.kind !== "accepted") throw new Error("The terminal processing control was not accepted.");
    deliveryIds.push(accepted.deliveryId);
    await database.transaction(async tx => {
      const eventDelivery = await database.store.lockDelivery(tx, accepted.deliveryId);
      if (!eventDelivery) throw new Error("The accepted delivery disappeared.");
      await database.store.finishDelivery(tx, accepted.deliveryId, "processed");
    });
    const terminal = await database.pool.query(
      "SELECT state, raw_payload FROM autoworker.deliveries WHERE id = $1", [accepted.deliveryId],
    );
    expect(terminal.rows[0]).toEqual({ state: "processed", raw_payload: null });

    provider.setNormalization("ready-event", { kind: "ignored", reason: "INTERNAL_NOTE" });
    const ignored = await acceptor.acceptDelivery(delivery(`internal-${randomUUID()}`));
    expect(ignored.kind).toBe("ignored");
    if (ignored.kind !== "ignored") throw new Error("The internal note was not ignored at ingress.");
    deliveryIds.push(ignored.deliveryId);
    const privateDelivery = await database.pool.query(
      "SELECT state, raw_payload, reason_code FROM autoworker.deliveries WHERE id = $1", [ignored.deliveryId],
    );
    expect(privateDelivery.rows[0]).toEqual({ state: "ignored", raw_payload: null, reason_code: "INTERNAL_NOTE" });
  });

  it("keeps delivery identities independent across configured source IDs", async () => {
    const identity = `same-provider-id-${randomUUID()}`;
    const ids = await database.transaction(async tx => {
      const first = await database.store.insertDelivery(tx, {
        sourceId: "gitlab-one", providerDeliveryId: identity, configRevision: revision,
        eventType: "work_item.created", body: Buffer.from("{}"),
      });
      const second = await database.store.insertDelivery(tx, {
        sourceId: "gitlab-two", providerDeliveryId: identity, configRevision: revision,
        eventType: "work_item.created", body: Buffer.from("{}"),
      });
      return [first, second];
    });
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBeDefined();
    if (ids[0]) deliveryIds.push(ids[0]);
    if (ids[1]) deliveryIds.push(ids[1]);
  });

  it("reconciles an existing pending queue job without inserting a duplicate", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const accepted = await makeAcceptor({ provider }).acceptDelivery(delivery(`reconcile-${randomUUID()}`));
    if (accepted.kind !== "accepted") throw new Error("The reconciliation delivery was not accepted.");
    deliveryIds.push(accepted.deliveryId);

    const findJobs = vi.fn(async (_queue: string, options: { id: string }) => [{
      id: options.id,
      state: "created",
    }]);
    const boss = {
      getQueue: vi.fn(async () => ({ name: EVENT_QUEUE })),
      findJobs,
    };
    const reconciler = new RuntimeQueue(boss as never);

    await expect(reconciler.reconcilePendingEvents(database.store)).resolves.toMatchObject({ repaired: 0 });

    expect(findJobs).toHaveBeenCalledWith(
      EVENT_QUEUE,
      expect.objectContaining({ id: accepted.deliveryId, db: expect.anything() }),
    );
    const rows = await database.pool.query<{ deliveries: string; queueRows: string; state: string }>(`
      SELECT
        (SELECT count(*)::text FROM autoworker.deliveries WHERE id = $1) AS deliveries,
        (SELECT count(*)::text FROM autoworker.test_event_jobs WHERE delivery_id = $1) AS "queueRows",
        (SELECT state FROM autoworker.deliveries WHERE id = $1) AS state
    `, [accepted.deliveryId]);
    expect(rows.rows[0]).toEqual({ deliveries: "1", queueRows: "1", state: "pending" });
  });

  it("clears raw payload when a delivery is explicitly settled after exhausted retries", async () => {
    const provider = new FakeProvider();
    registerEvent(provider);
    const acceptor = makeAcceptor({ provider });
    const accepted = await acceptor.acceptDelivery(delivery(`failed-${randomUUID()}`));
    if (accepted.kind !== "accepted") throw new Error("The failed-delivery scenario was not accepted.");
    deliveryIds.push(accepted.deliveryId);
    await database.transaction(tx =>
      database.store.finishDelivery(tx, accepted.deliveryId, "failed", "EVENT_RETRIES_EXHAUSTED"));
    const row = await database.pool.query(
      "SELECT state, raw_payload, reason_code FROM autoworker.deliveries WHERE id = $1", [accepted.deliveryId],
    );
    expect(row.rows[0]).toEqual({ state: "failed", raw_payload: null, reason_code: "EVENT_RETRIES_EXHAUSTED" });
  });
});
