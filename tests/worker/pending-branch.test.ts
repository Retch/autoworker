import { describe, expect, it, vi } from "vitest";
import {
  botBranch, findPendingBotBranch, recordPendingBotBranch, retirePendingBotBranch,
  type PendingBotBranch, type PublicationRecord, type WorkLink,
} from "../../src/db/publication.js";
import { repositoryKey as canonicalRepositoryKey, resolveConfig, type ResolvedBinding } from "../../src/config/resolve.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import { DEFAULT_LIMITS, type SourceConfig } from "../../src/config/schema.js";
import { ReviewBranchConflict, type Review, type WorkItem } from "../../src/providers/contracts.js";
import { verifyPendingBotBranch } from "../../src/worker/pending-branch.js";
import { commitChanges, pushCandidate, remoteHead } from "../../src/worker/git.js";
import { RunWorker } from "../../src/worker/run.js";
import { Publisher } from "../../src/worker/publish.js";
import { prepareProfileSkills } from "../../src/skills/lock.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { runCheck } from "../../src/worker/check.js";
import { RunControl } from "../../src/worker/control.js";
import { dispatchAfterChecks } from "../support/fixtures.js";

vi.mock("../../src/worker/git.js", () => ({
  remoteHead: vi.fn(),
  commitChanges: vi.fn(),
  pushCandidate: vi.fn(),
}));
vi.mock("../../src/runner/acp-stdio.js", () => ({ runAgent: vi.fn() }));
vi.mock("../../src/skills/lock.js", () => ({ prepareProfileSkills: vi.fn() }));
vi.mock("../../src/worker/check.js", () => ({ runCheck: vi.fn() }));
vi.mock("../../src/runner/process.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/runner/process.js")>();
  return { ...actual, assertRunnerAvailable: vi.fn() };
});
vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const branch = botBranch({
  workItemProjectKey: "gitlab:https://gitlab.example.com:5",
  workItemIid: 42,
});
const repositoryKey = "gitlab:https://gitlab.example.com:5";
const source = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  projectId: 5,
  webhookSecretRef: "WEBHOOK_SECRET",
  botTokenRef: "GITLAB_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
} as SourceConfig;
const binding = {
  binding: { id: "implement" },
  enabled: true,
  workflow: { action: { type: "implement" } },
  workItems: source,
  repository: source,
  repositoryKey: canonicalRepositoryKey(source),
} as unknown as ResolvedBinding;

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    configRevision: "c".repeat(40),
    deliveryId: null,
    bindingId: "implement",
    approvalId: "00000000-0000-4000-8000-000000000011",
    workItemSourceId: "gitlab",
    workItemProjectKey: "gitlab:https://gitlab.example.com:5",
    workItemIid: 42,
    repositorySourceId: "gitlab",
    repositoryKey,
    reviewIid: null,
    commentSubject: null,
    noteId: null,
    commentActorId: null,
    commentBodySha: null,
    action: "implement",
    notBefore: new Date("2026-12-01T10:00:00Z"),
    state: "publishing",
    reasonCode: null,
    attemptId: "00000000-0000-4000-8000-000000000002",
    startedAt: null,
    runnerStartedAt: null,
    cancelRequestedAt: null,
    cancelReasonCode: null,
    runnerStoppedAt: null,
    completedSteps: [],
    checkResult: null,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    terminalAt: null,
    ...overrides,
  };
}

function pending(overrides: Partial<PendingBotBranch> = {}): PendingBotBranch {
  return {
    repositoryKey,
    branch,
    workItemSourceId: "gitlab",
    workItemProjectKey: "gitlab:https://gitlab.example.com:5",
    workItemIid: 42,
    implementationBindingId: "implement",
    confirmedApprovalId: "00000000-0000-4000-8000-000000000010",
    targetBranch: "main",
    confirmedSha: shaA,
    confirmedJobId: "00000000-0000-4000-8000-000000000010",
    confirmedAt: "2026-12-01 10:00:00+00",
    ...overrides,
  };
}

