import { beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryKey } from "../../src/config/resolve.js";
import type { ResolvedBinding, ResolvedConfig } from "../../src/config/resolve.js";
import type { SourceConfig } from "../../src/config/schema.js";
import type { InboxDelivery, RuntimeTransaction } from "../../src/db/store.js";
import { botBranch } from "../../src/db/publication.js";
import type { NormalizedEvent, Review } from "../../src/providers/contracts.js";
import { enqueueReviewTask } from "../../src/workflows/review.js";

const approvalSpies = vi.hoisted(() => ({
  applyRevocation: vi.fn(),
  approvalScope: vi.fn((binding: ResolvedBinding, iid: number) => ({
    bindingId: binding.binding.id,
    workItemSourceId: binding.workItems.id,
    workItemProjectKey: binding.repositoryKey,
    workItemIid: iid,
    repositoryKey: binding.repositoryKey,
  })),
  beginApprovalObservation: vi.fn(async () => "2026-12-01T10:01:00Z"),
  bindingDeliveryIsCurrent: vi.fn(async () => true),
  deliveryIsCurrent: vi.fn(async () => true),
  findApproval: vi.fn(async () => "live-approval"),
  liveApproval: vi.fn(() => true),
  lockApprovalItem: vi.fn(async () => undefined),
}));

vi.mock("../../src/workflows/approval.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/workflows/approval.js")>();
  return { ...actual, ...approvalSpies };
});

const source = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  projectId: 5,
  webhookSecretRef: "WEBHOOK_SECRET",
  botTokenRef: "GITLAB_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
} as SourceConfig;

const sourceKey = repositoryKey(source);

const feedbackBinding = {
  revision: "revision",
  binding: { id: "feedback", workflow: "feedback", slots: { workItems: "gitlab", repository: "gitlab" } },
  enabled: true,
  workflow: {
    id: "feedback",
    action: { type: "handle_feedback" },
    approval: { label: "agent:ready" },
  },
  profile: { id: "profile" },
  workItems: source,
  repository: source,
  repositoryKey: sourceKey,
  approvalWaitSeconds: 30,
} as unknown as ResolvedBinding;

const implementationBinding = {
  ...feedbackBinding,
  binding: { ...feedbackBinding.binding, id: "implementation", workflow: "implementation" },
  workflow: {
    ...feedbackBinding.workflow,
    id: "implementation",
    action: { type: "implement" },
  },
} as unknown as ResolvedBinding;

const link = {
  branch: botBranch({ workItemProjectKey: sourceKey, workItemIid: 2 }),
  workItemSourceId: source.id,
  workItemProjectKey: sourceKey,
  workItemIid: 2,
  reviewIid: 13,
  implementationBindingId: implementationBinding.binding.id,
};

function commentEvent(body: string): Extract<NormalizedEvent, { comment: unknown }> {
  return {
    sourceId: source.id,
    projectId: source.projectId,
    actor: { sourceId: source.id, userId: 17, username: "authorized-user" },
    raw: {},
    occurredAt: "2026-12-01T10:00:00Z",
    system: false,
    type: "review.comment.created",
    review: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
    comment: { id: 81, body },
  };
}

function note(body: string, internal: boolean) {
  return {
    id: 81,
    author: { sourceId: source.id, userId: 17, username: "authorized-user" },
    body,
    system: false,
    internal,
    edited: false,
  };
}

function setup(eventBody: string, apiInternal: boolean) {
  const receiptWrites: string[] = [];
  const tx = {
    executeSql: vi.fn(async (sql: string) => {
      if (sql.includes("FROM autoworker.work_links")) return { rows: [link] };
      if (sql.includes("INSERT INTO autoworker.comment_receipts")) {
        receiptWrites.push(sql);
        return { rows: [{ note_id: 81 }] };
      }
      return { rows: [] };
    }),
  } as unknown as RuntimeTransaction;
  const review: Review = {
    ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
    state: "opened",
    author: { sourceId: source.id, userId: source.policy.botUserId },
    sourceProjectId: source.projectId,
    sourceBranch: link.branch,
    targetBranch: "main",
    headSha: "a".repeat(40),
    draft: false,
  };
  const providers = {
    get: () => ({
      loadReview: vi.fn(async () => review),
      findOrReplyToThread: vi.fn(async () => ({
        kind: "thread" as const,
        thread: { id: "discussion", subject: review.ref, individualNote: true, notes: [note(eventBody, apiInternal)] },
        note: note(eventBody, apiInternal),
      })),
      loadWorkItem: vi.fn(async () => ({
        ref: { sourceId: source.id, projectId: source.projectId, kind: "work_item" as const, iid: 2 },
        state: "open" as const,
        labels: ["agent:ready"],
        title: "Work item",
        description: "",
      })),
    }),
  };
  const jobs: unknown[] = [];
  const queueCalls: unknown[] = [];
  const dependencies = {
    providers,
    store: {
      insertJob: vi.fn(async (_transaction: RuntimeTransaction, _deliveryId: string, job: unknown) => {
        jobs.push(job);
        return { id: "job-id" };
      }),
    },
    queue: {
      enqueueRun: vi.fn(async (...args: unknown[]) => { queueCalls.push(args); }),
    },
    now: () => new Date("2026-12-01T10:02:00Z"),
  };
  const delivery = {
    id: "delivery-id",
    sourceId: source.id,
    providerDeliveryId: "provider-delivery",
    configRevision: "revision",
    receivedAt: new Date("2026-12-01T10:00:00Z"),
    eventType: "review.comment.created",
    state: "pending",
    rawPayload: null,
  } as InboxDelivery;
  const accepted = { bindings: new Map([[implementationBinding.binding.id, implementationBinding]]) } as ResolvedConfig;
  const current = { bindings: new Map([[implementationBinding.binding.id, implementationBinding]]) } as ResolvedConfig;

  return { tx, dependencies, delivery, accepted, current, receiptWrites, jobs, queueCalls };
}

describe("internal comment workflow guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks an authorized internal fix before the live approval lookup or side effects", async () => {
    const body = "@autoworker fix change the implementation";
    const state = setup(body, true);

    const result = await enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    );

    expect(result).toEqual({ state: "ignored", reasonCode: "COMMENT_INTERNAL" });
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
    expect(approvalSpies.findApproval).not.toHaveBeenCalled();
    expect(approvalSpies.bindingDeliveryIsCurrent).not.toHaveBeenCalled();
  });

  it("rechecks a public webhook note against the authoritative API visibility before queuing", async () => {
    const body = "@autoworker explain the current behavior";
    const state = setup(body, true);

    const result = await enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    );

    expect(result).toEqual({ state: "ignored", reasonCode: "COMMENT_INTERNAL" });
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
  });

  it("continues normal processing for a public API note", async () => {
    const body = "@autoworker explain the current behavior";
    const state = setup(body, false);

    const result = await enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    );

    expect(result).toEqual({ state: "processed" });
    expect(state.receiptWrites).toHaveLength(1);
    expect(state.jobs).toHaveLength(1);
    expect(state.queueCalls).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({ action: "reply", reviewIid: 13 });
  });
});
