import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, repositoryKey, type ResolvedBinding } from "../../src/config/resolve.js";
import type { SourceConfig } from "../../src/config/schema.js";
import {
  botBranch,
  type PublicationRecord,
} from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import { ProviderWriteRejected, ReviewBranchConflict } from "../../src/providers/contracts.js";
import type { DispatchWrite, Review, ThreadNote } from "../../src/providers/contracts.js";
import { GitLabHttpError } from "../../src/providers/gitlab/client.js";
import * as worktree from "../../src/runner/worktree.js";
import { Publisher } from "../../src/worker/publish.js";
import { pushCandidate, remoteHead } from "../../src/worker/git.js";
import { commentDigest } from "../../src/workflows/review.js";
import { dispatchAfterChecks } from "../support/fixtures.js";

vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});
vi.mock("../../src/worker/git.js", () => ({
  pushCandidate: vi.fn(),
  remoteHead: vi.fn(async () => "a".repeat(40)),
}));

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
const sha = "a".repeat(40);
const candidateSha = "b".repeat(40);
const branch = botBranch({ workItemProjectKey: key, workItemIid: 2 });
const review: Review = {
  ref: { sourceId: source.id, projectId: 5, kind: "review", iid: 13 },
  state: "opened",
  author: { sourceId: source.id, userId: source.policy.botUserId },
  sourceProjectId: source.projectId,
  sourceBranch: branch,
  targetBranch: "main",
  headSha: sha,
  draft: false,
};
const binding = {
  revision: "revision",
  binding: { id: "feedback", workflow: "feedback", slots: { workItems: "gitlab", repository: "gitlab" } },
  enabled: true,
  workflow: { id: "feedback", action: { type: "handle_feedback" }, approval: { label: "agent:ready" } },
  profile: { id: "profile", model: "provider/model", instructions: "" },
  workItems: source,
  repository: source,
  repositoryKey: key,
  approvalWaitSeconds: 30,
} as unknown as ResolvedBinding;

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    configRevision: "revision",
    deliveryId: null,
    bindingId: binding.binding.id,
    approvalId: null,
    workItemSourceId: source.id,
    workItemProjectKey: key,
    workItemIid: 2,
    repositorySourceId: source.id,
    repositoryKey: key,
    reviewIid: 13,
    commentSubject: "review",
    noteId: 77,
    commentActorId: 17,
    commentBodySha: commentDigest("Please update this."),
    action: "follow_up",
    notBefore: new Date("2026-12-01T10:00:00Z"),
    state: "publishing",
    reasonCode: null,
    attemptId: "00000000-0000-4000-8000-000000000002",
    startedAt: new Date("2026-12-01T10:00:00Z"),
    runnerStartedAt: new Date("2026-12-01T10:00:00Z"),
    cancelRequestedAt: null,
    cancelReasonCode: null,
    runnerStoppedAt: new Date("2026-12-01T10:01:00Z"),
    completedSteps: ["pushed"],
    checkResult: "passed",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    terminalAt: null,
    ...overrides,
  };
}

function implementationJob(overrides: Partial<JobRecord> = {}) {
  return job({
    action: "implement", bindingId: "implement", approvalId: "00000000-0000-4000-8000-000000000003",
    reviewIid: null, commentSubject: null, noteId: null, commentActorId: null, commentBodySha: null,
    ...overrides,
  });
}

function publication(overrides: Partial<PublicationRecord> = {}): PublicationRecord {
  return {
    branch,
    target: "main",
    expectedSha: sha,
    candidateSha: null,
    pushedSha: sha,
    reviewIid: 13,
    reviewUrl: "https://gitlab.example.com/project/-/merge_requests/13",
    replyMarker: "reply:job-1",
    replyNoteId: null,
    reviewHeadSha: sha,
    dispatching: null,
    outcome: "intent",
    ...overrides,
  };
}

interface DatabaseState {
  job: JobRecord;
  publication: PublicationRecord;
  failJobSettlement: boolean;
  workLinkSha: string | null;
  workLinkBinding: string;
  pendingSha: string | null;
}

function database(initialJob: JobRecord, initialPublication: PublicationRecord) {
  const state: DatabaseState = {
    job: initialJob,
    publication: initialPublication,
    failJobSettlement: false,
    workLinkSha: initialPublication.expectedSha,
    workLinkBinding: "implement",
    pendingSha: initialPublication.reviewIid === null ? initialPublication.pushedSha : null,
  };
  const executeSql = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) {
      return { rows: [{ ...state.publication }] };
    }
    if (sql.includes("FROM autoworker.work_links")) {
      return state.publication.reviewIid === null ? { rows: [] } : {
        rows: [{
          branch: state.publication.branch,
          workItemSourceId: state.job.workItemSourceId,
          workItemProjectKey: state.job.workItemProjectKey,
          workItemIid: state.job.workItemIid,
          reviewIid: state.publication.reviewIid,
          implementationBindingId: state.workLinkBinding,
          targetBranch: state.publication.target,
          confirmedSha: state.workLinkSha,
        }],
      };
    }
    if (sql.includes("SET dispatching = $2")) {
      const effect = values[1] as PublicationRecord["dispatching"];
      if (state.publication.dispatching !== null || state.publication.outcome !== "intent") return { rows: [] };
      state.publication.dispatching = effect;
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("SET dispatching = NULL") && sql.includes("pushed_sha = COALESCE")) {
      state.publication.dispatching = null;
      if (values[1] === "push") state.publication.pushedSha = values[2] as string;
      if (values[1] === "draft") {
        state.publication.reviewIid = values[3] as number;
        state.publication.reviewUrl = values[4] as string | null;
        state.publication.reviewHeadSha = values[6] as string | null;
      }
      if (values[1] === "reply") state.publication.replyNoteId = values[5] as number;
      return { rows: [{ job_id: state.job.id, ...state.publication }] };
    }
    if (sql.includes("SET dispatching = NULL") && sql.includes("RETURNING")) {
      const effect = values[1] as PublicationRecord["dispatching"];
      if (state.publication.dispatching !== effect || state.publication.outcome !== "intent") return { rows: [] };
      state.publication.dispatching = null;
      if (sql.includes("outcome = 'abandoned'")) state.publication.outcome = "abandoned";
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("SET dispatching = NULL") && !sql.includes("pushed_sha = COALESCE")) {
      if (state.publication.dispatching === values[1]) state.publication.dispatching = null;
      return { rows: [] };
    }
    if (sql.includes("SET outcome = $2")) {
      state.publication.outcome = values[1] as PublicationRecord["outcome"];
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("INSERT INTO autoworker.work_links")) {
      return { rows: [{ review_iid: values[5] }] };
    }
    if (sql.includes("INSERT INTO autoworker.pending_bot_branches")) {
      if (state.pendingSha) return { rows: [] };
      state.pendingSha = values[8] as string;
      return { rows: [{ repository_key: key }] };
    }
    if (sql.includes("DELETE FROM autoworker.pending_bot_branches")) {
      if (state.pendingSha !== values[2]) return { rows: [] };
      state.pendingSha = null;
      return { rows: [{ repository_key: key }] };
    }
    if (sql.includes("FROM autoworker.pending_bot_branches")) {
      return { rows: state.pendingSha ? [{
        repositoryKey: key, branch: state.publication.branch, workItemSourceId: source.id,
        workItemProjectKey: key, workItemIid: String(state.job.workItemIid),
        implementationBindingId: state.job.bindingId, targetBranch: state.publication.target,
        confirmedSha: state.pendingSha, confirmedJobId: state.job.id, confirmedApprovalId: state.job.approvalId,
      }] : [] };
    }
    if (sql.includes("SET state = $3")) {
      if (state.failJobSettlement) throw new Error("injected terminal job update failure");
      state.job.state = values[2] as JobRecord["state"];
      state.job.reasonCode = values[3] as string;
      state.job.terminalAt = new Date();
      return { rows: [{ id: state.job.id }] };
    }
    if (sql.includes("SET completed_steps")) {
      const step = values[2] as string;
      if (!state.job.completedSteps.includes(step)) state.job.completedSteps.push(step);
      return { rows: [] };
    }
    return { rows: [] };
  });
  const tx = { executeSql } as unknown as RuntimeTransaction;
  const withTransaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => {
    const beforeJob = { ...state.job, completedSteps: [...state.job.completedSteps] };
    const beforePublication = { ...state.publication };
    const beforePending = state.pendingSha;
    try {
      return await action(tx);
    } catch (error) {
      state.job = beforeJob;
      state.publication = beforePublication;
      state.pendingSha = beforePending;
      throw error;
    }
  };
  const store = {
    getJob: vi.fn(async () => ({ ...state.job, completedSteps: [...state.job.completedSteps] })),
  };
  const attempt = {
    jobId: state.job.id,
    attemptId: state.job.attemptId!,
    signal: new AbortController().signal,
    transaction: withTransaction,
    settlementTransaction: withTransaction,
    assertQueueClaim: vi.fn(async () => undefined),
  };
  return { state, executeSql, tx, store, attempt };
}