function memoryTransaction(initial: PendingBotBranch | null = null) {
  const state = { pending: initial ? { ...initial } : null };
  const executeSql = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("INSERT INTO autoworker.pending_bot_branches")) {
      if (state.pending) return { rows: [] };
      state.pending = {
        repositoryKey: values[0] as string,
        branch: values[1] as string,
        workItemSourceId: values[2] as string,
        workItemProjectKey: values[3] as string,
        workItemIid: values[4] as number,
        implementationBindingId: values[5] as string,
        confirmedApprovalId: values[6] as string,
        targetBranch: values[7] as string,
        confirmedSha: values[8] as string,
        confirmedJobId: values[9] as string,
        confirmedAt: "2026-12-01 10:00:00+00",
      };
      return { rows: [{ repositoryKey: state.pending.repositoryKey }] };
    }
    if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM autoworker.pending_bot_branches")) {
      return { rows: state.pending ? [{
        ...state.pending,
        workItemIid: String(state.pending.workItemIid),
        confirmedAt: String(state.pending.confirmedAt),
      }] : [] };
    }
    if (sql.includes("UPDATE autoworker.pending_bot_branches")) {
      const previous = values[5] as string;
      if (!state.pending || state.pending.confirmedSha !== previous) return { rows: [] };
      state.pending.confirmedApprovalId = values[2] as string;
      state.pending.confirmedSha = values[3] as string;
      state.pending.confirmedJobId = values[4] as string;
      state.pending.confirmedAt = "2026-12-01 10:01:00+00";
      return { rows: [{ repositoryKey: state.pending.repositoryKey }] };
    }
    if (sql.includes("DELETE FROM autoworker.pending_bot_branches")) {
      if (state.pending?.confirmedSha !== values[2]) return { rows: [] };
      const removed = state.pending;
      if (!removed) return { rows: [] };
      state.pending = null;
      return { rows: [{ repositoryKey: removed.repositoryKey }] };
    }
    return { rows: [] };
  });
  return { state, tx: { executeSql } as unknown as RuntimeTransaction, executeSql };
}

