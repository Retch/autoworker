import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabTokenTrust } from "../../src/config/credential-trust.js";
import { GitLabAdapter } from "../../src/providers/gitlab/adapter.js";
import { ReviewBranchConflict, type DispatchWrite, type RawDelivery } from "../../src/providers/contracts.js";
import { normalizeEvent, verifyDelivery } from "../../src/providers/gitlab/webhook.js";
import { source, workItemRef } from "../support/fixtures.js";

const signingSecret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const now = new Date("2026-12-01T10:00:00.000Z");

function issuePayload(action: string, previous: string[], current: string[]) {
  return {
    object_kind: "issue",
    project_id: source.projectId,
    project: { id: source.projectId },
    user: { id: 17, username: "authorized-user" },
    object_attributes: {
      id: 501,
      iid: 11,
      project_id: source.projectId,
      action,
      state: "opened",
      title: "Test issue",
      description: "Issue description",
      type: "Issue",
      updated_at: "2026-12-01T09:59:00Z",
    },
    labels: current.map(title => ({ title })),
    changes: { labels: { previous: previous.map(title => ({ title })), current: current.map(title => ({ title })) } },
  };
}

function notePayload(overrides: Record<string, unknown> = {}) {
  return {
    object_kind: "note",
    project_id: source.projectId,
    project: { id: source.projectId },
    user: { id: 17, username: "authorized-user" },
    issue: { id: 501, iid: 11, project_id: source.projectId },
    object_attributes: {
      id: 81,
      author_id: 17,
      action: "create",
      system: false,
      noteable_type: "Issue",
      noteable_id: 501,
      note: "@autoworker explain this",
      internal: false,
      confidential: false,
      created_at: "2026-12-01T09:59:00Z",
      updated_at: "2026-12-01T09:59:00Z",
      ...overrides,
    },
  };
}

function legacyDelivery(payload: unknown, headers: RawDelivery["headers"] = {
  "x-gitlab-token": "test-secret",
  "webhook-id": "delivery-1",
}): RawDelivery {
  return { sourceId: source.id, headers, body: Buffer.from(JSON.stringify(payload)) };
}

function signedDelivery(payload: unknown, timestamp: number, signingHeader?: string): RawDelivery {
  const body = Buffer.from(JSON.stringify(payload));
  const id = "signed-delivery-1";
  const signature = createHmac("sha256", Buffer.from(signingSecret.slice("whsec_".length), "base64"))
    .update(`${id}.${timestamp}.`).update(body).digest("base64");
  return {
    sourceId: source.id,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signingHeader ?? `v1,${signature}`,
    },
    body,
  };
}

function apiResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json", "x-next-page": "" },
  });
}

