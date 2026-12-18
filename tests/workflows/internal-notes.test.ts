import { beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryKey } from "../../src/config/resolve.js";
import type { ResolvedBinding, ResolvedConfig } from "../../src/config/resolve.js";
import type { SourceConfig } from "../../src/config/schema.js";
import type { InboxDelivery, RuntimeTransaction } from "../../src/db/store.js";
import { botBranch } from "../../src/db/publication.js";
import type { NormalizedEvent, Review, ThreadNote } from "../../src/providers/contracts.js";
import { enqueueReviewTask } from "../../src/workflows/review.js";
import { normalizedIssueCommentEvent, resolvedConfig } from "../support/fixtures.js";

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
  findApproval: vi.fn(async (): Promise<string | undefined> => "live-approval"),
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

function note(body: string, internal: boolean, overrides: Partial<ThreadNote> = {}): ThreadNote {
  return {
    id: 81,
    author: { sourceId: source.id, userId: 17, username: "authorized-user" },
    body,
    system: false,
    internal,
    edited: false,
    ...overrides,
  };
}

function setup(
  eventBody: string,
  apiInternal: boolean,
  options: {
    duplicateReceipt?: boolean;
    reviewState?: Review["state"];
    reviewAuthorId?: number;
    noteOverrides?: Partial<ThreadNote>;
    linked?: boolean;
  } = {},
) {
  const receiptWrites: string[] = [];
  const tx = {
    executeSql: vi.fn(async (sql: string) => {
      if (sql.includes("FROM autoworker.work_links")) return { rows: options.linked === false ? [] : [link] };
      if (sql.includes("INSERT INTO autoworker.comment_receipts")) {
        receiptWrites.push(sql);
        return { rows: options.duplicateReceipt ? [] : [{ note_id: 81 }] };
      }
      return { rows: [] };
    }),
  } as unknown as RuntimeTransaction;
  const review: Review = {
    ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
    state: options.reviewState ?? "opened",
    author: { sourceId: source.id, userId: options.reviewAuthorId ?? source.policy.botUserId },
    sourceProjectId: source.projectId,
    sourceBranch: link.branch,
    targetBranch: "main",
    headSha: "a".repeat(40),
    draft: false,
  };
  const apiNote = note(eventBody, apiInternal, options.noteOverrides);
  const provider = {
    loadReview: vi.fn(async () => review),
    findOrReplyToThread: vi.fn(async () => ({
      kind: "thread" as const,
      thread: { id: "discussion", subject: review.ref, individualNote: true, notes: [apiNote] },
      note: apiNote,
    })),
    loadWorkItem: vi.fn(async () => ({
      ref: { sourceId: source.id, projectId: source.projectId, kind: "work_item" as const, iid: 2 },
      state: "open" as const,
      labels: ["agent:ready"],
      title: "Work item",
      description: "",
    })),
  };
  const providers = { get: vi.fn(() => provider) };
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
  const accepted = resolvedConfig([implementationBinding]);
  const current = resolvedConfig([implementationBinding]);

  return { tx, dependencies, delivery, accepted, current, receiptWrites, jobs, queueCalls, provider, providers };
}

