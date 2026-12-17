import { beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryKey } from "../../src/config/resolve.js";
import type { ConfigRepository, ConfigSnapshot } from "../../src/config/revisions.js";
import type { EventFilter, SourceConfig, WorkflowConfig } from "../../src/config/schema.js";
import type { InboxDelivery, RuntimeTransaction } from "../../src/db/store.js";
import type { NormalizedEvent } from "../../src/providers/contracts.js";
import { GitLabAdapter } from "../../src/providers/gitlab/adapter.js";
import type { ResolvedBinding, ResolvedConfig } from "../../src/config/resolve.js";
import { simulate } from "../../src/cli/simulate.js";
import { createEventHandler } from "../../src/workflows/events.js";
import { approvalScope, findApproval, grantApproval, revokeFromAuthenticatedEvent } from "../../src/workflows/approval.js";
import { routeEvent } from "../../src/workflows/route.js";
import { FakeProvider } from "../support/fake-provider.js";
import { resolvedConfig } from "../support/fixtures.js";

const routingMocks = vi.hoisted(() => ({
  createProviderRegistry: vi.fn(),
  loadAcceptedEvent: vi.fn(),
  readEventFile: vi.fn(),
  readSnapshot: vi.fn(),
  resolveConfig: vi.fn(),
}));

vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: routingMocks.resolveConfig };
});

vi.mock("../../src/cli/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/cli/config.js")>();
  return { ...actual, readSnapshot: routingMocks.readSnapshot };
});

vi.mock("../../src/providers/registry.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/providers/registry.js")>();
  return { ...actual, createProviderRegistry: routingMocks.createProviderRegistry };
});

vi.mock("../../src/webhooks/accept.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/webhooks/accept.js")>();
  return { ...actual, loadAcceptedEvent: routingMocks.loadAcceptedEvent };
});

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: routingMocks.readEventFile };
});

const revision = "a".repeat(40);
const source: SourceConfig = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  projectId: 5,
  webhookSecretRef: "WEBHOOK_SECRET",
  webhookVerification: "legacy-secret",
  botTokenRef: "GITLAB_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
};

const membershipFilter: EventFilter = {
  path: "/workItem/labels",
  op: "contains",
  value: "agent:ready",
};

type IssueEvent = Extract<NormalizedEvent, { changes: unknown }>;
type IssueEventOverrides = Omit<Partial<IssueEvent>, "workItem"> & {
  workItem?: Partial<IssueEvent["workItem"]>;
};

function makeBinding(
  id = "implementation",
  options: {
    enabled?: boolean;
    filters?: EventFilter[];
    priority?: number;
    repository?: SourceConfig;
  } = {},
): ResolvedBinding {
  const repository = options.repository ?? source;
  const workflow: WorkflowConfig = {
    id,
    events: ["work_item.created", "work_item.updated"],
    filters: options.filters ?? [membershipFilter],
    priority: options.priority ?? 100,
    profile: "pilot",
    slots: { workItems: source.id, repository: repository.id },
    approval: { label: "agent:ready" },
    action: { type: "implement" },
  };
  return {
    revision,
    binding: {
      id,
      workflow: workflow.id,
      slots: { workItems: source.id, repository: repository.id },
    },
    enabled: options.enabled ?? true,
    workflow,
    profile: {
      id: "pilot",
      model: "openai/test-model",
      instructions: "Use the supplied task context.",
      permittedActions: ["implement"],
    },
    workItems: source,
    repository,
    repositoryKey: repositoryKey(repository),
    approvalWaitSeconds: 30,
  };
}

function makeConfig(...bindings: ResolvedBinding[]): ResolvedConfig {
  return resolvedConfig(bindings, { revision });
}

function issueEvent(
  type: IssueEvent["type"] = "work_item.updated",
  overrides: IssueEventOverrides = {},
): IssueEvent {
  const base: IssueEvent = {
    sourceId: source.id,
    projectId: source.projectId,
    actor: { sourceId: source.id, userId: 17, username: "authorized-user" },
    raw: {},
    system: false,
    type,
    workItem: {
      ref: { sourceId: source.id, projectId: source.projectId, kind: "work_item", iid: 11 },
      state: "open",
      labels: ["agent:ready"],
      title: "Work item",
      description: "",
    },
    changes: {},
    labelsAdded: [],
    labelsRemoved: [],
  };
  return {
    ...base,
    ...overrides,
    workItem: { ...base.workItem, ...overrides.workItem },
  };
}

