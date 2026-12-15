import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, repositoryKey } from "../../src/config/resolve.js";
import type { ResolvedBinding } from "../../src/config/resolve.js";
import { botBranch } from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import type { ReviewThread } from "../../src/providers/contracts.js";
import { JobBlocked, loadTaskContext } from "../../src/worker/context.js";
import { RunWorker } from "../../src/worker/run.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { RunnerError } from "../../src/runner/process.js";
import { commitChanges } from "../../src/worker/git.js";
import { prepareProfileSkills } from "../../src/skills/lock.js";
import {
  approvedIssue, binding, botReview, comment, job, revision, source, workflow,
} from "../support/fixtures.js";
import { commentDigest } from "../../src/workflows/review.js";

const publisherMock = vi.hoisted(() => ({
  resume: vi.fn(async (..._args: unknown[]) => "succeeded" as const),
}));

vi.mock("../../src/worker/publish.js", () => ({
  Publisher: class {
    resumePublication(...args: unknown[]) {
      return publisherMock.resume(...args);
    }
  },
}));
vi.mock("../../src/runner/acp-stdio.js", () => ({ runAgent: vi.fn() }));
vi.mock("../../src/runner/process.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/runner/process.js")>();
  return { ...actual, assertRunnerAvailable: vi.fn() };
});
vi.mock("../../src/worker/git.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/worker/git.js")>();
  return { ...actual, commitChanges: vi.fn() };
});
vi.mock("../../src/skills/lock.js", () => ({ prepareProfileSkills: vi.fn() }));
vi.mock("../../src/worker/context.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/worker/context.js")>();
  return { ...actual, loadTaskContext: vi.fn() };
});
vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});

const sha = "a".repeat(40);
const candidateSha = "b".repeat(40);
const projectKey = repositoryKey(source);
const branch = botBranch(job());
const botReviewRecord = botReview({
  ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
  sourceBranch: branch,
  headSha: sha,
});
const originalNote = comment({
  id: 81,
  body: "Please update this.",
  author: { sourceId: source.id, userId: 17, username: "authorized-user" },
});
const originalThread: ReviewThread = {
  id: "discussion-13",
  subject: botReviewRecord.ref,
  individualNote: false,
  notes: [originalNote],
};

interface ScenarioOptions {
  action: JobRecord["action"];
  changedSha?: string | null;
  review?: typeof botReviewRecord | null;
  linked?: boolean;
  closedBeforeContext?: boolean;
  cancelDuringRunner?: boolean;
  runnerError?: RunnerError;
}