describe("comment workflow guards and routing", () => {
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

  it("ignores an unlinked review comment before loading the review or authoritative note", async () => {
    const body = "@autoworker explain the current behavior";
    const state = setup(body, false, { linked: false });

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "NO_LINKED_REVIEW" });

    expect(state.provider.loadReview).not.toHaveBeenCalled();
    expect(state.provider.findOrReplyToThread).not.toHaveBeenCalled();
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
  });

  it("ignores review feedback bound to another issue source ID for the same project", async () => {
    const body = "Why does this happen?";
    const state = setup(body, false);
    const aliasBinding = {
      ...feedbackBinding,
      workItems: { ...source, id: "gitlab-alias" },
    };

    const result = await enqueueReviewTask(
      state.dependencies as never, state.tx, state.delivery, aliasBinding, commentEvent(body),
      state.accepted, state.current, new AbortController().signal,
    );

    expect(result).toEqual({ state: "ignored", reasonCode: "WORK_LINK_MISMATCH" });
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
  });

  it("ignores a non-bot merge request before reading the comment or creating a receipt", async () => {
    const body = "@autoworker explain the current behavior";
    const state = setup(body, false, { reviewAuthorId: 18 });

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "REVIEW_CHANGED_OR_CLOSED" });

    expect(state.provider.loadReview).toHaveBeenCalledOnce();
    expect(state.provider.findOrReplyToThread).not.toHaveBeenCalled();
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
  });

  it("rejects unauthorized and edited review notes with no receipt or queued work", async () => {
    const body = "@autoworker explain the current behavior";
    const unauthorized = setup(body, false);
    const unauthorizedEvent = {
      ...commentEvent(body),
      actor: { sourceId: source.id, userId: 18, username: "unauthorized-user" },
    };

    await expect(enqueueReviewTask(
      unauthorized.dependencies as never,
      unauthorized.tx,
      unauthorized.delivery,
      feedbackBinding,
      unauthorizedEvent,
      unauthorized.accepted,
      unauthorized.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "UNAUTHORIZED_ACTOR" });
    expect(unauthorized.provider.loadReview).not.toHaveBeenCalled();
    expect(unauthorized.provider.findOrReplyToThread).not.toHaveBeenCalled();
    expect(unauthorized.receiptWrites).toHaveLength(0);
    expect(unauthorized.jobs).toHaveLength(0);
    expect(unauthorized.queueCalls).toHaveLength(0);

    const edited = setup(body, false, { noteOverrides: { edited: true } });
    await expect(enqueueReviewTask(
      edited.dependencies as never,
      edited.tx,
      edited.delivery,
      feedbackBinding,
      commentEvent(body),
      edited.accepted,
      edited.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "COMMENT_CHANGED_OR_UNAUTHORIZED" });
    expect(edited.provider.loadReview).toHaveBeenCalledOnce();
    expect(edited.provider.findOrReplyToThread).toHaveBeenCalledOnce();
    expect(edited.receiptWrites).toHaveLength(0);
    expect(edited.jobs).toHaveLength(0);
    expect(edited.queueCalls).toHaveLength(0);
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

  it.each([
    ["Please fix this", false],
    ["Please ask @autoworker", false],
    ["@autoworker-other fix this", false],
    ["  @AutoWorker\nCould you simplify this?", true],
    ["@autoworker explain the linked change", true],
  ] as const)("requires a leading standalone mention on issues: %s", async (body, accepted) => {
    const state = setup(body, false);
    const { actor, occurredAt, comment } = commentEvent(body);
    const event = normalizedIssueCommentEvent({
      sourceId: source.id, projectId: source.projectId, actor, occurredAt, comment,
      workItem: { kind: "work_item", sourceId: source.id, projectId: source.projectId, iid: 2 },
    });
    const result = await enqueueReviewTask(
      state.dependencies as never, state.tx, state.delivery, feedbackBinding, event,
      state.accepted, state.current, new AbortController().signal,
    );
    if (accepted) {
      expect(result).toEqual({ state: "processed" });
      expect(state.jobs[0]).toMatchObject({ action: "follow_up", comment: { subject: "work_item", noteId: 81 } });
    } else {
      expect(result).toEqual({ state: "ignored", reasonCode: "NO_MENTION" });
      expect(state.receiptWrites).toHaveLength(0);
      expect(state.jobs).toHaveLength(0);
    }
  });

  it("keeps a reply workflow read-only even for an explicit fix request", async () => {
    const body = "@autoworker fix this";
    const state = setup(body, false);
    const replyBinding: ResolvedBinding = {
      ...feedbackBinding, workflow: { ...feedbackBinding.workflow, action: { type: "reply" } },
    };

    const result = await enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      replyBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    );

    expect(result).toEqual({ state: "processed" });
    expect(state.receiptWrites).toHaveLength(1);
    expect(state.jobs).toHaveLength(1);
    expect(state.queueCalls).toHaveLength(1);
    expect(state.jobs[0]).toMatchObject({
      action: "reply",
      reviewIid: 13,
      comment: { subject: "review", noteId: 81, actorId: 17 },
    });
    expect(approvalSpies.findApproval).not.toHaveBeenCalled();
  });

  it.each([
    "@autoworker fix change the implementation",
    "@autoworker explain the current behavior",
    "Why does this happen?",
    "Change looks good to me.",
    "Could we handle empty input here?",
  ])("selects follow-up capabilities by approval regardless of wording: %s", async body => {
    const state = setup(body, false);

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "processed" });

    expect(state.jobs[0]).toMatchObject({
      action: "follow_up",
      approvalId: "live-approval",
      reviewIid: 13,
      workItemIid: 2,
    });
    expect(approvalSpies.findApproval).toHaveBeenCalledOnce();
    expect(state.queueCalls).toHaveLength(1);
  });

  it("uses a read-only model reply for an unapproved change request", async () => {
    const body = "@autoworker fix change the implementation";
    const state = setup(body, false);
    approvalSpies.findApproval.mockResolvedValueOnce(undefined);

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "processed" });

    expect(state.jobs[0]).toMatchObject({
      action: "reply",
      approvalId: undefined,
    });
    expect(state.jobs[0]).not.toHaveProperty("replyTemplate");
    expect(approvalSpies.liveApproval).not.toHaveBeenCalled();
    expect(state.queueCalls).toHaveLength(1);
  });

  it("passes ambiguous feedback to the approved agent and de-duplicates receipt replays", async () => {
    const body = "@autoworker please do the thing";
    const state = setup(body, false);

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "processed" });
    expect(state.jobs[0]).toMatchObject({ action: "follow_up", reviewIid: 13 });

    const duplicate = setup("@autoworker explain this", false, { duplicateReceipt: true });
    await expect(enqueueReviewTask(
      duplicate.dependencies as never,
      duplicate.tx,
      duplicate.delivery,
      feedbackBinding,
      commentEvent("@autoworker explain this"),
      duplicate.accepted,
      duplicate.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "DUPLICATE_COMMENT" });
    expect(duplicate.receiptWrites).toHaveLength(1);
    expect(duplicate.jobs).toHaveLength(0);
    expect(duplicate.queueCalls).toHaveLength(0);
  });

  it("rejects a closed review before issuing a comment receipt or follow-up job", async () => {
    const body = "@autoworker explain the current behavior";
    const state = setup(body, false, { reviewState: "closed" });

    await expect(enqueueReviewTask(
      state.dependencies as never,
      state.tx,
      state.delivery,
      feedbackBinding,
      commentEvent(body),
      state.accepted,
      state.current,
      new AbortController().signal,
    )).resolves.toEqual({ state: "ignored", reasonCode: "REVIEW_CHANGED_OR_CLOSED" });
    expect(state.receiptWrites).toHaveLength(0);
    expect(state.jobs).toHaveLength(0);
    expect(state.queueCalls).toHaveLength(0);
  });
});
