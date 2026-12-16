import { beforeEach, describe, expect, it, vi } from "vitest";
import { botBranch } from "../../src/db/publication.js";
import { repositoryKey, resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../../src/config/resolve.js";
import type { SourceConfig } from "../../src/config/schema.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import type { Review, ReviewThread, ThreadNote } from "../../src/providers/contracts.js";
import { RunWorker } from "../../src/worker/run.js";
import { Publisher } from "../../src/worker/publish.js";
import { JobBlocked, loadAuthorizedComment, loadTaskContext, taskPrompt } from "../../src/worker/context.js";
import { commentDigest } from "../../src/workflows/review.js";
import { runAgent } from "../../src/runner/acp-stdio.js";

vi.mock("../../src/runner/acp-stdio.js", () => ({ runAgent: vi.fn() }));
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

const key = repositoryKey(source);
const branch = botBranch({ workItemProjectKey: key, workItemIid: 2 });
const body = "@autoworker explain current behavior";

const binding = {
  revision: "revision",
  binding: { id: "feedback", workflow: "feedback", slots: { workItems: "gitlab", repository: "gitlab" } },
  enabled: true,
  workflow: {
    id: "feedback",
    action: { type: "handle_feedback" },
    approval: { label: "agent:ready" },
  },
  profile: { id: "profile", model: "provider/model", instructions: "" },
  workItems: source,
  repository: source,
  repositoryKey: key,
  approvalWaitSeconds: 30,
} as unknown as ResolvedBinding;

function threadNote(id: number, text: string, internal = false, system = false): ThreadNote {
  return {
    id,
    author: { sourceId: source.id, userId: 17, username: "authorized-user" },
    body: text,
    system,
    internal,
    edited: false,
  };
}

function thread(notes: ThreadNote[]): ReviewThread {
  return { id: "discussion", subject: { sourceId: source.id, projectId: 5, kind: "review", iid: 13 }, individualNote: false, notes };
}

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job-id",
    configRevision: "revision",
    deliveryId: "delivery-id",
    bindingId: binding.binding.id,
    approvalId: null,
    workItemSourceId: source.id,
    workItemProjectKey: key,
    workItemIid: 2,
    repositorySourceId: source.id,
    repositoryKey: key,
    reviewIid: 13,
    commentSubject: "review",
    noteId: 81,
    commentActorId: 17,
    commentBodySha: commentDigest(body),
    replyTemplate: null,
    action: "reply",
    notBefore: new Date("2026-12-01T10:00:00Z"),
    state: "running",
    reasonCode: null,
    attemptId: "attempt-id",
    startedAt: null,
    runnerStartedAt: null,
    cancelRequestedAt: null,
    runnerStoppedAt: null,
    completedSteps: [],
    checkResult: null,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    terminalAt: null,
    ...overrides,
  };
}

function registry(apiThread: ReviewThread) {
  const review: Review = {
    ref: { sourceId: source.id, projectId: 5, kind: "review", iid: 13 },
    state: "opened",
    author: { sourceId: source.id, userId: source.policy.botUserId },
    sourceProjectId: 5,
    sourceBranch: branch,
    targetBranch: "main",
    headSha: "a".repeat(40),
    draft: false,
  };
  const provider = {
    findOrReplyToThread: vi.fn(async () => ({ kind: "thread" as const, thread: apiThread, note: apiThread.notes.find(n => n.id === 81)! })),
    loadWorkItem: vi.fn(async () => ({
      ref: { sourceId: source.id, projectId: 5, kind: "work_item" as const, iid: 2 },
      state: "open" as const,
      labels: ["agent:ready"],
      title: "Work item",
      description: "Public work item description",
    })),
    loadReview: vi.fn(async () => review),
    findOpenReviewByBranch: vi.fn(async () => review),
  };
  return { get: () => provider, provider };
}

function context(note: ThreadNote, notes: ThreadNote[] = [note]) {
  return {
    item: {
      ref: { sourceId: source.id, projectId: 5, kind: "work_item" as const, iid: 2 },
      state: "open" as const,
      labels: ["agent:ready"],
      title: "Public title",
      description: "Public work item description",
    },
    review: null,
    comment: { thread: thread(notes), note },
  };
}