function providerHarness(options: {
  writeEffect: "draft" | "reply";
  writeError?: Error;
  rejectBeforeDispatch?: boolean;
  observationError?: Error;
  observedReply?: ThreadNote;
  observedDraft?: Review;
  draftReview?: Review;
  observedReview?: Review;
  onReject?: () => void;
}): { provider: Record<string, ReturnType<typeof vi.fn>>; guardedDispatch: ReturnType<typeof vi.fn> } {
  const originalNote: ThreadNote = {
    id: 77,
    author: { sourceId: source.id, userId: 17 },
    body: "Please update this.",
    system: false,
    internal: false,
    edited: false,
  };
  const replyNote: ThreadNote = {
    id: 88,
    author: { sourceId: source.id, userId: source.policy.botUserId },
    body: "A reply.",
    system: false,
    internal: false,
    edited: false,
  };
  const guardedDispatch = vi.fn(dispatchAfterChecks);
  const provider = {
    repositoryAccess: vi.fn(async () => ({
      defaultBranch: "main",
      credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
    })),
    findOpenReviewByBranch: vi.fn(async () => options.observedDraft ?? options.observedReview ?? null),
    loadReview: vi.fn(async () => options.observedReview ?? review),
    createDraftReview: vi.fn(async (_source: SourceConfig, _draft: unknown, dispatch: <T>(begin: () => Promise<T>) => Promise<T>) => {
      if (options.rejectBeforeDispatch && options.writeError) throw options.writeError;
      return dispatch(async () => {
        if (options.writeError) options.onReject?.();
        if (options.writeError) throw options.writeError;
        return options.draftReview ?? review;
      });
    }),
    findOrReplyToThread: vi.fn(async (_source: SourceConfig, _ref: unknown, operation: {
      kind: "load" | "find_reply" | "reply";
      dispatch?: <T>(begin: () => Promise<T>) => Promise<T>;
    }) => {
      if (operation.kind === "load") return { kind: "thread" as const, thread: {
        id: "thread-1",
        subject: review.ref,
        individualNote: false,
        notes: [originalNote],
      }, note: originalNote };
      if (operation.kind === "find_reply") {
        if (options.observationError) throw options.observationError;
        return options.observedReply
          ? { kind: "reply" as const, note: options.observedReply, existing: true }
          : { kind: "reply_not_found" as const };
      }
      if (!operation.dispatch) throw new Error("Missing reply dispatch.");
      if (options.rejectBeforeDispatch && options.writeError) throw options.writeError;
      return operation.dispatch(async () => {
        if (options.writeError) options.onReject?.();
        if (options.writeError) throw options.writeError;
        return { kind: "reply" as const, note: replyNote, existing: false };
      });
    }),
  };
  return { provider, guardedDispatch };
}

function makePublisher(options: {
  initialJob?: JobRecord;
  initialPublication?: PublicationRecord;
  providerOptions: Parameters<typeof providerHarness>[0];
}) {
  const databaseFixture = database(
    options.initialJob ?? job(),
    options.initialPublication ?? publication(),
  );
  const harness = providerHarness({
    ...options.providerOptions,
  });
  const providers = { get: () => harness.provider };
  const implementation: ResolvedBinding = {
    ...binding,
    binding: { ...binding.binding, id: "implement", workflow: "implement" },
    workflow: { ...binding.workflow, id: "implement", action: { type: "implement" } },
  };
  vi.mocked(resolveConfig).mockReturnValue({
    bindings: new Map([[binding.binding.id, binding], ["implement", implementation]]),
  } as never);
  const worktrees = {
    readReply: vi.fn(async () => "A reply."),
    fetchBase: vi.fn(),
    repositoryDirectory: vi.fn(async () => "/tmp/publication-rejection-test"),
    candidateAvailable: vi.fn(async () => true),
    pushRejectedBeforeUpdate: vi.fn(async () => false),
    pushReportedHttp403: vi.fn(async () => false),
    pushRejectionPath: vi.fn(() => "/tmp/publication-rejection-test/push-rejected"),
  };
  const newPublisher = () => new Publisher({
    store: databaseFixture.store as never,
    config: { loadConfig: vi.fn(async () => ({})) } as never,
    control: { guardedDispatch: harness.guardedDispatch } as never,
    providers: providers as never,
    worktrees: worktrees as never,
  });
  return {
    ...databaseFixture, provider: harness.provider, publisher: newPublisher(), newPublisher,
    guardedDispatch: harness.guardedDispatch, worktrees,
  };
}