async function runScenario(options: ScenarioOptions) {
  const isReviewAction = options.action === "follow_up" || options.action === "reply";
  const currentJob = job({
    state: "running",
    attemptId: "00000000-0000-4000-8000-000000000002",
    bindingId: "feedback",
    approvalId: options.action === "follow_up" ? "00000000-0000-4000-8000-000000000013" : null,
    action: options.action,
    reviewIid: isReviewAction ? botReviewRecord.ref.iid : null,
    commentSubject: isReviewAction ? "review" : null,
    noteId: isReviewAction ? originalNote.id : null,
    commentActorId: isReviewAction ? 17 : null,
    commentBodySha: isReviewAction ? commentDigest(originalNote.body) : null,
  });
  const selectedBinding = binding({
    binding: {
      id: "feedback",
      workflow: "feedback",
      slots: { workItems: source.id, repository: source.id },
    },
    workflow: workflow({
      id: "feedback",
      action: { type: "handle_feedback" },
    }),
  }) as ResolvedBinding;
  const link = options.linked === false || !isReviewAction ? null : {
    branch,
    workItemSourceId: source.id,
    workItemProjectKey: projectKey,
    workItemIid: currentJob.workItemIid,
    reviewIid: botReviewRecord.ref.iid,
    implementationBindingId: "implement",
  };
  const insertedIntent: unknown[][] = [];
  const sqlCalls: string[] = [];
  const tx = {
    executeSql: vi.fn(async (sql: string, values: unknown[] = []) => {
      sqlCalls.push(sql);
      if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) return { rows: [] };
      if (sql.includes("FROM autoworker.work_links")) return { rows: link ? [link] : [] };
      if (sql.includes("FROM autoworker.pending_bot_branches")) return { rows: [] };
      if (sql.includes("INSERT INTO autoworker.publications")) {
        insertedIntent.push(values);
        return { rows: [{ job_id: currentJob.id }] };
      }
      if (sql.includes("SET state = 'publishing'")) return { rows: [{ id: currentJob.id }] };
      if (sql.includes("FROM autoworker.publications p")) return { rows: [] };
      if (sql.includes("completed_steps")) return { rows: [{ id: currentJob.id }] };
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
    findOrReplyToThread: vi.fn(async () => ({ kind: "reply_not_found" as const })),
  };
  const worktree = { jobId: currentJob.id, path: "/worker/jobs/checkout", runtimePath: "/worker/jobs", baseSha: sha };
  const worktrees = {
    removeJob: vi.fn(async () => undefined),
    fetchBase: vi.fn(async () => ({ sha, defaultBranch: "main" })),
    prepareWorktree: vi.fn(async () => worktree),
    finishEditing: vi.fn(async () => undefined),
    pinCandidate: vi.fn(async () => undefined),
    stageReply: vi.fn(async () => undefined),
  };
  const monitorController = new AbortController();
  const selectedReview = options.review === undefined ? botReviewRecord : options.review;
  const loadedContext = {
    item: approvedIssue({ ref: { sourceId: source.id, projectId: source.projectId, kind: "work_item", iid: 11 } }),
    review: selectedReview,
    comment: isReviewAction ? { thread: originalThread, note: originalNote } : null,
  };
  vi.mocked(resolveConfig).mockReturnValue({
    bindings: new Map([[selectedBinding.binding.id, selectedBinding]]),
    limits: { codingDeadlineSeconds: 60 },
    main: { runner: { transport: "acp-stdio", command: "npx", args: [] } },
  } as never);
  vi.mocked(loadTaskContext).mockResolvedValue(loadedContext as never);
  if (options.closedBeforeContext) {
    vi.mocked(loadTaskContext).mockRejectedValueOnce(new JobBlocked("REVIEW_CHANGED_OR_CLOSED"));
  }
  vi.mocked(prepareProfileSkills).mockResolvedValue({ required: [], optional: [] } as never);
  vi.mocked(runAgent).mockImplementation(async () => {
    if (options.runnerError) throw options.runnerError;
    if (options.cancelDuringRunner) {
      currentJob.state = "cancel_requested";
      currentJob.reasonCode = "APPROVAL_LABEL_REMOVED";
      monitorController.abort(new Error("approval withdrawn"));
      return { stopReason: "cancelled", output: "" } as never;
    }
    return { stopReason: "end_turn", output: "A useful answer." } as never;
  });
  vi.mocked(commitChanges).mockResolvedValue(options.changedSha ?? null);
  publisherMock.resume.mockResolvedValue("succeeded");

  const worker = new RunWorker({
    store: store as never,
    config: { loadConfig: vi.fn(async () => ({})) } as never,
    providers: { get: () => provider } as never,
    runtimeDirectory: "/worker/runtime",
    readModelKey: vi.fn(async () => "model-key"),
  });
  Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
  Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });
  vi.spyOn(worker.control, "assertWriteAllowed").mockResolvedValue(undefined as never);
  vi.spyOn(worker.control, "monitor").mockReturnValue({
    signal: monitorController.signal,
    stop: vi.fn(async () => undefined),
  } as never);
  vi.spyOn(worker.control, "recordRunnerStarting").mockResolvedValue(undefined);
  const recordRunnerStopped = vi.spyOn(worker.control, "recordRunnerStopped").mockResolvedValue(undefined);

  const result = await worker.runJob(currentJob.id, attempt);
  return {
    result, currentJob, insertedIntent, sqlCalls, provider, worktrees, attempt, selectedReview, worktree,
    recordRunnerStopped,
  };
}