describe("worker internal note context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("revalidates a queued comment against current API visibility", async () => {
    const providers = registry(thread([threadNote(81, body, true)]));

    await expect(loadAuthorizedComment(job(), binding, providers as never))
      .rejects.toMatchObject({ code: "COMMENT_INTERNAL" });
  });

  it.each([
    ["edited after ingress", { ...threadNote(81, body), edited: true }],
    ["changed after ingress", threadNote(81, "A changed public body")],
    ["rewritten by another author", {
      ...threadNote(81, body),
      author: { sourceId: source.id, userId: 18, username: "other-user" },
    }],
  ] as const)("rejects a queued comment that was %s before worker context load", async (_label, note) => {
    const providers = registry(thread([note]));

    await expect(loadAuthorizedComment(job(), binding, providers as never))
      .rejects.toMatchObject({ code: "COMMENT_CHANGED_OR_UNAUTHORIZED" });
    expect(providers.provider.findOrReplyToThread).toHaveBeenCalledOnce();
  });

  it("rejects an internal primary note before prompt construction", () => {
    const internal = threadNote(81, "INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT", true);
    expect(() => taskPrompt(job(), context(internal))).toThrowError("COMMENT_INTERNAL");
  });

  it("filters internal, system, and primary notes before selecting the last twelve public history notes", () => {
    const primary = threadNote(81, body);
    const notes = [
      threadNote(1, "PUBLIC_OLD"),
      ...Array.from({ length: 10 }, (_, index) => threadNote(index + 2, `PUBLIC_${index}`)),
      threadNote(12, "INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT", true),
      threadNote(13, "SYSTEM_NOTE_MUST_NOT_BE_CONTEXT", false, true),
      primary,
    ];

    const prompt = taskPrompt(job(), context(primary, notes));

    expect(prompt).toContain(body);
    expect(prompt).toContain("PUBLIC_9");
    expect(prompt).not.toContain("INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT");
    expect(prompt).not.toContain("SYSTEM_NOTE_MUST_NOT_BE_CONTEXT");
    expect(prompt.match(new RegExp(body.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "gu"))).toHaveLength(1);
  });

  it("aborts a running job on a late internal visibility change before the agent or publication starts", async () => {
    const webhookBody = "INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT";
    const apiThread = thread([threadNote(81, webhookBody, true)]);
    const providers = registry(apiThread);
    const currentJob = job({ commentBodySha: commentDigest(webhookBody) });
    const link = {
      branch,
      workItemSourceId: source.id,
      workItemProjectKey: key,
      workItemIid: 2,
      reviewIid: 13,
      implementationBindingId: null,
      targetBranch: null,
      confirmedSha: null,
    };
    const executeSql = vi.fn(async (sql: string) => {
      if (sql.includes("FROM autoworker.work_links")) return { rows: [link] };
      if (sql.includes("UPDATE autoworker.jobs")) return { rows: [{ id: currentJob.id }] };
      return { rows: [] };
    });
    const tx = { executeSql } as unknown as RuntimeTransaction;

    await expect(loadTaskContext(
      currentJob,
      binding,
      providers as never,
      link,
      await providers.provider.loadWorkItem(),
    )).rejects.toBeInstanceOf(JobBlocked);

    const worker = new RunWorker({
      store: {
        getJob: vi.fn(async () => currentJob),
      } as never,
      config: {
        loadConfig: vi.fn(async () => ({ revision: "revision" })),
      } as never,
      providers: providers as never,
      runtimeDirectory: "/tmp/internal-note-worker-test",
      readModelKey: vi.fn(),
    });
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[binding.binding.id, binding]]),
      limits: {},
    } as never);
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });

    const attempt = {
      jobId: currentJob.id,
      attemptId: currentJob.attemptId!,
      signal: new AbortController().signal,
      transaction: async <T>(run: (transaction: RuntimeTransaction) => Promise<T>) => run(tx),
      settlementTransaction: async <T>(run: (transaction: RuntimeTransaction) => Promise<T>) => run(tx),
      assertQueueClaim: vi.fn(async () => undefined),
    };
    vi.spyOn(worker.control, "assertWriteAllowed").mockResolvedValue({ job: currentJob, binding });
    vi.spyOn(worker.control, "monitor").mockReturnValue({
      signal: attempt.signal,
      stop: vi.fn(async () => undefined),
    } as never);
    vi.spyOn(worker.control, "recordRunnerStopped").mockResolvedValue(undefined);
    const worktrees = (worker as unknown as { worktrees: { removeJob: ReturnType<typeof vi.fn> } }).worktrees;
    vi.spyOn(worktrees, "removeJob").mockResolvedValue(undefined);

    const result = await worker.runJob(currentJob.id, attempt, false);

    expect(result).toBe("needs_attention");
    expect(runAgent).not.toHaveBeenCalled();
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
  });

  it("blocks a queued public reply when final publication preflight reloads it as internal", async () => {
    const queuedJob = job({ state: "publishing" });
    const publicTarget = threadNote(81, body);
    const internalTarget = threadNote(81, body, true);
    const seenVisibility: boolean[] = [];
    let apiReads = 0;
    const postReply = vi.fn(async () => threadNote(82, "A public response"));
    const provider = {
      findOrReplyToThread: vi.fn(async (_source: SourceConfig, _ref: unknown, operation: {
        kind: "load" | "find_reply" | "reply";
        dispatch?: <T>(begin: () => Promise<T>) => Promise<T>;
      }) => {
        if (operation.kind === "load") {
          const note = apiReads++ === 0 ? publicTarget : internalTarget;
          seenVisibility.push(note.internal);
          return { kind: "thread" as const, thread: thread([note]), note };
        }
        if (operation.kind === "reply" && operation.dispatch) {
          const note = await operation.dispatch(() => postReply());
          return { kind: "reply" as const, note, existing: false };
        }
        return { kind: "reply_not_found" as const };
      }),
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "token" },
      })),
      loadReview: vi.fn(async () => ({
        ref: { sourceId: source.id, projectId: 5, kind: "review" as const, iid: 13 },
        state: "opened" as const,
        author: { sourceId: source.id, userId: source.policy.botUserId },
        sourceProjectId: 5,
        sourceBranch: branch,
        targetBranch: "main",
        headSha: "a".repeat(40),
        draft: false,
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
    };
    const providers = { get: () => provider };
    const loadConfig = vi.fn(async () => ({}));
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[binding.binding.id, binding]]),
    } as never);

    const marker = "reply:queued-public-target";
    const publication = {
      branch,
      target: "main",
      expectedSha: "a".repeat(40),
      candidateSha: null,
      pushedSha: null,
      reviewIid: 13,
      reviewUrl: null,
      replyMarker: marker,
      replyNoteId: null,
      reviewHeadSha: null,
      dispatching: null,
      outcome: "intent" as const,
    };
    const executeSql = vi.fn(async (sql: string, values?: unknown[]) =>
      sql.includes("FROM autoworker.publications") ? { rows: [publication] }
        : sql.includes("SET state = $3") ? { rows: [{ id: queuedJob.id }] }
          : { rows: [] });
    const tx = { executeSql } as unknown as RuntimeTransaction;
    const store = { getJob: vi.fn(async () => queuedJob) };
    const attempt = {
      jobId: queuedJob.id,
      attemptId: queuedJob.attemptId!,
      signal: new AbortController().signal,
      transaction: async <T>(run: (transaction: RuntimeTransaction) => Promise<T>) => run(tx),
      settlementTransaction: async <T>(run: (transaction: RuntimeTransaction) => Promise<T>) => run(tx),
      assertQueueClaim: vi.fn(async () => undefined),
    };
    const control = {
      guardedDispatch: vi.fn((_input: unknown, preflight?: () => Promise<void>) =>
        async <T>(begin: () => Promise<T>) => {
          await preflight?.();
          return begin();
        }),
    };
    const worktrees = {
      readReply: vi.fn(async () => "A public response"),
      repositoryDirectory: vi.fn(async () => "/tmp/internal-note-publish-test"),
    };
    const publisher = new Publisher({
      store: store as never,
      config: { loadConfig } as never,
      providers: providers as never,
      control: control as never,
      worktrees: worktrees as never,
    });

    await expect(loadAuthorizedComment(queuedJob, binding, providers as never))
      .resolves.toMatchObject({ note: { internal: false } });
    const result = await publisher.resumePublication(queuedJob.id, attempt, false);

    expect(result).toBe("needs_attention");
    expect(seenVisibility).toEqual([false, true]);
    expect(provider.findOrReplyToThread.mock.calls.filter(([, , operation]) => operation.kind === "load"))
      .toHaveLength(2);
    expect(postReply).not.toHaveBeenCalled();
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("SET dispatching = $2"))).toBe(false);
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
    expect(executeSql.mock.calls.some(([sql, values]) =>
      sql.includes("SET state = $3") && values?.[2] === "needs_attention" && values?.[3] === "COMMENT_INTERNAL"))
      .toBe(true);
  });

  it("keeps public discussion content in the prompt while dropping private history", () => {
    const primary = threadNote(81, body);
    const prompt = taskPrompt(job(), context(primary, [
      threadNote(80, "PUBLIC_HISTORY_REMAINS"),
      threadNote(79, "INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT", true),
      primary,
    ]));

    expect(prompt).toContain("PUBLIC_HISTORY_REMAINS");
    expect(prompt).not.toContain("INTERNAL_NOTE_MUST_NEVER_REACH_THE_AGENT");
  });
});