function mergeRequest(iid: number, overrides: Record<string, unknown> = {}) {
  return {
    target_project_id: source.projectId,
    source_project_id: source.projectId,
    iid,
    author: { id: 17 },
    state: "opened",
    source_branch: "autoworker/project/11",
    target_branch: "main",
    sha: "b".repeat(40),
    draft: false,
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("GitLab webhook normalization and verification", () => {
  it("verifies the legacy token and signing-token formats with sanitized fixtures", () => {
    const legacy = { ...source, webhookVerification: "legacy-secret" } as const;
    expect(verifyDelivery(legacy, legacyDelivery({ object_kind: "issue", project_id: source.projectId }, {
      "x-gitlab-token": "test-secret",
      "webhook-id": "delivery-1",
    }), "test-secret").deliveryKey).toBe("delivery-1");

    const signed = { ...source, webhookVerification: "signing-token" } as const;
    expect(verifyDelivery(
      signed,
      signedDelivery({ object_kind: "issue", project_id: source.projectId }, now.getTime() / 1000),
      signingSecret,
      now,
    ).deliveryKey).toBe("signed-delivery-1");
  });

  it("rejects an invalid signature and an expired signed timestamp", () => {
    const signed = { ...source, webhookVerification: "signing-token" } as const;
    const payload = { object_kind: "issue", project_id: source.projectId };
    expect(() => verifyDelivery(
      signed,
      signedDelivery(payload, now.getTime() / 1000, "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="),
      signingSecret,
      now,
    )).toThrow("INVALID_AUTH");
    expect(() => verifyDelivery(
      signed,
      signedDelivery(payload, now.getTime() / 1000 - 301),
      signingSecret,
      now,
    )).toThrow("INVALID_AUTH");
  });

  it("rejects the wrong project even with a valid legacy token", () => {
    expect(() => verifyDelivery(
      source,
      legacyDelivery({ object_kind: "issue", project_id: source.projectId + 1 }),
      "test-secret",
    )).toThrow("WRONG_PROJECT");
  });

  it("normalizes issue creation and label additions/removals from previous/current values", () => {
    const created = normalizeEvent(source, issuePayload("open", [], ["agent:ready"]));
    expect(created).toMatchObject({
      kind: "event",
      event: { type: "work_item.created", workItem: { state: "open", labels: ["agent:ready"] }, labelsAdded: ["agent:ready"] },
    });

    const added = normalizeEvent(source, issuePayload("update", ["agent:ready"], ["agent:ready", "priority:high"]));
    expect(added).toMatchObject({
      kind: "event",
      event: { type: "work_item.updated", labelsAdded: ["priority:high"], labelsRemoved: [] },
    });

    const removed = normalizeEvent(source, issuePayload("update", ["agent:ready", "priority:high"], ["agent:ready"]));
    expect(removed).toMatchObject({
      kind: "event",
      event: { type: "work_item.updated", labelsAdded: [], labelsRemoved: ["priority:high"] },
    });
  });

  it("normalizes public issue and merge-request notes while ignoring system, bot, and edited notes", () => {
    expect(normalizeEvent(source, notePayload())).toMatchObject({
      kind: "event",
      event: { type: "work_item.comment.created", comment: { id: 81, body: "@autoworker explain this" } },
    });

    const reviewNote = {
      ...notePayload(),
      merge_request: { id: 701, iid: 13, target_project_id: source.projectId },
      object_attributes: {
        ...notePayload().object_attributes,
        noteable_type: "MergeRequest",
        noteable_id: 701,
      },
    };
    expect(normalizeEvent(source, reviewNote)).toMatchObject({
      kind: "event",
      event: { type: "review.comment.created", review: { iid: 13 } },
    });
    expect(normalizeEvent(source, notePayload({ system: true }))).toEqual({ kind: "ignored", reason: "SYSTEM_NOTE" });
    expect(normalizeEvent(source, {
      ...notePayload(),
      user: { id: source.policy.botUserId, username: "autoworker" },
      object_attributes: { ...notePayload().object_attributes, author_id: source.policy.botUserId },
    })).toEqual({ kind: "ignored", reason: "BOT_COMMENT" });
    expect(normalizeEvent(source, notePayload({ action: "update" })))
      .toEqual({ kind: "ignored", reason: "UNSUPPORTED_ACTION" });
  });

  it("rejects malformed issue and note fields instead of normalizing partial events", () => {
    expect(() => normalizeEvent(source, {
      ...issuePayload("open", [], []),
      object_attributes: { ...issuePayload("open", [], []).object_attributes, iid: "11" },
    })).toThrow("INVALID_DELIVERY");
    expect(() => normalizeEvent(source, notePayload({ note: null }))).toThrow("INVALID_DELIVERY");
  });
});

describe("GitLab adapter controlled HTTP contract", () => {
  function accessProbe(gitStatus: number, canPublish = false) {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      expect(init?.method ?? "GET").toBe("GET");
      requests.push(url.pathname);
      switch (url.pathname) {
        case "/api/v4/user": return apiResponse({ id: source.policy.botUserId });
        case "/api/v4/projects/5": return apiResponse({
          id: 5, path_with_namespace: "group/project", can_create_merge_request_in: canPublish,
        });
        case "/api/v4/projects/5/issues":
        case "/api/v4/projects/5/merge_requests": return apiResponse([]);
        case "/group/project.git/info/refs":
          expect(url.search).toBe("?service=git-upload-pack");
          return new Response(null, {
            status: gitStatus, headers: { "content-type": "application/x-git-upload-pack-advertisement" },
          });
        default: throw new Error(`Unexpected request: ${url.pathname}`);
      }
    });
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });
    return { adapter, requests };
  }

  it.each([false, true])("fails repository reads when REST succeeds but Git download is denied (publish=%s)", async publish => {
    const { adapter } = accessProbe(403, publish);
    await expect(adapter.inspectAccess(source, "repository", publish)).rejects.toMatchObject({ status: 403 });
  });

  it("checks Git for reply-only repositories without requiring publish permissions", async () => {
    const { adapter, requests } = accessProbe(200);
    await expect(adapter.inspectAccess(source, "repository", false)).resolves.toMatchObject({
      unverifiedWrites: ["review_reply"],
    });
    expect(requests).toContain("/group/project.git/info/refs");
    await expect(adapter.inspectAccess(source, "repository", true)).rejects.toThrow("creating merge requests");
  });

  it("checks only REST for the work-item role", async () => {
    const { adapter, requests } = accessProbe(403);
    await expect(adapter.inspectAccess(source, "workItems", false)).resolves.toMatchObject({
      unverifiedWrites: ["issue_reply"],
    });
    expect(requests).toEqual(["/api/v4/user", "/api/v4/projects/5", "/api/v4/projects/5/issues"]);
  });

  it("loads the configured issue, merge request, and explicit public issue/MR discussions", async () => {
    const expected = new Map([
      ["/api/v4/projects/5/issues/11", {
        project_id: 5, iid: 11, state: "opened", labels: ["agent:ready"], title: "Issue",
        description: "Current issue text", updated_at: "2026-12-01T10:00:00Z",
      }],
      ["/api/v4/projects/5/merge_requests/13", {
        target_project_id: 5, source_project_id: 5, iid: 13, author: { id: 900 },
        state: "opened", source_branch: "autoworker/project/11", target_branch: "main",
        sha: "b".repeat(40), draft: true,
      }],
      ["/api/v4/projects/5/issues/11/discussions", [{
        id: "issue-thread", individual_note: true, notes: [{
          id: 81, author: { id: 17 }, body: "Public issue note", system: false,
          internal: false, confidential: false, created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-01T10:01:00Z",
        }],
      }]],
      ["/api/v4/projects/5/merge_requests/13/discussions", [{
        id: "review-thread", individual_note: false, notes: [{
          id: 82, author: { id: 900 }, body: "Bot review note", system: false,
          internal: false, confidential: false, created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-01T10:00:00Z",
        }],
      }]],
    ]);
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const response = expected.get(url.pathname);
      if (!response) throw new Error(`Unexpected GitLab request: ${url.pathname}`);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("private-token")).toBe("sanitized-test-token");
      expect(init?.redirect).toBe("error");
      return apiResponse(response);
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });

    await expect(adapter.loadWorkItem(source, workItemRef())).resolves.toMatchObject({
      state: "open",
      labels: ["agent:ready"],
      title: "Issue",
    });
    await expect(adapter.loadReview(source, {
      sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13,
    })).resolves.toMatchObject({ state: "opened", headSha: "b".repeat(40), draft: true });
    await expect(adapter.findOrReplyToThread(source, {
      subject: workItemRef(), noteId: 81,
    }, { kind: "load" })).resolves.toMatchObject({
      kind: "thread",
      note: { id: 81, body: "Public issue note", edited: true, internal: false },
    });
    await expect(adapter.findOrReplyToThread(source, {
      subject: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 }, noteId: 82,
    }, { kind: "load" })).resolves.toMatchObject({
      kind: "thread",
      note: { id: 82, body: "Bot review note", author: { userId: source.policy.botUserId } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("rejects malformed or cross-project authoritative issue responses", async () => {
    const fetchMock = vi.fn(async () => apiResponse({
      project_id: source.projectId + 1,
      iid: 11,
      state: "opened",
      labels: ["agent:ready", 7],
      title: "Mismatched issue",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });

    await expect(adapter.loadWorkItem(source, workItemRef())).rejects.toThrow("invalid or mismatched issue");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("finds branch reviews across every page without filtering by target or author", async () => {
    const requests: URL[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      requests.push(url);
      const page = url.searchParams.get("page");
      return new Response(JSON.stringify(page === "1"
        ? [mergeRequest(13, { source_project_id: 44 })]
        : [mergeRequest(13, { target_branch: "release" })]), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-next-page": page === "1" ? "2" : page === "2" ? "3" : "",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });

    await expect(adapter.findOpenReviewByBranch(source, "autoworker/project/11"))
      .resolves.toMatchObject({ ref: { iid: 13 }, targetBranch: "release", author: { userId: 17 } });
    expect(requests).toHaveLength(3);
    for (const url of requests) {
      expect(url.searchParams.get("source_branch")).toBe("autoworker/project/11");
      expect(url.searchParams.get("source_project_id")).toBe(String(source.projectId));
      expect(url.searchParams.has("target_branch")).toBe(false);
    }
  });

  it("reports distinct local open reviews on the same branch across pages", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const page = url.searchParams.get("page");
      return new Response(JSON.stringify(page === "1" ? [mergeRequest(13)] : [mergeRequest(14)]), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-next-page": page === "1" ? "2" : "",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });

    await expect(adapter.findOpenReviewByBranch(source, "autoworker/project/11"))
      .rejects.toBeInstanceOf(ReviewBranchConflict);
  });

  it("creates a draft only from the bot-owned response and dispatches the requested branch pair", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/v4/user") return apiResponse({ id: source.policy.botUserId });
      if (url.pathname === "/api/v4/projects/5/merge_requests" && init?.method === "POST") {
        return apiResponse({
          target_project_id: source.projectId,
          source_project_id: source.projectId,
          iid: 13,
          author: { id: source.policy.botUserId },
          state: "opened",
          source_branch: "autoworker/project/11",
          target_branch: "main",
          sha: "b".repeat(40),
          draft: true,
        });
      }
      throw new Error(`Unexpected GitLab request: ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });
    let dispatchCalls = 0;
    const dispatch: DispatchWrite = async <T>(begin: () => Promise<T>) => {
      dispatchCalls++;
      return begin();
    };

    await expect(adapter.createDraftReview(source, {
      sourceBranch: "autoworker/project/11",
      targetBranch: "main",
      title: "Test implementation",
      description: "Sanitized draft description",
    }, dispatch)).resolves.toMatchObject({
      ref: { iid: 13 },
      author: { userId: source.policy.botUserId },
      sourceBranch: "autoworker/project/11",
      targetBranch: "main",
      headSha: "b".repeat(40),
      draft: true,
    });

    expect(dispatchCalls).toBe(1);
    expect(fetchMock.mock.calls.map(([input, init]) => [
      new URL(input instanceof Request ? input.url : input.toString()).pathname,
      init?.method ?? "GET",
    ])).toEqual([
      ["/api/v4/user", "GET"],
      ["/api/v4/projects/5/merge_requests", "POST"],
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      source_branch: "autoworker/project/11",
      target_branch: "main",
      title: "Draft: Test implementation",
      description: "Sanitized draft description",
    });
  });

  it.each([
    {
      label: "issue",
      subject: workItemRef(),
      discussionPath: "/api/v4/projects/5/issues/11/discussions",
      postPath: "/api/v4/projects/5/issues/11/notes",
      individualNote: true,
    },
    {
      label: "merge-request",
      subject: { sourceId: source.id, projectId: source.projectId, kind: "review" as const, iid: 13 },
      discussionPath: "/api/v4/projects/5/merge_requests/13/discussions",
      postPath: "/api/v4/projects/5/merge_requests/13/discussions/thread-1/notes",
      individualNote: false,
    },
  ])("writes a public $label reply to the matching GitLab discussion endpoint", async scenario => {
    const requests: Array<{ path: string; method: string; body: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const method = init?.method ?? "GET";
      requests.push({ path: url.pathname, method, body: typeof init?.body === "string" ? init.body : null });
      if (url.pathname === "/api/v4/user") return apiResponse({ id: source.policy.botUserId });
      if (url.pathname === scenario.discussionPath && method === "GET") {
        return apiResponse([{
          id: "thread-1",
          individual_note: scenario.individualNote,
          notes: [{
            id: 81,
            author: { id: 17 },
            body: "Original public note",
            system: false,
            internal: false,
            confidential: false,
            created_at: "2026-12-01T10:00:00Z",
            updated_at: "2026-12-01T10:00:00Z",
          }],
        }]);
      }
      if (url.pathname === scenario.postPath && method === "POST") {
        return apiResponse({
          id: 82,
          author: { id: source.policy.botUserId },
          body: String(JSON.parse(String(init?.body)).body),
          system: false,
          internal: false,
          confidential: false,
          created_at: "2026-12-01T10:01:00Z",
          updated_at: "2026-12-01T10:01:00Z",
        });
      }
      throw new Error(`Unexpected GitLab request: ${method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });
    let dispatchCalls = 0;
    const dispatch: DispatchWrite = async <T>(begin: () => Promise<T>) => {
      dispatchCalls++;
      return begin();
    };

    await expect(adapter.findOrReplyToThread(source, {
      subject: scenario.subject,
      noteId: 81,
    }, {
      kind: "reply",
      marker: "reply:successful-write",
      body: "A sanitized response",
      dispatch,
    })).resolves.toMatchObject({
      kind: "reply",
      existing: false,
      note: { id: 82, author: { userId: source.policy.botUserId }, internal: false },
    });

    expect(dispatchCalls).toBe(1);
    expect(requests.map(({ path, method }) => [path, method])).toEqual([
      [scenario.discussionPath, "GET"],
      ["/api/v4/user", "GET"],
      [scenario.postPath, "POST"],
    ]);
    expect(JSON.parse(requests[2].body ?? "{}")).toEqual({
      body: "A sanitized response\n\n<!-- autoworker:reply:successful-write -->",
    });
  });

  it("rejects malformed merge-request and discussion-note API fields", async () => {
    const malformedReviewAdapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });
    vi.stubGlobal("fetch", vi.fn(async () => apiResponse({
      target_project_id: source.projectId,
      source_project_id: source.projectId,
      iid: 13,
      author: { id: source.policy.botUserId },
      state: "opened",
      source_branch: "autoworker/project/11",
      target_branch: "main",
      sha: "not-a-commit",
    })));
    await expect(malformedReviewAdapter.loadReview(source, {
      sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13,
    })).rejects.toThrow("invalid or mismatched merge request");

    const malformedNoteAdapter = new GitLabAdapter({
      trust: new GitLabTokenTrust({ TEST_BOT_TOKEN: source.baseUrl }),
      readSecret: () => "sanitized-test-token",
    });
    vi.stubGlobal("fetch", vi.fn(async () => apiResponse([{
      id: "thread-1",
      individual_note: true,
      notes: [{
        id: 81,
        author: { id: 17 },
        body: null,
        internal: false,
        confidential: false,
      }],
    }])));
    await expect(malformedNoteAdapter.findOrReplyToThread(source, {
      subject: workItemRef(),
      noteId: 81,
    }, { kind: "load" })).rejects.toThrow("invalid discussion note");
  });
});
