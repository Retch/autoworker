import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config/resolve.js";
import { GitLabTokenTrust } from "../../src/config/credential-trust.js";
import type { SourceConfig } from "../../src/config/schema.js";
import { GitLabAdapter } from "../../src/providers/gitlab/adapter.js";
import { normalizeEvent } from "../../src/providers/gitlab/webhook.js";
import { DeliveryAcceptor } from "../../src/webhooks/accept.js";

vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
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

function webhookPayload(
  noteableType: "Issue" | "MergeRequest",
  visibility: { internal?: unknown; confidential?: unknown } = { internal: false, confidential: false },
) {
  const subject = noteableType === "Issue"
    ? { id: 501, iid: 11, project_id: 5 }
    : { id: 701, iid: 13, target_project_id: 5 };
  return {
    object_kind: "note",
    project_id: 5,
    project: { id: 5 },
    user: { id: 17, username: "authorized-user" },
    [noteableType === "Issue" ? "issue" : "merge_request"]: subject,
    object_attributes: {
      id: 81,
      author_id: 17,
      action: "create",
      system: false,
      noteable_type: noteableType,
      noteable_id: subject.id,
      note: "INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT",
      ...visibility,
    },
  };
}

function publicNote(id: number, authorId: number, body: string) {
  return {
    id,
    body,
    author: { id: authorId, username: `user-${authorId}` },
    system: false,
    internal: false,
    confidential: false,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  };
}

function internalNote(id: number, body: string, marker?: string) {
  return {
    ...publicNote(id, source.policy.botUserId, marker ? `${body}\n\n<!-- autoworker:${marker} -->` : body),
    internal: true,
    confidential: true,
  };
}

function gitLabResponse(value: unknown, nextPage = ""): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json", "x-next-page": nextPage },
  });
}

function adapterWithFetch(handler: (url: URL, init?: RequestInit) => Response) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(new URL(input instanceof Request ? input.url : input.toString()), init));
  vi.stubGlobal("fetch", fetchMock);
  const adapter = new GitLabAdapter({
    trust: new GitLabTokenTrust({ GITLAB_TOKEN: source.baseUrl }),
    readSecret: () => "test-token",
  });
  return { adapter, fetchMock };
}

const reviewRef = { sourceId: source.id, projectId: source.projectId, kind: "review" as const, iid: 13 };

