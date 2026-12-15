import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitLabTokenTrust } from "../../src/config/credential-trust.js";
import type { SourceConfig } from "../../src/config/schema.js";
import { GitLabAdapter } from "../../src/providers/gitlab/adapter.js";
import { ProviderWriteRejected } from "../../src/providers/contracts.js";
import { GitLabHttpError } from "../../src/providers/gitlab/client.js";

const source = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  projectId: 5,
  webhookSecretRef: "WEBHOOK_SECRET",
  botTokenRef: "GITLAB_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
} as SourceConfig;

const reviewRef = { sourceId: source.id, projectId: source.projectId, kind: "review" as const, iid: 13 };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "x-next-page": "" },
  });
}

function configureFetch(
  responseFor: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    responseFor(new URL(input instanceof Request ? input.url : input.toString()), init));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function adapter() {
  return new GitLabAdapter({
    trust: new GitLabTokenTrust({ GITLAB_TOKEN: source.baseUrl }),
    readSecret: () => "secret-that-must-not-leak",
  });
}

function validationBody() {
  return { message: { title: ["can't be blank"] } };
}

describe("GitLab write error classification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["classic PAT", "glpat-classic-test-token"],
    ["fine-grained PAT", "glpat-fine-grained-test-token"],
  ])("uses the same configured API and HTTPS Git credential flow for a %s", async (_kind, token) => {
    const fetchMock = configureFetch(url => {
      if (url.pathname === "/api/v4/user") return json({ id: source.policy.botUserId });
      if (url.pathname === "/api/v4/projects/5") {
        return json({ id: source.projectId, default_branch: "main", path_with_namespace: "group/project" });
      }
      throw new Error(`Unexpected request origin or path: ${url.href}`);
    });
    const configured = new GitLabAdapter({
      trust: new GitLabTokenTrust({ GITLAB_TOKEN: source.baseUrl }),
      readSecret: () => token,
    });

    const access = await configured.repositoryAccess(source);

    expect(fetchMock.mock.calls.map(([url]) => new URL(url.toString()).pathname))
      .toEqual(["/api/v4/user", "/api/v4/projects/5"]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get("private-token")).toBe(token);
      expect(init?.redirect).toBe("error");
    }
    expect(access).toEqual({
      defaultBranch: "main",
      credential: {
        remoteUrl: "https://gitlab.example.com/group/project.git",
        username: "autoworker",
        password: token,
      },
    });
    expect(access.credential.remoteUrl).not.toContain(token);
  });

  it.each([
    [401, "AUTHENTICATION_REJECTED"],
    [403, "AUTHORIZATION_REJECTED"],
  ] as const)("classifies a submitted GitLab POST HTTP %i as %s", async (status, code) => {
    const fetchMock = configureFetch((url, init) => {
      if (url.pathname === "/api/v4/user") return json({ id: 900 });
      if (init?.method === "POST") return json({ message: "provider rejected the write" }, status);
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const result = adapter().createDraftReview(source, {
      sourceBranch: "autoworker/branch",
      targetBranch: "main",
      title: "Work item",
      description: "Draft",
    }, begin => begin());
    const error = await result.catch(reason => reason);
    expect(error).toBeInstanceOf(ProviderWriteRejected);
    expect(error).toMatchObject({ name: "ProviderWriteRejected", code });
    expect(String(error)).not.toContain("provider rejected the write");
    expect(String(error)).not.toContain("secret-that-must-not-leak");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it.each([
    ["/api/v4/projects/5/merge_requests", 400],
    ["/api/v4/projects/5/merge_requests", 422],
    ["/api/v4/projects/5/merge_requests/13/discussions/thread-1/notes", 400],
    ["/api/v4/projects/5/merge_requests/13/discussions/thread-1/notes", 422],
  ] as const)("classifies a GitLab validation response only on allowlisted write endpoint %s HTTP %i", async (path, status) => {
    const fetchMock = configureFetch((url, init) => {
      if (url.pathname === "/api/v4/user") return json({ id: 900 });
      if (url.pathname.endsWith("/discussions")) {
        return json([{
          id: "thread-1",
          individual_note: false,
          notes: [{
            id: 77,
            body: "original",
            author: { id: 17 },
            system: false,
            internal: false,
            confidential: false,
            created_at: "2026-12-01T10:00:00Z",
            updated_at: "2026-12-01T10:00:00Z",
          }],
        }]);
      }
      if (init?.method === "POST") return json(validationBody(), status);
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    const run = path.endsWith("/merge_requests")
      ? adapter().createDraftReview(source, {
          sourceBranch: "autoworker/branch",
          targetBranch: "main",
          title: "Work item",
          description: "Draft",
        }, begin => begin())
      : adapter().findOrReplyToThread(source, { subject: reviewRef, noteId: 77 }, {
          kind: "reply",
          marker: "reply:write-error",
          body: "reply",
          dispatch: begin => begin(),
        });

    await expect(run).rejects.toMatchObject({
      name: "ProviderWriteRejected",
      code: "VALIDATION_REJECTED",
    });
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
  });

  it("allows structured validation rejection for an individual issue-note POST", async () => {
    const fetchMock = configureFetch((url, init) => {
      if (url.pathname === "/api/v4/user") return json({ id: 900 });
      if (url.pathname.endsWith("/discussions")) {
        return json([{
          id: "issue-note",
          individual_note: true,
          notes: [{
            id: 78,
            body: "original issue note",
            author: { id: 17 },
            system: false,
            internal: false,
            confidential: false,
            created_at: "2026-12-01T10:00:00Z",
            updated_at: "2026-12-01T10:00:00Z",
          }],
        }]);
      }
      if (init?.method === "POST") return json(validationBody(), 422);
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    await expect(adapter().findOrReplyToThread(source, {
      subject: { sourceId: source.id, projectId: source.projectId, kind: "work_item", iid: 11 },
      noteId: 78,
    }, {
      kind: "reply",
      marker: "reply:issue-write-error",
      body: "reply",
      dispatch: begin => begin(),
    })).rejects.toMatchObject({ name: "ProviderWriteRejected", code: "VALIDATION_REJECTED" });
    expect(fetchMock.mock.calls.some(([input, init]) =>
      init?.method === "POST" && new URL(input instanceof Request ? input.url : input.toString()).pathname ===
        "/api/v4/projects/5/issues/11/notes")).toBe(true);
  });

  it("keeps conflicts, server failures, gateway failures, and non-validation 4xx responses ambiguous", async () => {
    for (const status of [400, 409, 422, 500, 502, 503, 504]) {
      configureFetch((url, init) => {
        if (url.pathname === "/api/v4/user") return json({ id: 900 });
        if (init?.method === "POST") {
          const body = status === 400 || status === 422 ? { message: "An MR may already exist." } : { message: "opaque" };
          return json(body, status);
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      });

      await expect(adapter().createDraftReview(source, {
        sourceBranch: "autoworker/branch",
        targetBranch: "main",
        title: "Work item",
        description: "Draft",
      }, begin => begin())).rejects.toBeInstanceOf(GitLabHttpError);
      vi.unstubAllGlobals();
    }
  });

  it("does not mistake an existing-resource conflict for a validation rejection", async () => {
    configureFetch((url, init) => {
      if (url.pathname === "/api/v4/user") return json({ id: 900 });
      if (init?.method === "POST") {
        return json({ message: { source_branch: ["An open merge request already exists for this branch."] } }, 400);
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    });

    await expect(adapter().createDraftReview(source, {
      sourceBranch: "autoworker/branch",
      targetBranch: "main",
      title: "Work item",
      description: "Draft",
    }, begin => begin())).rejects.toBeInstanceOf(GitLabHttpError);
  });

  it("keeps GET failures read-only and never translates them to write rejections", async () => {
    configureFetch(url => json({ message: "unauthorized" }, 401));

    await expect(adapter().createDraftReview(source, {
      sourceBranch: "autoworker/branch",
      targetBranch: "main",
      title: "Work item",
      description: "Draft",
    }, begin => begin())).rejects.toMatchObject({ name: "GitLabHttpError", method: "GET", status: 401 });
  });

  it("leaves timeouts, connection resets, and malformed successful responses ambiguous", async () => {
    for (const networkError of [
      new DOMException("request timed out", "TimeoutError"),
      new TypeError("connection reset"),
    ]) {
      configureFetch((url, init) => {
        if (url.pathname === "/api/v4/user") return json({ id: 900 });
        if (init?.method === "POST") throw networkError;
        throw new Error(`Unexpected request: ${url.pathname}`);
      });
      await expect(adapter().createDraftReview(source, {
        sourceBranch: "autoworker/branch",
        targetBranch: "main",
        title: "Work item",
        description: "Draft",
      }, begin => begin())).rejects.not.toBeInstanceOf(ProviderWriteRejected);
    }

    for (const response of [new Response("{", { status: 201 }), json({}, 201)]) {
      configureFetch((url, init) => url.pathname === "/api/v4/user"
        ? json({ id: 900 })
        : init?.method === "POST" ? response : json({}));
      await expect(adapter().createDraftReview(source, {
        sourceBranch: "autoworker/branch",
        targetBranch: "main",
        title: "Work item",
        description: "Draft",
      }, begin => begin())).rejects.not.toBeInstanceOf(ProviderWriteRejected);
    }
  });

  it("does not include response bodies or credentials in surfaced provider errors", async () => {
    configureFetch((url, init) => url.pathname === "/api/v4/user"
      ? json({ id: 900 })
      : init?.method === "POST"
        ? json({ message: "PRIVATE_PROVIDER_RESPONSE_BODY" }, 500)
        : json({}));

    const error = await adapter().createDraftReview(source, {
      sourceBranch: "autoworker/branch",
      targetBranch: "main",
      title: "Work item",
      description: "Draft",
    }, begin => begin()).catch(reason => reason);

    expect(error).toBeInstanceOf(GitLabHttpError);
    expect(String(error)).not.toContain("PRIVATE_PROVIDER_RESPONSE_BODY");
    expect(String(error)).not.toContain("secret-that-must-not-leak");
  });
});