const delivery = {
  id: "delivery-id",
  sourceId: source.id,
  providerDeliveryId: "provider-delivery-id",
  configRevision: revision,
  receivedAt: new Date("2026-12-01T10:00:00Z"),
  eventType: "work_item.updated",
  state: "pending",
  rawPayload: Buffer.from("{}"),
} as InboxDelivery & { rawPayload: Buffer };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("work-item routing", () => {
  it.each([
    {
      added: "agent:ready", previous: "priority:high",
      expected: {
        kind: "matched", binding: { binding: { id: "implementation" } },
        action: { type: "implement" }, grantsApproval: true,
      },
    },
    {
      added: "priority:high", previous: "agent:ready",
      expected: { kind: "ignored", reasonCode: "NO_MATCHING_RULE" },
    },
  ])("routes the same workflow through GitLab and the fake provider when adding $added", ({ added, previous, expected }) => {
    const config = makeConfig(makeBinding());
    const labels = ["agent:ready", "priority:high"];
    const gitlab = new GitLabAdapter().normalizeEvent(source, {
      object_kind: "issue", project_id: source.projectId, user: { id: 17 },
      object_attributes: { action: "update", iid: 11, state: "opened", title: "Work item" },
      changes: { labels: { previous: [{ title: previous }], current: labels.map(title => ({ title })) } },
    });
    const fake = new FakeProvider();
    fake.setNormalization("label-update", {
      kind: "event",
      event: issueEvent("work_item.updated", { workItem: { labels }, labelsAdded: [added] }),
    });
    const simulated = fake.normalizeEvent(source, { fakeCase: "label-update" });
    if (gitlab.kind !== "event" || simulated.kind !== "event") throw new Error("Expected two normalized issue events.");

    const decision = routeEvent(config, gitlab.event);
    expect(decision).toMatchObject(expected);
    expect(routeEvent(config, simulated.event)).toEqual(decision);
  });

  it("routes an authorized creation that already has the approval label", () => {
    const binding = makeBinding();
    const result = routeEvent(makeConfig(binding), issueEvent("work_item.created"));

    expect(result).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "implementation" } },
      grantsApproval: true,
    });
  });

  it("routes an authorized initial approval-label addition", () => {
    const binding = makeBinding();
    const result = routeEvent(makeConfig(binding), issueEvent("work_item.updated", {
      changes: { labels: { previous: [], current: ["agent:ready"] } },
      labelsAdded: ["agent:ready"],
    }));

    expect(result).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "implementation" } },
      grantsApproval: true,
    });
  });

  it.each([
    ["unrelated label addition", issueEvent("work_item.updated", {
      workItem: { labels: ["agent:ready", "priority:high"] },
      changes: { labels: { previous: ["agent:ready"], current: ["agent:ready", "priority:high"] } },
      labelsAdded: ["priority:high"],
    })],
    ["unrelated label removal", issueEvent("work_item.updated", {
      changes: { labels: { previous: ["agent:ready", "priority:high"], current: ["agent:ready"] } },
      labelsRemoved: ["priority:high"],
    })],
    ["issue reorder", issueEvent("work_item.updated", {
      changes: { relative_position: { previous: 10, current: 20 } },
    })],
    ["unrelated description edit", issueEvent("work_item.updated", {
      workItem: { description: "Edited description" },
      changes: { description: { previous: "Original description", current: "Edited description" } },
    })],
  ] as const)("ignores %s without enqueueing a run or creating an approval", async (_label, event) => {
    const binding = makeBinding();
    const config = makeConfig(binding);
    const decision = routeEvent(config, event);
    expect(decision).toEqual({ kind: "ignored", reasonCode: "NO_MATCHING_RULE" });

    routingMocks.loadAcceptedEvent.mockResolvedValue({
      config,
      normalization: { kind: "event", event },
    });
    const tx = { executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction;
    const providers = { get: vi.fn() };
    const store = {
      getActiveRevision: vi.fn(),
      insertJob: vi.fn(),
    };
    const queue = { enqueueRun: vi.fn() };
    const handler = createEventHandler({
      config: {} as ConfigRepository,
      providers: providers as never,
      store: store as never,
      queue: queue as never,
    });

    await expect(handler(tx, delivery, new AbortController().signal))
      .resolves.toEqual({ state: "ignored", reasonCode: "NO_MATCHING_RULE" });
    expect(tx.executeSql).not.toHaveBeenCalled();
    expect(store.getActiveRevision).not.toHaveBeenCalled();
    expect(store.insertJob).not.toHaveBeenCalled();
    expect(queue.enqueueRun).not.toHaveBeenCalled();
    expect(providers.get).not.toHaveBeenCalled();
  });

  it("allows only the explicitly configured label addition filter to trigger", () => {
    const addedFilter: EventFilter = {
      path: "/workItem/labels",
      op: "added",
      value: "priority:high",
    };
    const binding = makeBinding("priority", { filters: [addedFilter] });
    const config = makeConfig(binding);
    const matching = issueEvent("work_item.updated", {
      workItem: { labels: ["agent:ready", "priority:high"] },
      changes: { labels: { previous: ["agent:ready"], current: ["agent:ready", "priority:high"] } },
      labelsAdded: ["priority:high"],
    });
    const differentLabel = issueEvent("work_item.updated", {
      workItem: { labels: ["agent:ready", "priority:low"] },
      changes: { labels: { previous: ["agent:ready"], current: ["agent:ready", "priority:low"] } },
      labelsAdded: ["priority:low"],
    });

    expect(routeEvent(config, matching)).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "priority" } },
      grantsApproval: false,
    });
    expect(routeEvent(config, differentLabel)).toEqual({
      kind: "ignored",
      reasonCode: "NO_MATCHING_RULE",
    });
  });

  it.each(["title", "description"] as const)("preserves an explicitly configured %s-change trigger with approval membership", field => {
    const changeFilter: EventFilter = { path: `/changes/${field}`, op: "exists" };
    const binding = makeBinding("relevant-edit", { filters: [membershipFilter, changeFilter] });
    const changed = issueEvent("work_item.updated", {
      workItem: { [field]: `Changed ${field}` },
      changes: { [field]: { previous: `Original ${field}`, current: `Changed ${field}` } },
    });

    expect(routeEvent(makeConfig(binding), changed)).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "relevant-edit" } },
      grantsApproval: false,
    });
  });

  it("requires a real description delta, authorized actor and matching filters on an opted-in binding", () => {
    const binding = makeBinding("owner", {
      filters: [{ path: "/workItem/labels", op: "contains", value: "pilot" }],
    });
    binding.binding.onDescriptionChange = true;
    const config = makeConfig(binding);
    const edit = issueEvent("work_item.updated", {
      workItem: { labels: ["pilot", "agent:ready"], description: "New" },
      changes: { description: { previous: "Old", current: "New" } },
    });
    expect(routeEvent(config, edit)).toMatchObject({ kind: "matched", grantsApproval: false });
    for (const changes of [
      { title: { previous: "Old", current: "New" } },
      { description: { previous: "New", current: "New" } },
      { description: { current: "New" } },
      { description: { previous: null, current: "" } },
    ]) {
      expect(routeEvent(config, { ...edit, changes })).toMatchObject({ kind: "ignored" });
    }
    for (const labels of [["agent:ready"], ["pilot"]]) {
      expect(routeEvent(config, { ...edit, workItem: { ...edit.workItem, labels } })).toMatchObject({ kind: "ignored" });
    }
    expect(routeEvent(config, { ...edit, actor: { ...edit.actor, userId: 18 } }))
      .toMatchObject({ kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });
  });

  it.each([
    { scenario: "reuses the owner's grant", approval: true, owner: "implementation", reason: null },
    { scenario: "cannot replace a revoked grant", approval: false, owner: "implementation", reason: "NO_ACTIVE_APPROVAL" },
    { scenario: "cannot start without approval", approval: false, owner: null, reason: "NO_ACTIVE_APPROVAL" },
    { scenario: "requires the live label", approval: true, owner: "implementation", withdrawn: true, reason: "APPROVAL_NOT_LIVE" },
    { scenario: "does not reuse a pending push's grant", approval: true, owner: null, pending: true,
      reason: "PENDING_BRANCH_REQUIRES_REAPPROVAL" },
    { scenario: "rejects a competing edit binding", approval: true, owner: "implementation", competing: true,
      reason: "IMPLEMENTATION_BINDING_MISMATCH" },
    { scenario: "rejects a competing binding even with simultaneous label addition", approval: false,
      owner: "implementation", competing: true, added: true, reason: "IMPLEMENTATION_BINDING_MISMATCH" },
    { scenario: "with a simultaneous label addition grants approval once", approval: false, owner: null,
      added: true, reason: null },
    { scenario: "still supports a standalone legacy filter", approval: false, owner: null, competing: true, reason: null },
  ])("a description edit $scenario", async ({ approval, owner, competing, pending, withdrawn, added, reason }) => {
    const changeFilter: EventFilter = { path: "/changes/description", op: "exists" };
    const binding = makeBinding();
    binding.binding.onDescriptionChange = true;
    const other = makeBinding("description-edit", { filters: [membershipFilter, changeFilter], priority: 101 });
    const config = competing ? makeConfig(binding, other) : makeConfig(binding);
    const event = issueEvent("work_item.updated", {
      workItem: { description: "Changed description" },
      changes: { description: { previous: "Original description", current: "Changed description" } },
      labelsAdded: added ? ["agent:ready"] : [],
    });
    routingMocks.loadAcceptedEvent.mockResolvedValue({
      config,
      normalization: { kind: "event", event },
    });
    const tx = {
      executeSql: vi.fn(async (sql: string) => {
        if (sql.includes("clock_timestamp()::text AS")) {
          return { rows: [{ observedAt: "2026-12-01T10:02:00.000Z" }] };
        }
        if (sql.includes("SELECT 1 FROM autoworker.deliveries")) return { rows: [{}] };
        if (sql.includes("FROM autoworker.work_links")) {
          return { rows: owner ? [{ implementationBindingId: owner, workItemSourceId: source.id }] : [] };
        }
        if (sql.includes("FROM autoworker.pending_bot_branches") && pending) {
          return { rows: [{
            implementationBindingId: "implementation", workItemSourceId: source.id, workItemIid: "11",
            confirmedApprovalId: "active-approval",
          }] };
        }
        if (sql.includes("SELECT id FROM autoworker.approval_generations")) {
          return { rows: approval ? [{ id: "active-approval" }] : [] };
        }
        return { rows: [] };
      }),
    } as unknown as RuntimeTransaction;
    const workItem = { ...event.workItem, labels: withdrawn ? [] : event.workItem.labels };
    const providers = {
      get: vi.fn(() => ({ loadWorkItem: vi.fn(async () => workItem) })),
    };
    const store = {
      getActiveRevision: vi.fn(async () => revision),
      insertJob: vi.fn(async () => ({ id: "job-id" })),
    };
    const queue = { enqueueRun: vi.fn(async () => undefined) };
    const handler = createEventHandler({
      config: {} as ConfigRepository,
      providers: providers as never,
      store: store as never,
      queue: queue as never,
      now: () => new Date("2026-12-01T10:02:00Z"),
    });

    const outcome = await handler(tx, delivery, new AbortController().signal);
    if (reason) {
      expect(outcome).toEqual({ state: "ignored", reasonCode: reason });
      expect(store.insertJob).not.toHaveBeenCalled();
      expect(queue.enqueueRun).not.toHaveBeenCalled();
      return;
    }
    expect(outcome).toEqual({ state: "processed" });
    expect(store.insertJob).toHaveBeenCalledOnce();
    expect(queue.enqueueRun).toHaveBeenCalledOnce();
    expect(store.insertJob).toHaveBeenCalledWith(
      tx,
      delivery.id,
      expect.objectContaining({
        action: "implement", bindingId: competing ? "description-edit" : "implementation",
        approvalId: approval ? "active-approval" : expect.any(String),
        notBefore: new Date("2026-12-01T10:02:30Z"),
      }),
    );
  });

  it("does not grant a stale approval-label addition when the live item no longer has the label", async () => {
    const binding = makeBinding();
    const config = makeConfig(binding);
    const event = issueEvent("work_item.updated", {
      workItem: { labels: ["agent:ready"] },
      changes: { labels: { previous: [], current: ["agent:ready"] } },
      labelsAdded: ["agent:ready"],
      occurredAt: "2026-12-01T10:01:00Z",
    });
    routingMocks.loadAcceptedEvent.mockResolvedValue({
      config,
      normalization: { kind: "event", event },
    });
    const executeSql = vi.fn(async (sql: string) => {
      if (sql.includes("clock_timestamp()::text AS")) {
        return { rows: [{ observedAt: "2026-12-01T10:02:00.000Z" }] };
      }
      if (sql.includes("SELECT 1 FROM autoworker.deliveries d")) return { rows: [{}] };
      return { rows: [] };
    });
    const tx = {
      executeSql,
    } as unknown as RuntimeTransaction;
    const provider = {
      loadWorkItem: vi.fn(async () => ({
        ref: event.workItem.ref,
        state: "open" as const,
        labels: [],
        title: "Work item",
        description: "",
      })),
    };
    const store = {
      getActiveRevision: vi.fn(async () => revision),
      insertJob: vi.fn(),
    };
    const queue = { enqueueRun: vi.fn() };
    const handler = createEventHandler({
      config: {} as ConfigRepository,
      providers: { get: vi.fn(() => provider) } as never,
      store: store as never,
      queue: queue as never,
    });

    await expect(handler(tx, delivery, new AbortController().signal))
      .resolves.toEqual({ state: "ignored", reasonCode: "APPROVAL_NOT_LIVE" });

    expect(provider.loadWorkItem).toHaveBeenCalledOnce();
    expect(store.insertJob).not.toHaveBeenCalled();
    expect(queue.enqueueRun).not.toHaveBeenCalled();
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("INSERT INTO autoworker.approval_withdrawals")))
      .toBe(true);
  });

  it("does not admit an unauthorized actor", async () => {
    const binding = makeBinding();
    const event = issueEvent("work_item.created", {
      actor: { sourceId: source.id, userId: 18 },
    });
    const config = makeConfig(binding);
    expect(routeEvent(config, event)).toEqual({ kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });

    routingMocks.loadAcceptedEvent.mockResolvedValue({
      config,
      normalization: { kind: "event", event },
    });
    const tx = { executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction;
    const store = { getActiveRevision: vi.fn(), insertJob: vi.fn() };
    const queue = { enqueueRun: vi.fn() };
    const handler = createEventHandler({
      config: {} as ConfigRepository,
      providers: { get: vi.fn() } as never,
      store: store as never,
      queue: queue as never,
    });

    await expect(handler(tx, delivery, new AbortController().signal))
      .resolves.toEqual({ state: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });
    expect(tx.executeSql).not.toHaveBeenCalled();
    expect(store.insertJob).not.toHaveBeenCalled();
    expect(queue.enqueueRun).not.toHaveBeenCalled();
  });

  it.each([
    ["the configured bot", issueEvent("work_item.created", {
      actor: { sourceId: source.id, userId: source.policy.botUserId },
    })],
    ["a system event", issueEvent("work_item.created", { system: true })],
  ] as const)("excludes %s before rule selection", (_label, event) => {
    expect(routeEvent(makeConfig(makeBinding()), event))
      .toEqual({ kind: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });
  });

  it("does not select a disabled binding", () => {
    const binding = makeBinding("disabled", { enabled: false });
    expect(routeEvent(makeConfig(binding), issueEvent("work_item.created")))
      .toEqual({ kind: "ignored", reasonCode: "NO_MATCHING_RULE" });
  });

  it("revokes existing jobs on withdrawal and grants a distinct generation on reapproval", async () => {
    const binding = makeBinding();
    const config = makeConfig(binding);
    const scope = approvalScope(binding, 11);
    const statements: string[] = [];
    let activeApprovalId: string | undefined;
    const tx = {
      async executeSql(sql: string, values?: unknown[]) {
        statements.push(sql);
        if (sql.includes("SELECT $5::timestamptz > grant_occurred_at AS newer")) {
          return { rows: activeApprovalId ? [{ newer: false }] : [] };
        }
        if (sql.includes("UPDATE autoworker.approval_generations")) {
          activeApprovalId = undefined;
        }
        if (sql.includes("INSERT INTO autoworker.approval_generations")) {
          activeApprovalId = String(values?.[0]);
          return { rows: [] };
        }
        if (sql.includes("SELECT id FROM autoworker.approval_generations")) {
          return { rows: activeApprovalId ? [{ id: activeApprovalId }] : [] };
        }
        return { rows: [] };
      },
    } as unknown as RuntimeTransaction;

    const originalApprovalId = await grantApproval(tx, scope, revision, "2026-12-01T10:00:00Z");
    const withdrawal = issueEvent("work_item.updated", {
      workItem: { labels: [] },
      changes: { labels: { previous: ["agent:ready"], current: [] } },
      labelsRemoved: ["agent:ready"],
    });
    await revokeFromAuthenticatedEvent(tx, withdrawal, config);
    const reapprovalId = await grantApproval(tx, scope, revision, "2026-12-01T10:01:00Z");

    expect(originalApprovalId).toBeDefined();
    expect(reapprovalId).toBeDefined();
    expect(reapprovalId).not.toBe(originalApprovalId);
    await expect(findApproval(tx, scope)).resolves.toBe(reapprovalId);
    expect(statements.some(sql => sql.includes("UPDATE autoworker.jobs"))).toBe(true);
    expect(statements.filter(sql => sql.includes("INSERT INTO autoworker.approval_generations"))).toHaveLength(2);
    expect(statements.some(sql => sql.includes("COALESCE(MAX(generation), 0) + 1"))).toBe(true);
  });

  it("uses the same route decision for live routing and offline simulation", async () => {
    const binding = makeBinding();
    const config = makeConfig(binding);
    const event = issueEvent("work_item.updated", {
      workItem: { labels: ["agent:ready", "priority:high"] },
      changes: { labels: { previous: ["agent:ready"], current: ["agent:ready", "priority:high"] } },
      labelsAdded: ["priority:high"],
    });
    const liveDecision = routeEvent(config, event);
    routingMocks.resolveConfig.mockReturnValue(config);
    routingMocks.readSnapshot.mockResolvedValue({
      revision,
      files: new Map(),
      diagnostics: [],
    } satisfies ConfigSnapshot);
    routingMocks.readEventFile.mockResolvedValue(JSON.stringify({ object_kind: "issue" }));
    routingMocks.createProviderRegistry.mockReturnValue({
      get: vi.fn(() => ({ normalizeEvent: vi.fn(() => ({ kind: "event", event })) })),
    });

    const offline = await simulate({} as ConfigRepository, binding.binding.id, "event.json");

    expect(liveDecision).toEqual({ kind: "ignored", reasonCode: "NO_MATCHING_RULE" });
    expect(offline).toMatchObject({
      requestedBinding: { bindingId: binding.binding.id, matched: false },
      reasonCode: "NO_MATCHING_RULE",
      winner: null,
    });
  });

  it("chooses one deterministic winner by priority and binding ID", () => {
    const lowerId = makeBinding("alpha", { priority: 100 });
    const higherId = makeBinding("zeta", { priority: 100 });
    const higherPriority = makeBinding("priority", { priority: 101 });
    const event = issueEvent("work_item.created");

    expect(routeEvent(makeConfig(higherId, lowerId), event)).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "alpha" } },
    });
    expect(routeEvent(makeConfig(lowerId, higherId, higherPriority), event)).toMatchObject({
      kind: "matched",
      binding: { binding: { id: "priority" } },
    });
  });

  it("preserves the selected repository target independently from the issue source", () => {
    const target: SourceConfig = {
      ...source,
      id: "target",
      baseUrl: "https://gitlab-target.example.com",
      projectId: 99,
    };
    const binding = makeBinding("targeted", { repository: target });
    const decision = routeEvent(makeConfig(binding), issueEvent("work_item.created"));

    expect(decision).toMatchObject({
      kind: "matched",
      binding: {
        workItems: { id: source.id, projectId: source.projectId },
        repository: { id: target.id, projectId: target.projectId },
      },
    });
  });
});