describe("review worker orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers on the original review thread without committing or publishing a branch", async () => {
    const state = await runScenario({ action: "reply" });

    expect(state.result).toBe("succeeded");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ mode: "answer" }), expect.any(AbortSignal));
    expect(commitChanges).not.toHaveBeenCalled();
    expect(state.worktrees.pinCandidate).not.toHaveBeenCalled();
    expect(state.provider.findOrReplyToThread).toHaveBeenCalledWith(
      source,
      { subject: botReviewRecord.ref, noteId: originalNote.id },
      expect.objectContaining({ kind: "find_reply" }),
    );
    expect(state.insertedIntent).toHaveLength(1);
    expect(state.insertedIntent[0][4]).toBeNull();
    expect(state.insertedIntent[0][6]).toBe(botReviewRecord.ref.iid);
    expect(publisherMock.resume).toHaveBeenCalledOnce();
  });

  it("prepares a follow-up against the same MR head and records its original thread reply marker", async () => {
    const state = await runScenario({ action: "follow_up", changedSha: candidateSha });

    expect(state.result).toBe("succeeded");
    expect(state.worktrees.fetchBase).toHaveBeenCalledWith(
      { source }, { reviewIid: botReviewRecord.ref.iid, expectedSha: sha },
    );
    expect(commitChanges).toHaveBeenCalledWith(state.worktree);
    expect(state.insertedIntent).toHaveLength(1);
    expect(state.insertedIntent[0][4]).toBe(candidateSha);
    expect(state.insertedIntent[0][6]).toBe(botReviewRecord.ref.iid);
    expect(state.insertedIntent[0][9]).toMatch(/^reply:/u);
    expect(state.worktrees.stageReply).toHaveBeenCalledOnce();
    expect(publisherMock.resume).toHaveBeenCalledOnce();
  });

  it("does not start a runner or publish when an open review has closed before context loading", async () => {
    const state = await runScenario({
      action: "follow_up",
      review: { ...botReviewRecord, state: "closed" },
      closedBeforeContext: true,
    });

    expect(state.result).toBe("needs_attention");
    expect(state.currentJob.reasonCode).toBe("REVIEW_CHANGED_OR_CLOSED");
    expect(runAgent).not.toHaveBeenCalled();
    expect(commitChanges).not.toHaveBeenCalled();
    expect(state.insertedIntent).toHaveLength(0);
    expect(publisherMock.resume).not.toHaveBeenCalled();
  });

  it("creates no review publication when an implementation produces no diff", async () => {
    const state = await runScenario({ action: "implement", linked: false, review: null, changedSha: null });

    expect(state.result).toBe("succeeded");
    expect(commitChanges).toHaveBeenCalledOnce();
    expect(state.sqlCalls.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
    expect(publisherMock.resume).not.toHaveBeenCalled();
    expect(state.worktrees.removeJob).toHaveBeenCalledTimes(2);
  });

  it("removes the coding worktree when persisted approval withdrawal cancels the runner", async () => {
    const state = await runScenario({ action: "implement", linked: false, review: null, cancelDuringRunner: true });

    expect(state.result).toBe("cancelled");
    expect(state.currentJob.reasonCode).toBe("APPROVAL_LABEL_REMOVED");
    expect(state.worktrees.prepareWorktree).toHaveBeenCalledOnce();
    expect(state.worktrees.removeJob).toHaveBeenCalledTimes(2);
    expect(state.sqlCalls.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
  });

  it("preserves runner artifacts and leaves the stop marker unconfirmed after ACP cleanup failure", async () => {
    const state = await runScenario({
      action: "implement",
      linked: false,
      review: null,
      runnerError: new RunnerError("ACP_CLEANUP_UNCONFIRMED"),
    });

    expect(state.result).toBe("needs_attention");
    expect(state.currentJob.reasonCode).toBe("RUNNER_STOP_UNCONFIRMED");
    expect(state.worktrees.prepareWorktree).toHaveBeenCalledOnce();
    expect(state.worktrees.removeJob).toHaveBeenCalledOnce();
    expect(state.recordRunnerStopped).not.toHaveBeenCalled();
    expect(state.sqlCalls.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
  });
});