describe("GitLab internal notes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["Issue", "MergeRequest"] as const)("ignores internal %s webhook notes before comment normalization", noteableType => {
    const result = normalizeEvent(source, webhookPayload(noteableType, { internal: true, confidential: false }));
    expect(result).toEqual({ kind: "ignored", reason: "INTERNAL_NOTE" });
    expect(JSON.stringify(result)).not.toContain("INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT");
  });

  it("recognizes the legacy confidential flag and treats either positive flag as internal", () => {
    expect(normalizeEvent(source, webhookPayload("Issue", { confidential: true })))
      .toEqual({ kind: "ignored", reason: "INTERNAL_NOTE" });
    expect(normalizeEvent(source, webhookPayload("Issue", { internal: false, confidential: true })))
      .toEqual({ kind: "ignored", reason: "INTERNAL_NOTE" });
    expect(normalizeEvent(source, webhookPayload("MergeRequest", { internal: true, confidential: false })))
      .toEqual({ kind: "ignored", reason: "INTERNAL_NOTE" });
  });

  it("keeps explicitly public webhook notes eligible", () => {
    const result = normalizeEvent(source, webhookPayload("Issue"));
    expect(result.kind).toBe("event");
    if (result.kind === "event" && result.event.type === "work_item.comment.created") {
      expect(result.event.comment.body).toBe("INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT");
    } else {
      throw new Error("The public issue comment was not normalized.");
    }
  });

  it("rejects malformed webhook visibility instead of treating it as public", () => {
    expect(() => normalizeEvent(source, webhookPayload("Issue", { internal: "false", confidential: false })))
      .toThrow();
    expect(() => normalizeEvent(source, webhookPayload("Issue", {}))).toThrow();
  });

  it("stores only ignored delivery metadata and never queues or logs the private payload", async () => {
    const payload = webhookPayload("Issue", { internal: true, confidential: false });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(resolveConfig).mockReturnValue({
      sources: new Map([[source.id, source]]),
    } as never);
    const rowWrites: unknown[] = [];
    const tx = {} as never;
    const store = {
      transaction: (run: (transaction: typeof tx) => unknown) => run(tx),
      getActiveRevision: vi.fn(async () => "revision"),
      insertDelivery: vi.fn(async (_transaction: unknown, row: unknown) => {
        rowWrites.push(row);
        return "delivery-id";
      }),
    };
    const queue = { enqueueEvent: vi.fn() };
    const provider = {
      verifyDelivery: vi.fn(() => ({ deliveryKey: "delivery-key", payload })),
      normalizeEvent: (config: SourceConfig, value: typeof payload) => normalizeEvent(config, value),
    };
    const acceptor = new DeliveryAcceptor({
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      store: store as never,
      queue: queue as never,
      providers: { get: () => provider } as never,
      readWebhookSecret: () => "test-secret",
    });

    const outcome = await acceptor.acceptDelivery({
      sourceId: source.id,
      headers: {},
      body: Buffer.from(JSON.stringify(payload)),
    });

    expect(outcome).toEqual({ kind: "ignored", deliveryId: "delivery-id" });
    expect(rowWrites).toHaveLength(1);
    expect(rowWrites[0]).toMatchObject({
      sourceId: source.id,
      providerDeliveryId: "delivery-key",
      configRevision: "revision",
      ignoredReason: "INTERNAL_NOTE",
    });
    expect(rowWrites[0]).not.toHaveProperty("body");
    expect(JSON.stringify(rowWrites)).not.toContain("INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT");
    expect(queue.enqueueEvent).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("filters internal notes out of mixed discussion history without changing public IDs or order", async () => {
    const discussion = {
      id: "discussion-1",
      individual_note: false,
      notes: [
        publicNote(1, 17, "PUBLIC_A"),
        internalNote(2, "INTERNAL_B"),
        publicNote(3, 18, "PUBLIC_C"),
      ],
    };
    const { adapter } = adapterWithFetch(() => gitLabResponse([discussion]));

    const result = await adapter.findOrReplyToThread(
      source, { subject: reviewRef, noteId: 3 }, { kind: "load" },
    );

    expect(result.kind).toBe("thread");
    if (result.kind === "thread") {
      expect(result.thread).toMatchObject({ id: "discussion-1", individualNote: false });
      expect(result.thread.notes.map(note => note.id)).toEqual([1, 3]);
      expect(result.thread.notes.map(note => note.body)).toEqual(["PUBLIC_A", "PUBLIC_C"]);
      expect(result.note.id).toBe(3);
      expect(result.note.internal).toBe(false);
    }
  });

  it("does not load or reply to an internal original note", async () => {
    const discussion = {
      id: "discussion-2",
      individual_note: true,
      notes: [internalNote(9, "INTERNAL_ORIGINAL")],
    };
    const { adapter, fetchMock } = adapterWithFetch(() => gitLabResponse([discussion]));
    let dispatchCalls = 0;
    const dispatch = <T>(begin: () => Promise<T>): Promise<T> => {
      dispatchCalls++;
      return begin();
    };

    const loaded = await adapter.findOrReplyToThread(
      source, { subject: reviewRef, noteId: 9 }, { kind: "load" },
    );
    const replied = await adapter.findOrReplyToThread(source, { subject: reviewRef, noteId: 9 }, {
      kind: "reply", marker: "reply:internal-original", body: "A public response", dispatch,
    });

    expect(loaded).toEqual({ kind: "thread_not_found" });
    expect(replied).toEqual({ kind: "thread_not_found" });
    expect(dispatchCalls).toBe(0);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === undefined || init.method === "GET")).toBe(true);
  });

  it("does not confirm an internal bot reply marker but still detects a public duplicate", async () => {
    const marker = "reply:already-posted";
    const discussion = {
      id: "discussion-3",
      individual_note: false,
      notes: [
        publicNote(21, 17, "PUBLIC_ORIGINAL"),
        internalNote(22, "PRIVATE_DUPLICATE", marker),
      ],
    };
    const { adapter, fetchMock } = adapterWithFetch(() => gitLabResponse([discussion]));

    const internalMatch = await adapter.findOrReplyToThread(source, { subject: reviewRef, noteId: 21 }, {
      kind: "find_reply", marker,
    });
    expect(internalMatch).toEqual({ kind: "reply_not_found" });
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === undefined || init.method === "GET")).toBe(true);

    const publicDiscussion = {
      ...discussion,
      notes: [...discussion.notes, publicNote(23, source.policy.botUserId, `answer\n\n<!-- autoworker:${marker} -->`)],
    };
    const publicAdapter = adapterWithFetch(() => gitLabResponse([publicDiscussion])).adapter;
    const publicMatch = await publicAdapter.findOrReplyToThread(source, { subject: reviewRef, noteId: 21 }, {
      kind: "find_reply", marker,
    });
    expect(publicMatch).toMatchObject({ kind: "reply", existing: true, note: { id: 23, internal: false } });
  });

  it("rejects malformed or absent API visibility rather than treating it as public", async () => {
    const malformed = {
      ...publicNote(31, 17, "MALFORMED_VISIBILITY"),
      internal: "false",
      confidential: false,
    };
    const { adapter } = adapterWithFetch(() => gitLabResponse([{
      id: "discussion-4", individual_note: true, notes: [malformed],
    }]));

    await expect(adapter.findOrReplyToThread(
      source, { subject: reviewRef, noteId: 31 }, { kind: "load" },
    )).rejects.toThrow();

    const missing = { ...publicNote(32, 17, "MISSING_VISIBILITY") };
    delete (missing as { internal?: boolean }).internal;
    delete (missing as { confidential?: boolean }).confidential;
    const missingAdapter = adapterWithFetch(() => gitLabResponse([{
      id: "discussion-5", individual_note: true, notes: [missing],
    }])).adapter;
    await expect(missingAdapter.findOrReplyToThread(
      source, { subject: reviewRef, noteId: 32 }, { kind: "load" },
    )).rejects.toThrow();
  });
});