function pushFixture(dispatching: "push" | null) {
  return makePublisher({
    initialJob: implementationJob({ completedSteps: [] }),
    initialPublication: publication({
      expectedSha: null, candidateSha, pushedSha: null, reviewIid: null,
      reviewUrl: null, reviewHeadSha: null, replyMarker: null, dispatching,
    }),
    providerOptions: { writeEffect: "draft", draftReview: { ...review, headSha: candidateSha } },
  });
}

describe("publication rejection settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(remoteHead).mockReset().mockResolvedValue(sha);
  });

  async function reconcile(fixture: ReturnType<typeof makePublisher>, mode: "active" | "settled") {
    if (mode === "active") {
      return fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false);
    }
    await fixture.publisher.reconcileSettled(fixture.tx, fixture.state.job);
  }

  it.each([
    {
      name: "candidate without a confirmed push",
      initialPublication: publication({
        expectedSha: null, candidateSha, pushedSha: null, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      effects: ["push", "draft"],
    },
    {
      name: "adopted head with a newer candidate",
      initialPublication: publication({
        expectedSha: sha, candidateSha, pushedSha: sha, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      effects: ["push", "draft"],
    },
    {
      name: "confirmed push without a draft",
      initialPublication: publication({
        candidateSha: null, pushedSha: sha, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      effects: ["draft"],
    },
    {
      name: "linked push with an outstanding reply",
      initialPublication: publication({
        candidateSha: sha, pushedSha: sha, reviewIid: 13,
        replyMarker: "reply:active-order", replyNoteId: null,
      }),
      effects: ["reply"],
    },
    {
      name: "confirmed reply only",
      initialPublication: publication({
        candidateSha: null, pushedSha: null, reviewIid: null, replyMarker: "reply:already-done",
        replyNoteId: 88,
      }),
      effects: [],
    },
  ] as const)("uses the expected active effect order for $name", async scenario => {
    const fixture = makePublisher({
      initialPublication: scenario.initialPublication,
      providerOptions: { writeEffect: "reply" },
    });
    const order: string[] = [];
    const active = fixture.publisher as unknown as {
      push: () => Promise<void>;
      createDraft: () => Promise<void>;
      reply: () => Promise<void>;
    };
    vi.spyOn(active, "push").mockImplementation(async () => {
      order.push("push");
      if (!fixture.state.publication.candidateSha) throw new Error("Missing candidate.");
      fixture.state.publication.pushedSha = fixture.state.publication.candidateSha;
    });
    vi.spyOn(active, "createDraft").mockImplementation(async () => {
      order.push("draft");
      fixture.state.publication.reviewIid = 13;
      fixture.state.publication.reviewHeadSha = fixture.state.publication.pushedSha;
    });
    vi.spyOn(active, "reply").mockImplementation(async () => {
      order.push("reply");
      fixture.state.publication.replyNoteId = 88;
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("succeeded");

    expect(order).toEqual(scenario.effects);
  });

  it.each([
    {
      name: "candidate without a confirmed push",
      initialPublication: publication({
        expectedSha: null, candidateSha, pushedSha: null, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      initialJob: job(),
      state: "failed",
      reason: "PUBLICATION_NOT_DISPATCHED",
    },
    {
      name: "adopted head with a newer candidate",
      initialPublication: publication({
        expectedSha: sha, candidateSha, pushedSha: sha, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      initialJob: job(),
      state: "needs_attention",
      reason: "PUBLICATION_INCOMPLETE",
    },
    {
      name: "confirmed push without a draft",
      initialPublication: publication({
        candidateSha: null, pushedSha: sha, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      initialJob: job(),
      state: "needs_attention",
      reason: "PUBLICATION_INCOMPLETE",
    },
    {
      name: "linked push with an outstanding reply",
      initialPublication: publication({
        candidateSha: sha, pushedSha: sha, reviewIid: 13, replyMarker: "reply:settled-order",
        replyNoteId: null,
      }),
      initialJob: job(),
      state: "needs_attention",
      reason: "PUBLICATION_INCOMPLETE",
    },
    {
      name: "confirmed reply only",
      initialPublication: publication({
        candidateSha: null, pushedSha: null, reviewIid: null, replyMarker: "reply:already-done",
        replyNoteId: 88,
      }),
      initialJob: job(),
      state: "succeeded",
      reason: "PUBLICATION_COMPLETE",
    },
    {
      name: "cancellation after a confirmed push",
      initialPublication: publication({
        candidateSha: sha, pushedSha: sha, reviewIid: null,
        reviewUrl: null, reviewHeadSha: null, replyMarker: null, replyNoteId: null,
      }),
      initialJob: job({
        state: "cancel_requested", reasonCode: "MANUAL_CANCEL",
        runnerStoppedAt: new Date("2026-12-01T10:01:00Z"),
      }),
      state: "cancelled",
      reason: "MANUAL_CANCEL",
    },
  ] as const)("settles without writing for $name", async scenario => {
    const fixture = makePublisher({
      initialJob: scenario.initialJob,
      initialPublication: scenario.initialPublication,
      providerOptions: { writeEffect: "reply" },
    });

    await fixture.publisher.reconcileSettled(fixture.tx, fixture.state.job);

    expect(fixture.state.job).toMatchObject({ state: scenario.state, reasonCode: scenario.reason });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
    expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
      (operation as { kind: string }).kind === "reply")).toHaveLength(0);
    if (scenario.name === "cancellation after a confirmed push") {
      expect(fixture.state.publication).toMatchObject({ pushedSha: sha, reviewIid: null, outcome: "confirmed" });
    }
  });

  it.each(["active", "settled"] as const)("%s recovery preserves an unknown armed push", async mode => {
    const fixture = pushFixture("push");
    vi.mocked(remoteHead).mockResolvedValue(null);

    if (mode === "active") {
      await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("retry");
      expect(fixture.state.job.terminalAt).toBeNull();
      expect(fixture.state.publication).toMatchObject({ dispatching: "push", outcome: "intent" });
    }
    await reconcile(fixture, mode);

    expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: "PUSH_NOT_CONFIRMED" });
    expect(fixture.state.publication).toMatchObject({
      candidateSha, pushedSha: null, dispatching: "push", outcome: "ambiguous",
    });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    expect(pushCandidate).not.toHaveBeenCalled();
  });

  it.each(["active", "settled"] as const)("%s recovery reports a push 403 without replaying or clearing it", async mode => {
    const fixture = pushFixture(null);
    vi.mocked(remoteHead).mockResolvedValue(null);
    const submit = vi.fn(async () => {
      fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
      throw new Error("Trusted Git operation failed.");
    });
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(submit));

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("retry");
    expect(fixture.state.publication).toMatchObject({ dispatching: "push", outcome: "intent" });
    expect(fixture.state.job.terminalAt).toBeNull();
    fixture.publisher = fixture.newPublisher();
    await reconcile(fixture, mode);

    expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: "GIT_PUSH_HTTP_403" });
    expect(fixture.state.publication).toMatchObject({
      candidateSha, pushedSha: null, dispatching: "push", outcome: "ambiguous",
    });
    expect(submit).toHaveBeenCalledOnce();
    expect(pushCandidate).toHaveBeenCalledOnce();
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
  });

  it("prioritizes a later confirmed push over an HTTP 403 hint", async () => {
    const fixture = pushFixture("push");
    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    vi.mocked(remoteHead).mockResolvedValueOnce(null).mockResolvedValue(candidateSha);

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("retry");
    await expect(fixture.newPublisher().resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("succeeded");
    expect(fixture.state.publication).toMatchObject({ pushedSha: candidateSha, outcome: "confirmed", dispatching: null });
    expect(pushCandidate).not.toHaveBeenCalled();
    expect(fixture.provider.createDraftReview).toHaveBeenCalledOnce();
  });

  it("recognizes the candidate under a newer remote commit despite a 403 hint", async () => {
    const fixture = pushFixture("push");
    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    const newerHead = "c".repeat(40);
    vi.mocked(remoteHead).mockResolvedValue(newerHead);
    fixture.worktrees.fetchBase.mockResolvedValue({ sha: newerHead, defaultBranch: "main" });
    using git = vi.spyOn(worktree, "workerGit").mockResolvedValue(Buffer.from(`${candidateSha}\n`));

    await reconcile(fixture, "settled");

    expect(git).toHaveBeenCalledWith(expect.any(String), ["merge-base", candidateSha, newerHead]);
    expect(fixture.state.publication).toMatchObject({ pushedSha: candidateSha, dispatching: null });
    expect(fixture.state.job.reasonCode).toBe("PUBLICATION_INCOMPLETE");
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    expect(pushCandidate).not.toHaveBeenCalled();
  });

  it("preserves an unavailable push observation despite an HTTP 403 hint", async () => {
    const fixture = pushFixture("push");
    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    vi.mocked(remoteHead).mockRejectedValueOnce(new Error("read failed"));

    await reconcile(fixture, "settled");
    expect(fixture.state.job.reasonCode).toBe("PUBLICATION_READ_UNAVAILABLE");
    expect(fixture.state.publication).toMatchObject({ dispatching: "push", outcome: "ambiguous" });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it("retains the cancellation cause when an unresolved push reports HTTP 403", async () => {
    const fixture = pushFixture("push");
    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    fixture.state.job.state = "cancel_requested";
    fixture.state.job.cancelReasonCode = "MANUAL_CANCEL";
    vi.mocked(remoteHead).mockResolvedValue(null);

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("needs_attention");
    expect(fixture.state.job).toMatchObject({ reasonCode: "GIT_PUSH_HTTP_403", cancelReasonCode: "MANUAL_CANCEL" });
    expect(fixture.state.publication).toMatchObject({ dispatching: "push", outcome: "ambiguous" });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it.each(["active", "settled"] as const)("%s recovery records a lost draft response found by observation", async mode => {
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({
        candidateSha: sha,
        pushedSha: sha,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: null,
        dispatching: "draft",
      }),
      providerOptions: { writeEffect: "draft", observedDraft: review },
    });

    await expect(reconcile(fixture, mode)).resolves.toBe(mode === "active" ? "succeeded" : undefined);

    expect(fixture.state.publication).toMatchObject({
      pushedSha: sha, reviewIid: review.ref.iid, dispatching: null, outcome: "confirmed",
    });
    expect(fixture.state.job.completedSteps).toEqual(["pushed", "draft_created"]);
    expect(fixture.state.pendingSha).toBeNull();
    expect(fixture.executeSql.mock.calls.filter(([sql]) =>
      typeof sql === "string" && sql.includes("pushed_sha = COALESCE"))).toHaveLength(1);
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it.each(["active", "settled"] as const)("%s recovery records a found reply marker exactly once", async mode => {
    const observed: ThreadNote = {
      id: 99,
      author: { sourceId: source.id, userId: source.policy.botUserId },
      body: "Observed reply.",
      system: false,
      internal: false,
    };
    const fixture = makePublisher({
      initialPublication: publication({
        candidateSha: null,
        pushedSha: sha,
        reviewIid: 13,
        replyMarker: "reply:lost-response",
        replyNoteId: null,
        dispatching: "reply",
      }),
      providerOptions: { writeEffect: "reply", observedReply: observed },
    });

    await expect(reconcile(fixture, mode)).resolves.toBe(mode === "active" ? "succeeded" : undefined);

    expect(fixture.state.publication).toMatchObject({
      replyMarker: "reply:lost-response", replyNoteId: observed.id, dispatching: null, outcome: "confirmed",
    });
    expect(fixture.executeSql.mock.calls.filter(([sql]) =>
      typeof sql === "string" && sql.includes("pushed_sha = COALESCE"))).toHaveLength(1);
    expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
      (operation as { kind: string }).kind === "reply")).toHaveLength(0);
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it.each([
    { name: "unavailable read", error: new Error("provider read unavailable"), reason: "PUBLICATION_READ_UNAVAILABLE" },
    { name: "successful read with no effect", error: null, reason: "PUBLICATION_RESULT_UNKNOWN" },
  ] as const)("distinguishes a $name during active and settled recovery", async scenario => {
    for (const mode of ["active", "settled"] as const) {
      const fixture = makePublisher({
        initialPublication: publication({
          pushedSha: sha,
          reviewIid: null,
          reviewUrl: null,
          reviewHeadSha: null,
          dispatching: "draft",
          outcome: "ambiguous",
        }),
        providerOptions: { writeEffect: "draft" },
      });
      if (scenario.error) fixture.provider.findOpenReviewByBranch.mockRejectedValueOnce(scenario.error);

      await reconcile(fixture, mode);

      expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: scenario.reason });
      expect(fixture.state.publication).toMatchObject({
        dispatching: "draft", outcome: "ambiguous", reviewIid: null,
      });
      expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
      expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    }
  });

  it.each(["active", "settled"] as const)("%s recovery settles a proven pre-push refusal as conflict", async mode => {
    const fixture = pushFixture("push");
    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    fixture.worktrees.pushRejectedBeforeUpdate.mockResolvedValue(true);

    await reconcile(fixture, mode);

    expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: "REMOTE_BRANCH_CHANGED" });
    expect(fixture.state.publication).toMatchObject({
      dispatching: null, outcome: "conflict", pushedSha: null,
    });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    expect(pushCandidate).not.toHaveBeenCalled();
  });

  it.each([
    { name: "success", outcome: "confirmed", observedSha: candidateSha, losesResponse: false },
    { name: "lost response with the push observed remotely", outcome: "confirmed", observedSha: candidateSha, losesResponse: true },
    { name: "uncertain response with no observed push", outcome: "ambiguous", observedSha: null, losesResponse: true },
  ] as const)("reconciles a push: $name without replaying an uncertain write", async scenario => {
    const fixture = pushFixture(null);
    const beginPush = vi.fn(async () => {
      if (scenario.losesResponse) throw new Error("push response was lost");
    });
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(beginPush));
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValueOnce(null).mockResolvedValue(scenario.observedSha);

    const result = await fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false);

    expect(result).toBe(scenario.outcome === "confirmed" ? "succeeded" : "needs_attention");
    expect(beginPush).toHaveBeenCalledOnce();
    expect(pushCandidate).toHaveBeenCalledOnce();
    if (scenario.outcome === "confirmed") {
      expect(fixture.state.publication).toMatchObject({
        candidateSha,
        pushedSha: candidateSha,
        reviewIid: review.ref.iid,
        outcome: "confirmed",
        dispatching: null,
      });
      expect(fixture.provider.createDraftReview).toHaveBeenCalledOnce();
    } else {
      expect(fixture.state.job.reasonCode).toBe("PUSH_NOT_CONFIRMED");
      expect(fixture.state.publication).toMatchObject({
        candidateSha,
        pushedSha: null,
        outcome: "ambiguous",
        dispatching: "push",
      });
      expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
      expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    }
  });

  it("blocks a restarted implementation when the link belongs to another binding", async () => {
    const begin = vi.fn(async () => undefined);
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _path, dispatch,
    ) => dispatch(begin));
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({ candidateSha, pushedSha: null, replyMarker: null }),
      providerOptions: { writeEffect: "draft", observedReview: review },
    });
    fixture.state.workLinkBinding = "other";
    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");
    expect(fixture.state.job.reasonCode).toBe("WORK_LINK_CONFLICT");
    expect(begin).not.toHaveBeenCalled();
    expect(fixture.state.publication.dispatching).toBeNull();
  });

  it("blocks a restarted stale linked intent without dispatching a push", async () => {
    const beginPush = vi.fn(async () => undefined);
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(beginPush));
    const fixture = makePublisher({
      initialJob: job({
        action: "follow_up",
        reviewIid: review.ref.iid,
        commentSubject: "review",
        noteId: 77,
        commentActorId: 17,
        commentBodySha: commentDigest("Please update this."),
      }),
      initialPublication: publication({
        expectedSha: sha,
        candidateSha,
        pushedSha: null,
        reviewIid: review.ref.iid,
        replyMarker: null,
      }),
      providerOptions: { writeEffect: "draft" },
    });
    fixture.state.workLinkSha = "c".repeat(40);

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job.reasonCode).toBe("WORK_LINK_CONFLICT");
    expect(fixture.state.publication).toMatchObject({ dispatching: null, pushedSha: null, outcome: "conflict" });
    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    expect(beginPush).not.toHaveBeenCalled();
  });

  it("blocks a linked push if branch discovery becomes ambiguous before dispatch", async () => {
    const beginPush = vi.fn(async () => undefined);
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(beginPush));
    const fixture = makePublisher({
      initialJob: job({
        action: "follow_up",
        reviewIid: review.ref.iid,
      }),
      initialPublication: publication({
        candidateSha,
        pushedSha: null,
        reviewIid: review.ref.iid,
        replyMarker: null,
      }),
      providerOptions: { writeEffect: "draft", observedReview: review },
    });
    fixture.provider.findOpenReviewByBranch.mockRejectedValueOnce(new ReviewBranchConflict());

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job.reasonCode).toBe("WORK_LINK_CONFLICT");
    expect(fixture.provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branch);
    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    expect(beginPush).not.toHaveBeenCalled();
    expect(fixture.state.publication).toMatchObject({ dispatching: null, pushedSha: null, outcome: "conflict" });
  });

  it("observes an already armed push before applying any new-write preflight", async () => {
    const pushJob = implementationJob({
      completedSteps: [],
      state: "cancel_requested",
      reasonCode: "APPROVAL_LABEL_REMOVED",
    });
    const fixture = makePublisher({
      initialJob: pushJob,
      initialPublication: publication({
        branch: botBranch(pushJob),
        expectedSha: null,
        candidateSha,
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: null,
        dispatching: "push",
      }),
      providerOptions: { writeEffect: "draft" },
    });
    vi.mocked(remoteHead).mockResolvedValue(candidateSha);

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("cancelled");

    expect(fixture.state.publication).toMatchObject({
      dispatching: null, pushedSha: candidateSha, outcome: "confirmed",
    });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
    expect(pushCandidate).not.toHaveBeenCalled();
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
  });

  it("settles a trusted pre-push rejection as a remote-head conflict without creating a draft", async () => {
    const fixture = makePublisher({
      initialJob: implementationJob({ completedSteps: [] }),
      initialPublication: publication({
        expectedSha: null,
        candidateSha,
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: null,
      }),
      providerOptions: { writeEffect: "draft" },
    });
    const beginPush = vi.fn(async () => { throw new Error("pre-push rejected the stale remote head"); });
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(beginPush));
    vi.mocked(remoteHead).mockReset();
    vi.mocked(remoteHead).mockResolvedValueOnce(null);
    fixture.worktrees.pushRejectedBeforeUpdate.mockResolvedValue(true);

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job.reasonCode).toBe("REMOTE_BRANCH_CHANGED");
    expect(beginPush).toHaveBeenCalledOnce();
    expect(fixture.worktrees.pushRejectedBeforeUpdate).toHaveBeenCalledOnce();
    expect(fixture.state.publication).toMatchObject({ dispatching: null, outcome: "conflict", pushedSha: null });
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
  });

  it("fails and abandons a rejected reply when the job has no prior effects", async () => {
    const fixture = makePublisher({
      initialJob: job({ completedSteps: [] }),
      initialPublication: publication({
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        candidateSha: null,
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("VALIDATION_REJECTED"),
      },
    });
    fixture.state.publication.replyMarker = "reply:job-1";

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false)).resolves.toBe("failed");

    expect(fixture.state.job).toMatchObject({ state: "failed", reasonCode: "PROVIDER_VALIDATION_REJECTED" });
    expect(fixture.state.publication).toMatchObject({ outcome: "abandoned", dispatching: null, pushedSha: null });
    expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
      (operation as { kind: string }).kind === "reply")).toHaveLength(1);
    expect(fixture.guardedDispatch).toHaveBeenCalledTimes(1);
  });

  it("publishes a follow-up reply on the original review discussion after validating the same MR head", async () => {
    const fixture = makePublisher({
      initialJob: job({
        action: "follow_up",
        reviewIid: review.ref.iid,
        commentSubject: "review",
        noteId: 77,
        commentActorId: 17,
        commentBodySha: commentDigest("Please update this."),
      }),
      initialPublication: publication({
        pushedSha: sha,
        reviewIid: review.ref.iid,
        replyMarker: "reply:original-review-note",
      }),
      providerOptions: { writeEffect: "reply" },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("succeeded");

    expect(fixture.provider.loadReview).toHaveBeenCalledWith(source, review.ref);
    expect(fixture.provider.findOrReplyToThread).toHaveBeenCalledWith(
      source,
      { subject: review.ref, noteId: 77 },
      expect.objectContaining({ kind: "reply", marker: "reply:original-review-note" }),
    );
    expect(fixture.state.publication).toMatchObject({
      reviewIid: review.ref.iid,
      pushedSha: sha,
      replyNoteId: 88,
      outcome: "confirmed",
    });
  });

  it.each([null, candidateSha])("blocks draft submission for an unverified pending SHA (%s)", async pendingSha => {
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({ reviewIid: null, reviewUrl: null, reviewHeadSha: null, replyMarker: null }),
      providerOptions: { writeEffect: "draft" },
    });
    fixture.state.pendingSha = pendingSha;
    const submitDraft = vi.fn(async () => review);
    fixture.provider.createDraftReview.mockImplementationOnce(
      (_source: SourceConfig, _draft: unknown, dispatch: DispatchWrite) => dispatch(submitDraft),
    );

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt))
      .resolves.toBe("needs_attention");
    expect(submitDraft).not.toHaveBeenCalled();
    expect(fixture.state.job.reasonCode).toBe("PENDING_BRANCH_OWNERSHIP_CONFLICT");
    expect(fixture.state.publication).toMatchObject({ dispatching: null, outcome: "conflict", pushedSha: sha });
    expect(fixture.state.pendingSha).toBe(pendingSha);
  });

  it.each(["draft", "reply"] as const)("marks rejected %s for a pushed change as needs_attention", async effect => {
    const draft = effect === "draft";
    const submitted = vi.fn();
    const fixture = makePublisher({
      initialJob: draft ? implementationJob() : job(),
      initialPublication: publication(draft
        ? {
          candidateSha: sha,
          pushedSha: sha,
          reviewIid: null,
          reviewUrl: null,
          replyMarker: "reply:already-confirmed",
          replyNoteId: 66,
          reviewHeadSha: null,
        }
        : {
          candidateSha: null,
          pushedSha: sha,
          reviewIid: 13,
          replyMarker: "reply:follow-up",
          replyNoteId: null,
          reviewHeadSha: sha,
        }),
      providerOptions: {
        writeEffect: effect,
        writeError: new ProviderWriteRejected("AUTHORIZATION_REJECTED"),
        onReject: submitted,
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt))
      .resolves.toBe("needs_attention");

    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    expect(submitted).toHaveBeenCalledOnce();
    expect(fixture.state.job).toMatchObject({
      state: "needs_attention",
      reasonCode: "PROVIDER_AUTHORIZATION_REJECTED",
      completedSteps: ["pushed"],
    });
    expect(fixture.state.publication).toMatchObject({
      outcome: "abandoned",
      dispatching: null,
      pushedSha: sha,
      reviewIid: draft ? null : 13,
    });
    if (effect === "draft") {
      expect(fixture.state.publication).toMatchObject({
        branch,
        target: "main",
        expectedSha: sha,
        candidateSha: sha,
        pushedSha: sha,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: "reply:already-confirmed",
        replyNoteId: 66,
        outcome: "abandoned",
        dispatching: null,
      });
      expect(fixture.provider.createDraftReview).toHaveBeenCalledTimes(1);
    } else {
      expect(fixture.state.publication).toMatchObject({
        branch,
        target: "main",
        expectedSha: sha,
        candidateSha: null,
        pushedSha: sha,
        reviewIid: 13,
        reviewUrl: "https://gitlab.example.com/project/-/merge_requests/13",
        reviewHeadSha: sha,
        replyMarker: "reply:follow-up",
        replyNoteId: null,
        outcome: "abandoned",
        dispatching: null,
      });
      expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
        (operation as { kind: string }).kind === "reply")).toHaveLength(1);
    }
  });

  it.each(["draft", "reply"] as const)("keeps an ambiguous %s fenced for reconciliation", async effect => {
    const draft = effect === "draft";
    const submitted = vi.fn();
    const fixture = makePublisher({
      initialJob: draft ? implementationJob() : job(),
      initialPublication: publication(draft
        ? { candidateSha: sha, pushedSha: sha, reviewIid: null, replyMarker: null }
        : { pushedSha: null, reviewIid: null, reviewUrl: null, replyMarker: "reply:ambiguous" }),
      providerOptions: {
        writeEffect: effect,
        writeError: new GitLabHttpError(502, "POST"),
        onReject: submitted,
      },
    });

    fixture.worktrees.pushReportedHttp403.mockResolvedValue(true);
    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("retry");
    expect(fixture.state.job.terminalAt).toBeNull();
    expect(fixture.state.publication).toMatchObject({ dispatching: effect, outcome: "intent" });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    expect(submitted).toHaveBeenCalledOnce();
    expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: "PUBLICATION_RESULT_UNKNOWN" });
    expect(fixture.state.publication).toMatchObject({ outcome: "ambiguous", dispatching: effect });
    if (effect === "draft") {
      expect(fixture.provider.createDraftReview).toHaveBeenCalledTimes(1);
    } else {
      expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
        (operation as { kind: string }).kind === "reply")).toHaveLength(1);
    }
  });

  it("confirms a draft that becomes visible on a later attempt without resubmitting it", async () => {
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({
        candidateSha: sha, reviewIid: null, reviewUrl: null, reviewHeadSha: null, replyMarker: null,
      }),
      providerOptions: { writeEffect: "draft", writeError: new Error("draft response lost") },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("retry");
    expect(fixture.state.publication).toMatchObject({ dispatching: "draft", reviewIid: null });
    fixture.provider.findOpenReviewByBranch.mockResolvedValue({ ...review, draft: true });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("succeeded");
    expect(fixture.state.publication).toMatchObject({
      reviewIid: review.ref.iid, dispatching: null, outcome: "confirmed",
    });
    expect(fixture.provider.createDraftReview).toHaveBeenCalledOnce();
    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
  });

  it("settles an unseen reply without retrying when cancellation arrives during the read", async () => {
    const fixture = makePublisher({
      initialPublication: publication({ dispatching: "reply" }),
      providerOptions: { writeEffect: "reply" },
    });
    fixture.provider.findOrReplyToThread.mockImplementationOnce(async () => {
      fixture.state.job.state = "cancel_requested";
      return { kind: "reply_not_found" };
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt)).resolves.toBe("needs_attention");
    expect(fixture.state.job.reasonCode).toBe("PUBLICATION_RESULT_UNKNOWN");
    expect(fixture.state.publication).toMatchObject({ dispatching: "reply", outcome: "ambiguous" });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it("reconciles an observed draft after a lost response without submitting a duplicate", async () => {
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({
        candidateSha: sha,
        pushedSha: sha,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: null,
        replyNoteId: null,
        dispatching: "draft",
        outcome: "ambiguous",
      }),
      providerOptions: { writeEffect: "draft", observedDraft: review },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("succeeded");

    expect(fixture.provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branch);
    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
    expect(fixture.state.publication).toMatchObject({
      pushedSha: sha,
      reviewIid: review.ref.iid,
      reviewUrl: review.url ?? null,
      reviewHeadSha: sha,
      dispatching: null,
      outcome: "confirmed",
    });
  });

  it.each(["review targeting release", "ambiguous reviews"] as const)(
    "blocks a new push when branch discovery finds %s during publication preflight",
    async scenario => {
      const beginPush = vi.fn(async () => undefined);
      vi.mocked(pushCandidate).mockImplementationOnce(async (
        _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
      ) => dispatch(beginPush));
      const fixture = makePublisher({
        initialJob: implementationJob({ completedSteps: [] }),
        initialPublication: publication({
          target: "main",
          expectedSha: sha,
          candidateSha,
          pushedSha: null,
          reviewIid: null,
          reviewUrl: null,
          reviewHeadSha: null,
          replyMarker: null,
          replyNoteId: null,
        }),
        providerOptions: { writeEffect: "draft" },
      });
      fixture.provider.findOpenReviewByBranch.mockResolvedValueOnce(null);
      if (scenario === "review targeting release") {
        fixture.provider.findOpenReviewByBranch.mockResolvedValueOnce({ ...review, targetBranch: "release" });
      } else {
        fixture.provider.findOpenReviewByBranch.mockRejectedValueOnce(new ReviewBranchConflict());
      }

      // Simulate the earlier branch verification that found no review. The
      // publication fence must independently rediscover before dispatch.
      const branchLookup = fixture.provider.findOpenReviewByBranch as unknown as
        (configuredSource: SourceConfig, sourceBranch: string) => Promise<Review | null>;
      await expect(branchLookup(source, branch)).resolves.toBeNull();
      await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
        .resolves.toBe("needs_attention");

      expect(fixture.state.job.reasonCode).toBe("REVIEW_ALREADY_EXISTS");
      expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
      expect(beginPush).not.toHaveBeenCalled();
      expect(fixture.state.publication.dispatching).toBeNull();
    },
  );

  it("stops a follow-up push when the linked MR closed after checkout", async () => {
    const beginPush = vi.fn(async () => undefined);
    vi.mocked(pushCandidate).mockImplementationOnce(async (
      _cache, _credential, _branch, _expectedSha, _candidate, _rejectionPath, dispatch,
    ) => dispatch(beginPush));
    const closedReview = { ...review, state: "closed" as const };
    const fixture = makePublisher({
      initialJob: job({
        action: "follow_up",
        reviewIid: review.ref.iid,
        commentSubject: "review",
        noteId: 77,
        commentActorId: 17,
        commentBodySha: commentDigest("Please update this."),
      }),
      initialPublication: publication({
        candidateSha: "b".repeat(40),
        pushedSha: null,
        reviewIid: review.ref.iid,
        replyMarker: "reply:closed-review",
      }),
      providerOptions: { writeEffect: "reply", observedReview: closedReview },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branch);
    expect(fixture.provider.loadReview).not.toHaveBeenCalled();
    expect(fixture.state.job.reasonCode).toBe("REVIEW_CHANGED_OR_CLOSED");
    expect(fixture.provider.findOrReplyToThread).toHaveBeenCalledWith(
      source,
      { subject: review.ref, noteId: 77 },
      expect.objectContaining({ kind: "load" }),
    );
    expect(fixture.guardedDispatch).toHaveBeenCalledOnce();
    expect(pushCandidate).toHaveBeenCalledOnce();
    expect(beginPush).not.toHaveBeenCalled();
  });

  it("reports a confirmed push after cancellation without creating its draft", async () => {
    const fixture = makePublisher({
      initialJob: job({
        state: "cancel_requested",
        reasonCode: "APPROVAL_LABEL_REMOVED",
        completedSteps: ["pushed"],
      }),
      initialPublication: publication({
        candidateSha: "b".repeat(40),
        pushedSha: sha,
        reviewIid: null,
        reviewUrl: null,
        reviewHeadSha: null,
        replyMarker: null,
        replyNoteId: null,
      }),
      providerOptions: { writeEffect: "draft" },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("cancelled");

    expect(fixture.provider.createDraftReview).not.toHaveBeenCalled();
    expect(fixture.state.job).toMatchObject({
      state: "cancelled",
      reasonCode: "APPROVAL_LABEL_REMOVED",
      completedSteps: ["pushed"],
    });
    expect(fixture.state.publication).toMatchObject({
      pushedSha: sha,
      reviewIid: null,
      outcome: "confirmed",
    });
  });

  it("does not settle a typed error that did not come from a submitted response", async () => {
    const fixture = makePublisher({
      initialJob: implementationJob(),
      initialPublication: publication({
        candidateSha: sha,
        pushedSha: sha,
        reviewIid: null,
        replyMarker: null,
      }),
      providerOptions: {
        writeEffect: "draft",
        rejectBeforeDispatch: true,
        writeError: new ProviderWriteRejected("VALIDATION_REJECTED"),
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job.reasonCode).toBe("PUBLICATION_RETRIES_EXHAUSTED");
    expect(fixture.provider.createDraftReview).toHaveBeenCalledOnce();
    expect(pushCandidate).not.toHaveBeenCalled();
    expect(fixture.state.publication).toMatchObject({ dispatching: null, outcome: "abandoned" });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it("keeps a preexisting marker when a later observation fails", async () => {
    const fixture = makePublisher({
      initialPublication: publication({ dispatching: "reply" }),
      providerOptions: {
        writeEffect: "reply",
        observationError: new GitLabHttpError(403, "GET"),
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt))
      .resolves.toBe("retry");
    expect(fixture.state.job.terminalAt).toBeNull();
    expect(fixture.state.publication.dispatching).toBe("reply");
    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job.reasonCode).toBe("PUBLICATION_READ_UNAVAILABLE");
    expect(fixture.state.publication).toMatchObject({ dispatching: "reply", outcome: "ambiguous" });
    expect(fixture.guardedDispatch).not.toHaveBeenCalled();
  });

  it("records a later observed reply without replaying the submitted request", async () => {
    const observed: ThreadNote = {
      id: 99,
      author: { sourceId: source.id, userId: source.policy.botUserId },
      body: "Observed reply.",
      system: false,
      internal: false,
    };
    const fixture = makePublisher({
      initialPublication: publication({
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        replyMarker: "reply:uncertain",
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new GitLabHttpError(502, "POST"),
        observedReply: observed,
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("succeeded");

    expect(fixture.state.publication).toMatchObject({
      outcome: "confirmed",
      dispatching: null,
      replyNoteId: 99,
    });
    expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
      (operation as { kind: string }).kind === "reply")).toHaveLength(1);
  });

  it("does not settle a rejection under a stale attempt", async () => {
    const holder: { fixture?: ReturnType<typeof makePublisher> } = {};
    const fixture = makePublisher({
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("AUTHENTICATION_REJECTED"),
        onReject: () => holder.fixture!.store.getJob.mockResolvedValue({
          ...holder.fixture!.state.job,
          attemptId: "another-attempt",
        }),
      },
    });
    holder.fixture = fixture;

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .rejects.toThrow("runtime attempt is no longer current");

    expect(fixture.state.publication.dispatching).toBe("reply");
    expect(fixture.state.publication.outcome).toBe("intent");
  });

  it("does not clear a marker when the typed rejection does not match the selected effect", async () => {
    const holder: { fixture?: ReturnType<typeof makePublisher> } = {};
    const fixture = makePublisher({
      initialPublication: publication({
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        replyMarker: "reply:mismatch",
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("VALIDATION_REJECTED"),
        onReject: () => { holder.fixture!.state.publication.dispatching = "draft"; },
      },
    });
    holder.fixture = fixture;

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .rejects.toThrow();

    expect(fixture.state.publication.dispatching).toBe("draft");
    expect(fixture.state.publication.outcome).toBe("intent");
    expect(fixture.state.job.terminalAt).toBeNull();
  });

  it("rolls back the cleared marker and publication outcome if job settlement fails", async () => {
    const fixture = makePublisher({
      initialPublication: publication({
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        replyMarker: "reply:rollback",
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("AUTHENTICATION_REJECTED"),
      },
    });
    fixture.state.failJobSettlement = true;

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .rejects.toThrow("injected terminal job update failure");

    expect(fixture.state.publication).toMatchObject({ dispatching: "reply", outcome: "intent" });
    expect(fixture.state.job).toMatchObject({ state: "publishing", terminalAt: null });
  });

  it("preserves cancellation metadata when a definitive rejection settles", async () => {
    const holder: { fixture?: ReturnType<typeof makePublisher> } = {};
    const cancellationRequestedAt = new Date("2026-12-01T10:02:00Z");
    const fixture = makePublisher({
      initialPublication: publication({
        pushedSha: null,
        reviewIid: null,
        reviewUrl: null,
        replyMarker: "reply:cancelled",
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("VALIDATION_REJECTED"),
        onReject: () => {
          holder.fixture!.state.job.state = "cancel_requested";
          holder.fixture!.state.job.reasonCode = "MANUAL_CANCEL";
          holder.fixture!.state.job.cancelReasonCode = "MANUAL_CANCEL";
          holder.fixture!.state.job.cancelRequestedAt = cancellationRequestedAt;
        },
      },
    });
    holder.fixture = fixture;

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("cancelled");

    expect(fixture.state.job).toMatchObject({
      state: "cancelled",
      reasonCode: "MANUAL_CANCEL",
      cancelReasonCode: "MANUAL_CANCEL",
      cancelRequestedAt: cancellationRequestedAt,
    });
    expect(fixture.state.publication).toMatchObject({ outcome: "abandoned", dispatching: null });
  });

  it("keeps a confirmed push in needs_attention when a cancelled job's follow-up reply is rejected", async () => {
    const holder: { fixture?: ReturnType<typeof makePublisher> } = {};
    const cancellationRequestedAt = new Date("2026-12-01T10:02:00Z");
    const fixture = makePublisher({
      initialPublication: publication({
        pushedSha: sha,
        reviewIid: 13,
        reviewUrl: "https://gitlab.example.com/project/-/merge_requests/13",
        reviewHeadSha: sha,
        replyMarker: "reply:cancelled-after-push",
        replyNoteId: null,
      }),
      providerOptions: {
        writeEffect: "reply",
        writeError: new ProviderWriteRejected("VALIDATION_REJECTED"),
        onReject: () => {
          holder.fixture!.state.job.state = "cancel_requested";
          holder.fixture!.state.job.reasonCode = "MANUAL_CANCEL";
          holder.fixture!.state.job.cancelReasonCode = "MANUAL_CANCEL";
          holder.fixture!.state.job.cancelRequestedAt = cancellationRequestedAt;
        },
      },
    });
    holder.fixture = fixture;

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job).toMatchObject({
      state: "needs_attention",
      reasonCode: "PROVIDER_VALIDATION_REJECTED",
      cancelReasonCode: "MANUAL_CANCEL",
      cancelRequestedAt: cancellationRequestedAt,
      runnerStoppedAt: new Date("2026-12-01T10:01:00Z"),
      completedSteps: ["pushed"],
    });
    expect(fixture.state.publication).toMatchObject({
      outcome: "abandoned",
      dispatching: null,
      pushedSha: sha,
      reviewIid: 13,
      reviewUrl: "https://gitlab.example.com/project/-/merge_requests/13",
      reviewHeadSha: sha,
      replyMarker: "reply:cancelled-after-push",
      replyNoteId: null,
    });
    expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
      (operation as { kind: string }).kind === "reply")).toHaveLength(1);
  });
});