describe("durable pending bot-branch ownership", () => {
  it("does not start a remote publication for a stale runtime attempt", async () => {
    const currentJob = job({ state: "running", attemptId: "00000000-0000-4000-8000-000000000099" });
    const store = { getJob: vi.fn(async () => currentJob) };
    const control = new RunControl(
      store as never,
      { loadConfig: vi.fn(async () => { throw new Error("a stale attempt must fail before loading config"); }) } as never,
      { get: vi.fn() } as never,
    );
    const staleAttempt = {
      jobId: currentJob.id,
      attemptId: "00000000-0000-4000-8000-000000000002",
      signal: new AbortController().signal,
      transaction: async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) =>
        action({ executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction),
      settlementTransaction: async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) =>
        action({ executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction),
      assertQueueClaim: vi.fn(async () => undefined),
    };
    const remoteWrite = vi.fn(async () => "submitted");
    const dispatch = control.guardedDispatch({ ...staleAttempt, effect: "repository" });

    await expect(dispatch(remoteWrite)).rejects.toMatchObject({ code: "STALE_ATTEMPT" });

    expect(store.getJob).toHaveBeenCalledOnce();
    expect(remoteWrite).not.toHaveBeenCalled();
  });

  it("records the first confirmed push and treats the same effect as idempotent", async () => {
    const db = memoryTransaction();

    await recordPendingBotBranch(db.tx, job(), branch, "main", shaA, null);
    await recordPendingBotBranch(db.tx, job(), branch, "main", shaA, null);

    expect(await findPendingBotBranch(db.tx, repositoryKey, branch)).toMatchObject({
      repositoryKey,
      branch,
      workItemSourceId: "gitlab",
      workItemProjectKey: "gitlab:https://gitlab.example.com:5",
      workItemIid: 42,
      implementationBindingId: "implement",
      targetBranch: "main",
      confirmedSha: shaA,
      confirmedJobId: job().id,
    });
  });

  it("advances only the same owner from the exact previous SHA", async () => {
    const db = memoryTransaction(pending());
    const secondJob = job({
      id: "00000000-0000-4000-8000-000000000003",
      approvalId: "00000000-0000-4000-8000-000000000012",
    });

    await recordPendingBotBranch(db.tx, secondJob, branch, "main", shaB, shaA);

    expect(db.state.pending).toMatchObject({
      confirmedSha: shaB, confirmedJobId: secondJob.id, confirmedApprovalId: secondJob.approvalId,
    });
  });

  it("rejects a stale base, another owner, or a changed target without overwriting ownership", async () => {
    for (const [secondJob, target, previous] of [
      [job({ workItemIid: 43 }), "main", shaA],
      [job({ bindingId: "other-binding" }), "main", shaA],
      [job(), "release", shaA],
      [job(), "main", shaB],
    ] as const) {
      const db = memoryTransaction(pending());

      await expect(recordPendingBotBranch(db.tx, secondJob, branch, target, shaB, previous)).rejects.toThrow();
      expect(db.state.pending).toMatchObject({ confirmedSha: shaA, implementationBindingId: "implement", targetBranch: "main" });
    }
  });

  it("does not let a stale cleanup retire a newer confirmed push", async () => {
    const db = memoryTransaction(pending({ confirmedSha: shaB }));

    await retirePendingBotBranch(db.tx, repositoryKey, branch, shaA);

    expect(db.state.pending?.confirmedSha).toBe(shaB);
  });

  it("retires the row only when the linked draft's recorded SHA still owns it", async () => {
    const db = memoryTransaction(pending());

    await retirePendingBotBranch(db.tx, repositoryKey, branch, shaA);

    expect(db.state.pending).toBeNull();
  });

  it("verifies the live target and exact remote head before and after fetching the fresh base", async () => {
    const review: Review = {
      ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 10 },
      state: "opened",
      author: { sourceId: source.id, userId: source.policy.botUserId },
      sourceProjectId: source.projectId,
      sourceBranch: branch,
      targetBranch: "main",
      headSha: shaA,
      draft: true,
    };
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => review),
    };
    const providers = { get: () => provider };
    const worktrees = {
      repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      fetchBase: vi.fn(async () => ({ sha: shaA, defaultBranch: "main" })),
    };
    vi.mocked(remoteHead).mockResolvedValue(shaA);

    await expect(verifyPendingBotBranch({
      job: job(),
      binding,
      pending: pending(),
      providers: providers as never,
      worktrees: worktrees as never,
    })).resolves.toMatchObject({ baseSha: shaA, review });

    expect(remoteHead).toHaveBeenCalledTimes(2);
    expect(worktrees.fetchBase).toHaveBeenCalledWith({ source }, { branch });
    expect(provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branch);
  });

  it.each([
    ["work item", job({ workItemIid: 43 }), pending(), "PENDING_BRANCH_OWNERSHIP_CONFLICT"],
    ["binding", job({ bindingId: "other-binding" }), pending(), "PENDING_BRANCH_OWNERSHIP_CONFLICT"],
    ["repository", job({ repositoryKey: "gitlab:https://elsewhere.example:5" }), pending(), "PENDING_BRANCH_OWNERSHIP_CONFLICT"],
    ["approval generation", job({ approvalId: pending().confirmedApprovalId }), pending(), "PENDING_BRANCH_OWNERSHIP_CONFLICT"],
  ] as const)("rejects an adopted branch with mismatched %s identity", async (_name, currentJob, ownership, code) => {
    const provider = { repositoryAccess: vi.fn(), findOpenReviewByBranch: vi.fn() };
    await expect(verifyPendingBotBranch({
      job: currentJob,
      binding,
      pending: ownership,
      providers: { get: () => provider } as never,
      worktrees: {} as never,
    })).rejects.toMatchObject({ code });
    expect(provider.repositoryAccess).not.toHaveBeenCalled();
  });

  it("blocks missing, modified, or retargeted pending branches with distinct reasons", async () => {
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
    };
    const providers = { get: () => provider };
    const worktrees = {
      repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      fetchBase: vi.fn(async () => ({ sha: shaA, defaultBranch: "main" })),
    };

    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending({ targetBranch: "release" }),
      providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "PENDING_BRANCH_TARGET_CHANGED" });

    vi.mocked(remoteHead).mockResolvedValueOnce(null);
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "PENDING_BRANCH_MISSING" });

    vi.mocked(remoteHead).mockResolvedValueOnce(shaB);
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "REMOTE_BRANCH_CHANGED" });

    provider.repositoryAccess.mockResolvedValue({
      defaultBranch: "release",
      credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
    });
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "PENDING_BRANCH_TARGET_CHANGED" });
  });

  it("rejects a head that changes during fetch and a fetched base that is not the confirmed head", async () => {
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
    };
    const providers = { get: () => provider };
    const worktrees = {
      repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      fetchBase: vi.fn(async () => ({ sha: shaA, defaultBranch: "main" })),
    };

    vi.mocked(remoteHead).mockResolvedValueOnce(shaA).mockResolvedValueOnce(shaB);
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "REMOTE_BRANCH_CHANGED" });

    vi.mocked(remoteHead).mockResolvedValue(shaA);
    worktrees.fetchBase.mockResolvedValue({ sha: shaB, defaultBranch: "main" });
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: providers as never, worktrees: worktrees as never,
    })).rejects.toMatchObject({ code: "REMOTE_BRANCH_CHANGED" });
  });

  it("does not confirm a pending review with a wrong head, target, or author", async () => {
    const confirmedReview: Review = {
      ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 11 },
      state: "opened",
      author: { sourceId: source.id, userId: source.policy.botUserId },
      sourceProjectId: source.projectId,
      sourceBranch: branch,
      targetBranch: "main",
      headSha: shaA,
      draft: false,
    };
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(),
    };
    vi.mocked(remoteHead).mockResolvedValue(shaA);

    for (const wrongReview of [
      { ...confirmedReview, headSha: shaB },
      { ...confirmedReview, targetBranch: "release" },
      { ...confirmedReview, author: { sourceId: source.id, userId: 18 } },
    ]) {
      provider.findOpenReviewByBranch.mockResolvedValueOnce(wrongReview);
      await expect(verifyPendingBotBranch({
        job: job(), binding, pending: pending(), providers: { get: () => provider } as never,
        worktrees: { repositoryDirectory: vi.fn(async () => "/cache") } as never,
      })).rejects.toMatchObject({ code: "PENDING_BRANCH_OWNERSHIP_CONFLICT" });
    }

    provider.findOpenReviewByBranch.mockRejectedValueOnce(new ReviewBranchConflict());
    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: { get: () => provider } as never,
      worktrees: { repositoryDirectory: vi.fn(async () => "/cache") } as never,
    })).rejects.toMatchObject({ code: "PENDING_BRANCH_OWNERSHIP_CONFLICT" });
  });

  it("leaves transient provider errors retryable rather than translating them to an ownership conflict", async () => {
    const outage = new Error("provider unavailable");
    const provider = { repositoryAccess: vi.fn(async () => { throw outage; }) };

    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: { get: () => provider } as never,
      worktrees: {} as never,
    })).rejects.toBe(outage);
  });

  it("does not treat branch-discovery unavailability as an absent pending review", async () => {
    const outage = new Error("branch listing unavailable");
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => { throw outage; }),
    };
    vi.mocked(remoteHead).mockResolvedValue(shaA);

    await expect(verifyPendingBotBranch({
      job: job(), binding, pending: pending(), providers: { get: () => provider } as never,
      worktrees: { repositoryDirectory: vi.fn(async () => "/cache") } as never,
    })).rejects.toBe(outage);
  });

  function approvalGuard(beforeResponse?: () => Promise<void>) {
    const revision = "c".repeat(40);
    const currentJob = job({ configRevision: revision, state: "running" });
    const approvalBinding = {
      ...binding,
      workflow: {
        id: "implementation",
        action: { type: "implement" },
        approval: { label: "agent:ready" },
      },
    } as unknown as ResolvedBinding;
    const configSnapshot = {} as never;
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[approvalBinding.binding.id, approvalBinding]]),
    } as never);
    let observedAt = "2026-12-01T10:00:00Z";
    const executeSql = vi.fn(async (sql: string) => ({
      rows: sql.includes('clock_timestamp()::text AS "observedAt"')
        ? [{ observedAt }]
        : [],
    }));
    const tx = { executeSql } as unknown as RuntimeTransaction;
    const transaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => action(tx);
    const store = {
      getJob: vi.fn(async () => currentJob),
      getActiveRevision: vi.fn(async () => revision),
      getApproval: vi.fn(async () => ({
        bindingId: currentJob.bindingId,
        configRevision: revision,
        workItemSourceId: currentJob.workItemSourceId,
        workItemProjectKey: currentJob.workItemProjectKey,
        workItemIid: currentJob.workItemIid,
        repositoryKey: currentJob.repositoryKey,
      })),
    };
    const item: WorkItem = {
      ref: { kind: "work_item", sourceId: source.id, projectId: source.projectId, iid: currentJob.workItemIid },
      state: "open", labels: [], title: "Current item", description: "Current description",
    };
    const provider = {
      loadWorkItem: vi.fn(async () => {
        await beforeResponse?.();
        return { ...item };
      }),
    };
    const control = new RunControl(
      store as never,
      { loadConfig: vi.fn(async () => configSnapshot) } as never,
      { get: () => provider } as never,
    );
    const attempt = {
      jobId: currentJob.id,
      attemptId: currentJob.attemptId!,
      signal: new AbortController().signal,
      transaction,
      settlementTransaction: transaction,
      assertQueueClaim: vi.fn(async () => undefined),
    };

    return { currentJob, control, attempt, provider, executeSql, item, setTime: (time: string) => { observedAt = time; } };
  }

  it("revokes approval withdrawn during remote preflight before arming or starting a write", async () => {
    const { control, attempt, currentJob, item, executeSql, setTime } = approvalGuard();
    item.labels = ["agent:ready"];
    const afterPreflight = "2026-12-01T10:01:00Z";
    const arm = vi.fn(async () => {});
    const begin = vi.fn(async () => "sent");
    const dispatch = control.guardedDispatch({ ...attempt, effect: "repository" }, async () => {
      item.labels = [];
      setTime(afterPreflight);
    }, arm);

    await expect(dispatch(begin)).rejects.toMatchObject({ code: "APPROVAL_REVOKED" });
    expect(arm).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(executeSql).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE autoworker.approval_generations"),
      expect.arrayContaining([currentJob.approvalId, "APPROVAL_NOT_LIVE", afterPreflight]),
    );
  });

  it("blocks an unavailable post-preflight read without revoking the approval", async () => {
    const { control, attempt, item, provider, executeSql } = approvalGuard();
    item.labels = ["agent:ready"];
    const begin = vi.fn(async () => "sent");
    const dispatch = control.guardedDispatch({ ...attempt, effect: "repository" }, async () => {
      provider.loadWorkItem.mockRejectedValueOnce(new Error("provider unavailable"));
    });

    await expect(dispatch(begin)).rejects.toMatchObject({ code: "APPROVAL_CHECK_UNAVAILABLE" });
    expect(begin).not.toHaveBeenCalled();
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("UPDATE autoworker.approval_generations"))).toBe(false);
  });

  it("arms and submits once only after the second live approval read", async () => {
    const order: string[] = [];
    const { control, attempt, item } = approvalGuard(async () => { order.push("live"); });
    item.labels = ["agent:ready"];
    attempt.assertQueueClaim.mockImplementation(async () => { order.push("claim"); });
    const dispatch = control.guardedDispatch(
      { ...attempt, effect: "repository" },
      async () => { order.push("preflight"); },
      async () => { order.push("arm"); },
    );
    await dispatch(async () => { order.push("send"); });
    expect(order).toEqual(["live", "preflight", "live", "arm", "claim", "send"]);
  });

  it("revokes admission when the fresh approval's live label has been withdrawn", async () => {
    const { currentJob, control, attempt, provider, executeSql } = approvalGuard();
    await expect(control.assertWriteAllowed({ ...attempt, effect: "repository" }))
      .rejects.toMatchObject({ code: "APPROVAL_REVOKED" });

    expect(provider.loadWorkItem).toHaveBeenCalledWith(source, {
      kind: "work_item", sourceId: source.id, projectId: source.projectId, iid: currentJob.workItemIid,
    });
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("INSERT INTO autoworker.approval_withdrawals"))).toBe(true);
    expect(executeSql.mock.calls.some(([sql]) => sql.includes("UPDATE autoworker.approval_generations"))).toBe(true);
    expect(attempt.assertQueueClaim).not.toHaveBeenCalled();
  });

  it("persists a withdrawal returned by an in-flight poll while the monitor stops", async () => {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const { control, attempt, executeSql, currentJob } = approvalGuard(() => {
      started.resolve();
      return response.promise;
    });
    const monitor = control.monitor(attempt, "repository", { ...DEFAULT_LIMITS, approvalPollSeconds: 0.001 });
    await started.promise;
    const stopping = monitor.stop();
    response.resolve();
    await stopping;

    expect(executeSql).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE autoworker.approval_generations"),
      expect.arrayContaining([currentJob.approvalId, "APPROVAL_NOT_LIVE"]),
    );
    expect(attempt.signal.aborted).toBe(false);
  });

  it("never resumes an already cancelled job or reuses its approval", async () => {
    const cancelled = job({
      state: "cancelled",
      terminalAt: new Date("2026-12-01T10:01:00Z"),
    });
    const store = { getJob: vi.fn(async () => cancelled) };
    const config = { loadConfig: vi.fn(async () => { throw new Error("must not load a cancelled job"); }) };
    const provider = {
      loadWorkItem: vi.fn(),
      repositoryAccess: vi.fn(),
      findOpenReviewByBranch: vi.fn(),
    };
    const worker = new RunWorker({
      store: store as never,
      config: config as never,
      providers: { get: () => provider } as never,
      runtimeDirectory: "/tmp/pending-branch-worker-test",
      readModelKey: vi.fn(),
    });
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
    const attempt = {
      jobId: cancelled.id,
      attemptId: cancelled.attemptId!,
      signal: new AbortController().signal,
      transaction: async <T>(action: (tx: RuntimeTransaction) => Promise<T>) =>
        action({ executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction),
      settlementTransaction: async <T>(action: (tx: RuntimeTransaction) => Promise<T>) =>
        action({ executeSql: vi.fn(async () => ({ rows: [] })) } as unknown as RuntimeTransaction),
      assertQueueClaim: vi.fn(async () => undefined),
    };
    const admission = vi.spyOn(worker.control, "assertWriteAllowed");
    const remoteCalls = vi.mocked(remoteHead).mock.calls.length;
    const commitCalls = vi.mocked(commitChanges).mock.calls.length;
    const pushCalls = vi.mocked(pushCandidate).mock.calls.length;

    await expect(worker.runJob(cancelled.id, attempt)).resolves.toBe("cancelled");

    expect(admission).not.toHaveBeenCalled();
    expect(config.loadConfig).not.toHaveBeenCalled();
    expect(provider.loadWorkItem).not.toHaveBeenCalled();
    expect(remoteHead).toHaveBeenCalledTimes(remoteCalls);
    expect(commitChanges).toHaveBeenCalledTimes(commitCalls);
    expect(pushCandidate).toHaveBeenCalledTimes(pushCalls);
  });

  it.each([false, true])("checks an adopted no-change SHA before publication (check passes: %s)", async checkPass => {
    const currentJob = job({
      state: "running",
      completedSteps: [],
    });
    const checkBinding = {
      ...binding,
      profile: { id: "implementation-profile", model: "openai/test-model", instructions: "Use the task context." },
      workflow: { action: { type: "implement", check: ["verify"] } },
    } as unknown as ResolvedBinding;
    const snapshot = {} as never;
    const queryLog: string[] = [];
    const insertedPublication: unknown[][] = [];
    const tx = {
      executeSql: vi.fn(async (sql: string, values: unknown[] = []) => {
        queryLog.push(sql);
        if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) return { rows: [] };
        if (sql.includes("FROM autoworker.work_links")) return { rows: [] };
        if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM autoworker.pending_bot_branches")) {
          return { rows: [{
            ...pending(),
            workItemIid: "42",
            confirmedAt: pending().confirmedAt,
          }] };
        }
        if (sql.includes("completed_steps")) {
          const step = values[2] as string;
          if (!currentJob.completedSteps.includes(step)) currentJob.completedSteps.push(step);
          if (values[3]) currentJob.checkResult = values[3] as JobRecord["checkResult"];
          return { rows: [{ id: currentJob.id }] };
        }
        if (sql.includes("INSERT INTO autoworker.publications")) {
          insertedPublication.push(values);
          return { rows: [{ job_id: currentJob.id }] };
        }
        if (sql.includes("FROM autoworker.publications p")) return { rows: [] };
        if (sql.includes("SET state = 'publishing'")) return { rows: [{ id: currentJob.id }] };
        if (sql.includes("SET state = $3")) {
          currentJob.state = values[2] as JobRecord["state"];
          currentJob.reasonCode = values[3] as string;
          currentJob.terminalAt = new Date();
          return { rows: [{ id: currentJob.id }] };
        }
        return { rows: [] };
      }),
    } as unknown as RuntimeTransaction;
    const transaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => action(tx);
    const store = { getJob: vi.fn(async () => currentJob) };
    const attempt = {
      jobId: currentJob.id,
      attemptId: currentJob.attemptId!,
      signal: new AbortController().signal,
      transaction,
      settlementTransaction: transaction,
      assertQueueClaim: vi.fn(async () => undefined),
    };
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
      loadWorkItem: vi.fn(async () => ({
        ref: { kind: "work_item" as const, sourceId: source.id, projectId: source.projectId, iid: currentJob.workItemIid },
        state: "open" as const,
        labels: ["agent:ready"],
        title: "Current item",
        description: "Current description",
      })),
      createDraftReview: vi.fn(),
    };
    const worktree = { jobId: currentJob.id, path: "/job/checkout", runtimePath: "/job", baseSha: shaA };
    const checkWorktree = { ...worktree, path: "/job/check-checkout" };
    const worktrees = {
      removeJob: vi.fn(async () => undefined),
      repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
      fetchBase: vi.fn(async () => ({ sha: shaA, defaultBranch: "main" })),
      prepareWorktree: vi.fn(async () => worktree),
      finishEditing: vi.fn(async () => undefined),
      prepareCheckCheckout: vi.fn(async () => checkWorktree),
      pinCandidate: vi.fn(async () => undefined),
      stageReply: vi.fn(async () => undefined),
    };
    const worker = new RunWorker({
      store: store as never,
      config: { loadConfig: vi.fn(async () => snapshot) } as never,
      providers: { get: () => provider } as never,
      runtimeDirectory: "/tmp/pending-branch-check-test",
      readModelKey: vi.fn(async () => "model-key"),
    });
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
    Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });
    const resumePublication = vi.fn(async () => "succeeded" as const);
    Object.defineProperty(worker, "publisher", { value: { resumePublication } });
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[checkBinding.binding.id, checkBinding]]),
      limits: { codingDeadlineSeconds: 60 },
      main: { runner: { command: "opencode", args: [] } },
    } as never);
    vi.mocked(prepareProfileSkills).mockResolvedValue({ required: [], optional: [] } as never);
    vi.mocked(runAgent).mockResolvedValue({ stopReason: "end_turn", output: "" } as never);
    vi.mocked(commitChanges).mockResolvedValue(null);
    vi.mocked(runCheck).mockResolvedValue(checkPass);
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    vi.spyOn(worker.control, "assertWriteAllowed").mockResolvedValue({
      job: currentJob, binding: checkBinding, approvedItem: await provider.loadWorkItem(),
    });
    vi.spyOn(worker.control, "monitor").mockReturnValue({
      signal: new AbortController().signal,
      stop: vi.fn(async () => undefined),
    } as never);
    vi.spyOn(worker.control, "recordRunnerStarting").mockResolvedValue(undefined);
    vi.spyOn(worker.control, "recordRunnerStopped").mockResolvedValue(undefined);

    const outcome = await worker.runJob(currentJob.id, attempt);
    expect(outcome).toBe(checkPass ? "succeeded" : "failed");

    expect(worktrees.prepareWorktree).toHaveBeenCalledWith({ source }, shaA, currentJob.id);
    expect(worktrees.prepareCheckCheckout).toHaveBeenCalledWith({ source }, worktree, shaA);
    expect(runCheck).toHaveBeenCalledWith(checkWorktree, ["verify"], expect.any(AbortSignal));
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      model: "openai/test-model",
      instructions: "Use the task context.",
      task: expect.stringContaining("Current description"),
    }), expect.any(AbortSignal));
    expect(pushCandidate).not.toHaveBeenCalled();
    if (checkPass) {
      expect(currentJob.checkResult).toBe("passed");
      expect(queryLog.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(true);
      expect(insertedPublication).toHaveLength(1);
      expect(insertedPublication[0][3]).toBe(shaA);
      expect(insertedPublication[0][5]).toBe(shaA);
      expect(resumePublication).toHaveBeenCalledOnce();
    } else {
      expect(currentJob.reasonCode).toBe("CHECK_FAILED");
      expect(currentJob.checkResult).toBe("failed");
      expect(provider.createDraftReview).not.toHaveBeenCalled();
      expect(queryLog.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
      expect(resumePublication).not.toHaveBeenCalled();
    }
  });

  it("creates one draft from an adopted confirmed SHA without pushing it again", async () => {
    const currentJob = job({
      completedSteps: ["pending_branch_adopted"],
      approvalId: "00000000-0000-4000-8000-000000000012",
    });
    const publication: PublicationRecord = {
      branch,
      target: "main",
      expectedSha: shaA,
      candidateSha: null,
      pushedSha: shaA,
      reviewIid: null,
      reviewUrl: null,
      replyMarker: null,
      replyNoteId: null,
      reviewHeadSha: null,
      dispatching: null,
      outcome: "intent",
    };
    const link: WorkLink = {
      branch,
      workItemSourceId: currentJob.workItemSourceId,
      workItemProjectKey: currentJob.workItemProjectKey,
      workItemIid: currentJob.workItemIid,
      reviewIid: 10,
      implementationBindingId: currentJob.bindingId,
      targetBranch: "main",
      confirmedSha: shaA,
    };
    const review: Review = {
      ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 10 },
      state: "opened",
      author: { sourceId: source.id, userId: source.policy.botUserId },
      sourceProjectId: source.projectId,
      sourceBranch: branch,
      targetBranch: "main",
      headSha: shaA,
      draft: true,
    };
    const activeJob = { ...currentJob, completedSteps: [...currentJob.completedSteps] };
    let activePublication = { ...publication };
    let pendingRecord: PendingBotBranch | null = pending({
      confirmedSha: shaA,
      confirmedApprovalId: "00000000-0000-4000-8000-000000000010",
    });
    let workLink: WorkLink | null = null;
    const executeSql = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) {
        return { rows: [{ ...activePublication }] };
      }
      if (sql.includes("SET dispatching = $2")) {
        if (activePublication.dispatching) return { rows: [] };
        activePublication.dispatching = values[1] as PublicationRecord["dispatching"];
        return { rows: [{ job_id: activeJob.id }] };
      }
      if (sql.includes("SET dispatching = NULL") && sql.includes("pushed_sha = COALESCE")) {
        activePublication.dispatching = null;
        activePublication.reviewIid = values[3] as number;
        activePublication.reviewUrl = values[4] as string | null;
        activePublication.reviewHeadSha = values[6] as string | null;
        return { rows: [{
          job_id: activeJob.id,
          branch: activePublication.branch,
          target: activePublication.target,
          expectedSha: activePublication.expectedSha,
          pushedSha: activePublication.pushedSha,
          reviewIid: activePublication.reviewIid,
        }] };
      }
      if (sql.includes("INSERT INTO autoworker.work_links")) {
        workLink = link;
        return { rows: [{ review_iid: link.reviewIid }] };
      }
      if (sql.includes("DELETE FROM autoworker.pending_bot_branches")) {
        if (pendingRecord?.confirmedSha !== values[2]) return { rows: [] };
        pendingRecord = null;
        return { rows: [{ repository_key: repositoryKey }] };
      }
      if (sql.includes("FROM autoworker.pending_bot_branches")) {
        return { rows: pendingRecord ? [{ ...pendingRecord, workItemIid: String(pendingRecord.workItemIid) }] : [] };
      }
      if (sql.includes("completed_steps")) {
        const step = values[2] as string;
        if (!activeJob.completedSteps.includes(step)) activeJob.completedSteps.push(step);
        return { rows: [{ id: activeJob.id }] };
      }
      if (sql.includes("SET outcome = $2")) {
        activePublication.outcome = values[1] as PublicationRecord["outcome"];
        return { rows: [{ job_id: activeJob.id }] };
      }
      if (sql.includes("SET state = $3")) {
        activeJob.state = values[2] as JobRecord["state"];
        activeJob.reasonCode = values[3] as string;
        activeJob.terminalAt = new Date();
        return { rows: [{ id: activeJob.id }] };
      }
      return { rows: [] };
    });
    const tx = { executeSql } as unknown as RuntimeTransaction;
    const transaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => action(tx);
    const store = {
      getJob: vi.fn(async () => ({ ...activeJob, completedSteps: [...activeJob.completedSteps] })),
    };
    const attempt = {
      jobId: activeJob.id,
      attemptId: activeJob.attemptId!,
      signal: new AbortController().signal,
      transaction,
      settlementTransaction: transaction,
      assertQueueClaim: vi.fn(async () => undefined),
    };
    const provider = {
      repositoryAccess: vi.fn(async () => ({
        defaultBranch: "main",
        credential: { remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret" },
      })),
      findOpenReviewByBranch: vi.fn(async () => null),
      createDraftReview: vi.fn(async (_source: SourceConfig, _draft: unknown, dispatch: <T>(begin: () => Promise<T>) => Promise<T>) =>
        dispatch(async () => review)),
    };
    const providers = { get: () => provider };
    const guardedDispatch = vi.fn(dispatchAfterChecks);
    vi.mocked(resolveConfig).mockReturnValue({ bindings: new Map([[binding.binding.id, binding]]) } as never);
    vi.mocked(remoteHead).mockResolvedValue(shaA);
    const publisherDependencies = {
      store: store as never,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      control: { guardedDispatch } as never,
      providers: providers as never,
      worktrees: {
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
        pushRejectionPath: vi.fn(() => "/private/job/push-rejected"),
      } as never,
    };
    const publisher = new Publisher(publisherDependencies);

    await expect(publisher.resumePublication(activeJob.id, attempt)).resolves.toBe("succeeded");
    const restartedPublisher = new Publisher(publisherDependencies);
    await expect(restartedPublisher.resumePublication(activeJob.id, attempt)).resolves.toBe("succeeded");

    expect(pushCandidate).not.toHaveBeenCalled();
    expect(provider.createDraftReview).toHaveBeenCalledTimes(1);
    expect(provider.repositoryAccess).toHaveBeenCalledTimes(2);
    expect(provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branch);
    expect(remoteHead).toHaveBeenCalledWith("/private/repository-cache", {
      remoteUrl: "https://gitlab.example.com/project.git", username: "bot", password: "secret",
    }, branch);
    expect(activePublication).toMatchObject({ pushedSha: shaA, reviewIid: 10, reviewHeadSha: shaA });
    expect(workLink).toEqual(link);
    expect(pendingRecord).toBeNull();
    expect(activeJob.completedSteps).toContain("pending_branch_adopted");
    expect(activeJob.completedSteps).toContain("draft_created");
  });
});
