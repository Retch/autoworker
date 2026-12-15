import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, repositoryKey, type ResolvedBinding } from "../../src/config/resolve.js";
import type { SourceConfig } from "../../src/config/schema.js";
import {
  type PublicationRecord,
} from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import { ProviderWriteRejected } from "../../src/providers/contracts.js";
import type { Review, ThreadNote } from "../../src/providers/contracts.js";
import { GitLabHttpError } from "../../src/providers/gitlab/client.js";
import { Publisher } from "../../src/worker/publish.js";
import { commentDigest } from "../../src/workflows/review.js";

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
const branch = "autoworker/project/2";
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
    replyTemplate: null,
    action: "follow_up",
    notBefore: new Date("2026-12-01T10:00:00Z"),
    state: "publishing",
    reasonCode: null,
    attemptId: "00000000-0000-4000-8000-000000000002",
    startedAt: new Date("2026-12-01T10:00:00Z"),
    runnerStartedAt: new Date("2026-12-01T10:00:00Z"),
    cancelRequestedAt: null,
    runnerStoppedAt: new Date("2026-12-01T10:01:00Z"),
    completedSteps: ["pushed"],
    checkResult: "passed",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    terminalAt: null,
    ...overrides,
  };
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
}

function database(initialJob: JobRecord, initialPublication: PublicationRecord) {
  const state: DatabaseState = {
    job: initialJob,
    publication: initialPublication,
    failJobSettlement: false,
  };
  const executeSql = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) {
      return { rows: [{ ...state.publication }] };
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
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("SET dispatching = NULL") && sql.includes("RETURNING")) {
      const effect = values[1] as PublicationRecord["dispatching"];
      if (state.publication.dispatching !== effect || state.publication.outcome !== "intent") return { rows: [] };
      state.publication.dispatching = null;
      if (sql.includes("outcome = 'abandoned'")) state.publication.outcome = "abandoned";
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("SET outcome = $2")) {
      state.publication.outcome = values[1] as PublicationRecord["outcome"];
      return { rows: [{ job_id: state.job.id }] };
    }
    if (sql.includes("SET state = $3")) {
      if (state.failJobSettlement) throw new Error("injected terminal job update failure");
      state.job.state = values[2] as JobRecord["state"];
      state.job.reasonCode = values[3] as string;
      state.job.terminalAt = new Date();
      return { rows: [{ id: state.job.id }] };
    }
    if (sql.includes("completed_steps")) return { rows: [{ id: state.job.id }] };
    return { rows: [] };
  });
  const tx = { executeSql } as unknown as RuntimeTransaction;
  const withTransaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => {
    const beforeJob = { ...state.job, completedSteps: [...state.job.completedSteps] };
    const beforePublication = { ...state.publication };
    try {
      return await action(tx);
    } catch (error) {
      state.job = beforeJob;
      state.publication = beforePublication;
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
  const guardedDispatch = vi.fn((_input: unknown, preflight?: () => Promise<void>) =>
    async <T>(begin: () => Promise<T>): Promise<T> => {
      await preflight?.();
      return begin();
    });
  const provider = {
    repositoryAccess: vi.fn(async () => ({
      defaultBranch: "main",
      credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
    })),
    findOpenReviewByBranch: vi.fn(async () => null),
    loadReview: vi.fn(async () => review),
    createDraftReview: vi.fn(async (_source: SourceConfig, _draft: unknown, dispatch: <T>(begin: () => Promise<T>) => Promise<T>) => {
      if (options.rejectBeforeDispatch && options.writeError) throw options.writeError;
      return dispatch(async () => {
        if (options.writeError) options.onReject?.();
        if (options.writeError) throw options.writeError;
        return review;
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
  vi.mocked(resolveConfig).mockReturnValue({ bindings: new Map([[binding.binding.id, binding]]) } as never);
  const publisher = new Publisher({
    store: databaseFixture.store as never,
    config: { loadConfig: vi.fn(async () => ({})) } as never,
    control: { guardedDispatch: harness.guardedDispatch } as never,
    providers: providers as never,
    worktrees: {
      readReply: vi.fn(async () => "A reply."),
      repositoryDirectory: vi.fn(async () => "/tmp/publication-rejection-test"),
    } as never,
  });
  return { ...databaseFixture, provider: harness.provider, publisher, guardedDispatch: harness.guardedDispatch };
}

describe("publication rejection settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it.each(["draft", "reply"] as const)("marks rejected %s for a pushed change as needs_attention", async effect => {
    const draft = effect === "draft";
    const fixture = makePublisher({
      initialJob: draft ? job({
        action: "implement",
        approvalId: "00000000-0000-4000-8000-000000000003",
        reviewIid: null,
        commentSubject: null,
        noteId: null,
        commentActorId: null,
        commentBodySha: null,
      }) : job(),
      initialPublication: publication(draft
        ? {
          candidateSha: "b".repeat(40),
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
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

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
        candidateSha: "b".repeat(40),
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
    const fixture = makePublisher({
      initialJob: draft ? job({
        action: "implement",
        approvalId: "00000000-0000-4000-8000-000000000003",
        reviewIid: null,
        commentSubject: null,
        noteId: null,
        commentActorId: null,
        commentBodySha: null,
      }) : job(),
      initialPublication: publication(draft
        ? { candidateSha: "b".repeat(40), pushedSha: sha, reviewIid: null, replyMarker: null }
        : { pushedSha: null, reviewIid: null, reviewUrl: null, replyMarker: "reply:ambiguous" }),
      providerOptions: {
        writeEffect: effect,
        writeError: new GitLabHttpError(502, "POST"),
      },
    });

    await expect(fixture.publisher.resumePublication(fixture.state.job.id, fixture.attempt, false))
      .resolves.toBe("needs_attention");

    expect(fixture.state.job).toMatchObject({ state: "needs_attention", reasonCode: "PUBLICATION_RESULT_UNKNOWN" });
    expect(fixture.state.publication).toMatchObject({ outcome: "ambiguous", dispatching: effect });
    expect(fixture.guardedDispatch).toHaveBeenCalledTimes(1);
    if (effect === "draft") {
      expect(fixture.provider.createDraftReview).toHaveBeenCalledTimes(1);
    } else {
      expect(fixture.provider.findOrReplyToThread.mock.calls.filter(([, , operation]) =>
        (operation as { kind: string }).kind === "reply")).toHaveLength(1);
    }
  });

  it("does not settle a typed error that did not come from a submitted response", async () => {
    const fixture = makePublisher({
      initialJob: job({
        action: "implement",
        approvalId: "00000000-0000-4000-8000-000000000003",
        reviewIid: null,
        commentSubject: null,
        noteId: null,
        commentActorId: null,
        commentBodySha: null,
      }),
      initialPublication: publication({
        candidateSha: "b".repeat(40),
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
