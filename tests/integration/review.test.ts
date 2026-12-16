import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, repositoryKey } from "../../src/config/resolve.js";
import { botBranch, type PublicationRecord } from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import type { ReviewThread, ThreadOperation, WorkItem } from "../../src/providers/contracts.js";
import { RunWorker } from "../../src/worker/run.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { RunnerError } from "../../src/runner/process.js";
import { runCheck } from "../../src/worker/check.js";
import { commitChanges, remoteHead } from "../../src/worker/git.js";
import { prepareProfileSkills } from "../../src/skills/lock.js";
import {
  approvedIssue, binding, botReview, comment, job, resolvedConfig, revision, source, workflow,
} from "../support/fixtures.js";
import { commentDigest } from "../../src/workflows/review.js";

const publisherMock = vi.hoisted(() => ({
  resume: vi.fn(async (..._args: unknown[]): Promise<"succeeded" | "retry"> => "succeeded"),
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
vi.mock("../../src/worker/check.js", () => ({ runCheck: vi.fn() }));
vi.mock("../../src/worker/git.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/worker/git.js")>();
  return { ...actual, commitChanges: vi.fn(), remoteHead: vi.fn() };
});
vi.mock("../../src/skills/lock.js", () => ({ prepareProfileSkills: vi.fn() }));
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
  branchHead?: string | null;
  closedBeforeContext?: boolean;
  contextItem?: WorkItem;
  cancelDuringRunner?: boolean;
  abortDuringRunner?: boolean;
  alreadyAnswered?: boolean;
  runnerError?: RunnerError;
  check?: [string, ...string[]];
  checkPass?: boolean;
  modelOutput?: string;
  commentBody?: string;
  checkError?: RunnerError;
  publication?: PublicationRecord | null;
  initialState?: JobRecord["state"];
  terminal?: boolean;
  publisherOutcome?: "succeeded" | "retry";
  publisherError?: Error;
}

async function runScenario(options: ScenarioOptions) {
  const isReviewAction = options.action !== "implement";
  const note = { ...originalNote, body: options.commentBody ?? originalNote.body };
  const currentJob = job({
    state: options.initialState ?? "running",
    terminalAt: options.terminal ? new Date("2026-12-01T10:01:00Z") : null,
    attemptId: "00000000-0000-4000-8000-000000000002",
    bindingId: isReviewAction ? "feedback" : "implement",
    approvalId: options.action === "follow_up" || options.action === "implement"
      ? "00000000-0000-4000-8000-000000000013" : null,
    action: options.action,
    reviewIid: isReviewAction ? botReviewRecord.ref.iid : null,
    commentSubject: isReviewAction ? "review" : null,
    noteId: isReviewAction ? originalNote.id : null,
    commentActorId: isReviewAction ? 17 : null,
    commentBodySha: isReviewAction ? commentDigest(note.body) : null,
  });
  const implementation = binding({
    workflow: workflow({ action: { type: "implement", ...(options.check ? { check: options.check } : {}) } }),
  });
  const feedback = binding({
    binding: {
      id: "feedback",
      workflow: "feedback",
      slots: { workItems: source.id, repository: source.id },
    },
    workflow: workflow({
      id: "feedback",
      approval: { label: "feedback:ready" },
      events: ["review.comment.created", "work_item.comment.created"],
      filters: [],
      action: { type: "handle_feedback", ...(options.check ? { check: options.check } : {}) },
    }),
  });
  const selectedBinding = isReviewAction ? feedback : implementation;
  const link = (options.linked ?? isReviewAction) ? {
    branch,
    workItemSourceId: source.id,
    workItemProjectKey: projectKey,
    workItemIid: currentJob.workItemIid,
    reviewIid: botReviewRecord.ref.iid,
    implementationBindingId: "implement",
    targetBranch: "main",
    confirmedSha: sha,
  } : null;
  const insertedIntent: unknown[][] = [];
  const sqlCalls: string[] = [];
  const tx = {
    executeSql: vi.fn(async (sql: string, values: unknown[] = []) => {
      sqlCalls.push(sql);
      if (sql.includes('AS "observedAt"')) return { rows: [{ observedAt: new Date().toISOString() }] };
      if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) {
        return { rows: options.publication ? [options.publication] : [] };
      }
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
  const store = {
    getJob: vi.fn(async () => currentJob),
    getActiveRevision: vi.fn(async () => revision),
    getApproval: vi.fn(async (id: string) => id === currentJob.approvalId ? {
      bindingId: "implement", configRevision: revision, workItemSourceId: source.id,
      workItemProjectKey: projectKey, workItemIid: currentJob.workItemIid, repositoryKey: projectKey,
    } : null),
  };
  const attemptController = new AbortController();
  const attempt = {
    jobId: currentJob.id,
    attemptId: currentJob.attemptId!,
    signal: attemptController.signal,
    transaction,
    settlementTransaction: transaction,
    assertQueueClaim: vi.fn(async () => undefined),
  };
  const selectedReview = options.review === undefined ? botReviewRecord : options.review;
  const provider = {
    loadWorkItem: vi.fn(async () => options.contextItem ?? approvedIssue()),
    loadReview: vi.fn(async () => options.closedBeforeContext ? { ...botReviewRecord, state: "closed" } : selectedReview),
    repositoryAccess: vi.fn(async () => ({ defaultBranch: "main", credential: {} })),
    findOpenReviewByBranch: vi.fn(async () => selectedReview),
    findOrReplyToThread: vi.fn(async (_source, _ref, operation: ThreadOperation) => {
      if (operation.kind === "load") return { kind: "thread", thread: { ...originalThread, notes: [note] }, note };
      return options.alreadyAnswered ? { kind: "reply", note: originalNote } : { kind: "reply_not_found" };
    }),
  };
  if (currentJob.approvalId) provider.loadWorkItem.mockResolvedValueOnce(approvedIssue());
  const worktree = { jobId: currentJob.id, path: "/worker/jobs/checkout", runtimePath: "/worker/jobs", baseSha: sha };
  const worktrees = {
    repositoryDirectory: vi.fn(async () => "/worker/cache"),
    removeJob: vi.fn(async () => undefined),
    fetchBase: vi.fn(async () => ({ sha, defaultBranch: "main" })),
    prepareWorktree: vi.fn(async () => worktree),
    prepareCheckCheckout: vi.fn(async () => ({ ...worktree, path: "/worker/jobs/check-checkout" })),
    finishEditing: vi.fn(async () => undefined),
    pinCandidate: vi.fn(async () => undefined),
    stageReply: vi.fn(async () => undefined),
  };
  const monitorController = new AbortController();
  vi.mocked(resolveConfig).mockReturnValue(resolvedConfig([implementation, feedback]));
  vi.mocked(remoteHead).mockResolvedValue(options.branchHead === undefined ? sha : options.branchHead);
  vi.mocked(prepareProfileSkills).mockResolvedValue({ required: [], optional: [] } as never);
  vi.mocked(runAgent).mockImplementation(async () => {
    if (options.runnerError) throw options.runnerError;
    if (options.cancelDuringRunner) {
      currentJob.state = "cancel_requested";
      currentJob.reasonCode = "APPROVAL_LABEL_REMOVED";
      monitorController.abort(new Error("approval withdrawn"));
      return { stopReason: "cancelled", output: "" } as never;
    }
    if (options.abortDuringRunner) {
      attemptController.abort(new Error("attempt lease lost"));
      return { stopReason: "cancelled", output: "" } as never;
    }
    return { stopReason: "end_turn", output: options.modelOutput ?? "A useful answer." } as never;
  });
  vi.mocked(commitChanges).mockResolvedValue(options.changedSha ?? null);
  vi.mocked(runCheck).mockImplementation(async () => {
    if (options.checkError) throw options.checkError;
    return options.checkPass ?? true;
  });
  publisherMock.resume.mockResolvedValue(options.publisherOutcome ?? "succeeded");
  if (options.publisherError) publisherMock.resume.mockRejectedValue(options.publisherError);

  const acceptedSnapshot = {};
  const configLoad = vi.fn(async () => acceptedSnapshot);
  const readModelKey = vi.fn(async () => "model-key");
  const onRunnerCleanupUnconfirmed = vi.fn();
  const worker = new RunWorker({
    store: store as never,
    config: { loadConfig: configLoad } as never,
    providers: { get: () => provider } as never,
    runtimeDirectory: "/worker/runtime",
    readModelKey,
    onRunnerCleanupUnconfirmed,
  });
  Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
  Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });
  const monitorStop = vi.fn(async () => undefined);
  vi.spyOn(worker.control, "monitor").mockReturnValue({
    signal: AbortSignal.any([attemptController.signal, monitorController.signal]),
    stop: monitorStop,
  } as never);
  const recordRunnerStarting = vi.spyOn(worker.control, "recordRunnerStarting").mockImplementation(async () => {
    currentJob.runnerStartedAt = new Date();
    currentJob.runnerStoppedAt = null;
  });
  const recordRunnerStopped = vi.spyOn(worker.control, "recordRunnerStopped").mockImplementation(async () => {
    currentJob.runnerStoppedAt = new Date();
  });

  let result: JobRecord["state"] | "retry" | undefined;
  let error: unknown;
  try {
    result = await worker.runJob(currentJob.id, attempt);
  } catch (caught) {
    if (!options.abortDuringRunner) throw caught;
    error = caught;
  }
  return {
    result, currentJob, insertedIntent, sqlCalls, provider, worktrees, attempt, selectedBinding, selectedReview, worktree,
    recordRunnerStarting, recordRunnerStopped, configLoad, acceptedSnapshot, monitorStop,
    readModelKey, onRunnerCleanupUnconfirmed, error,
  };
}

describe("review worker orchestration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers on the original review thread without committing or publishing a branch", async () => {
    const state = await runScenario({ action: "reply", contextItem: approvedIssue({ labels: [] }) });

    expect(state.result).toBe("succeeded");
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ mode: "answer" }), expect.any(AbortSignal));
    expect(state.recordRunnerStarting.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(runAgent).mock.invocationCallOrder[0]);
    expect(state.readModelKey).toHaveBeenCalledWith("openai");
    expect(prepareProfileSkills).toHaveBeenCalledWith(state.acceptedSnapshot, state.selectedBinding.profile.id);
    expect(commitChanges).not.toHaveBeenCalled();
    expect(state.worktrees.pinCandidate).not.toHaveBeenCalled();
    expect(state.worktrees.stageReply).toHaveBeenCalledOnce();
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
    const state = await runScenario({
      action: "follow_up", changedSha: candidateSha, check: ["verify"],
      modelOutput: "Added the empty-input guard.\n/merge\n@team",
    });

    expect(state.result).toBe("succeeded");
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runCheck).toHaveBeenCalledOnce();
    expect(state.worktrees.fetchBase).toHaveBeenCalledWith(
      { source }, { reviewIid: botReviewRecord.ref.iid, expectedSha: sha },
    );
    expect(commitChanges).toHaveBeenCalledWith(state.worktree);
    expect(state.insertedIntent).toHaveLength(1);
    expect(state.insertedIntent[0][4]).toBe(candidateSha);
    expect(state.insertedIntent[0][6]).toBe(botReviewRecord.ref.iid);
    expect(state.insertedIntent[0][9]).toMatch(/^reply:/u);
    expect(state.worktrees.stageReply).toHaveBeenCalledWith(
      { source }, expect.any(String), `> Added the empty-input guard.\n> /merge\n> @\u200Bteam\n\nPushed \`${candidateSha}\`.`,
    );
    expect(publisherMock.resume).toHaveBeenCalledOnce();
  });

  it.each([
    ["implement", candidateSha],
    ["follow_up", null],
  ] as const)("blocks %s before coding if only the MR ref still matches", async (action, branchHead) => {
    const state = await runScenario({ action, linked: true, branchHead });
    expect(state.result).toBe("needs_attention");
    expect(state.currentJob.reasonCode).toBe("REMOTE_BRANCH_CHANGED");
    expect(state.provider.loadWorkItem).toHaveBeenCalledTimes(2);
    expect(state.worktrees.fetchBase).toHaveBeenCalledWith(
      { source }, { reviewIid: botReviewRecord.ref.iid, expectedSha: sha },
    );
    expect(remoteHead).toHaveBeenCalledWith("/worker/cache", expect.anything(), branch);
    expect(state.worktrees.prepareWorktree).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
    expect(state.insertedIntent).toHaveLength(0);
    expect(publisherMock.resume).not.toHaveBeenCalled();
  });

  it.each([
    ["implement", "missing label", approvedIssue({ labels: [] })],
    ["follow_up", "feedback label only", approvedIssue({ labels: ["feedback:ready"] })],
    ["implement", "closed issue", approvedIssue({ state: "closed" })],
  ] as const)("revokes %s on a %s in task context after admission", async (action, _reason, contextItem) => {
    const state = await runScenario({ action, contextItem });
    expect(state.result).toBe("cancelled");
    expect(state.sqlCalls.some(sql => sql.includes("UPDATE autoworker.approval_generations"))).toBe(true);
    expect(state.recordRunnerStarting).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
    expect(state.insertedIntent).toHaveLength(0);
  });

  it("does not start a runner or publish when an open review has closed before context loading", async () => {
    const state = await runScenario({
      action: "follow_up",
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
    expect(state.recordRunnerStopped).toHaveBeenCalledOnce();
    expect(state.monitorStop).toHaveBeenCalledOnce();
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

  it("resumes a saved publication without starting ACP, checking out, or creating new intent", async () => {
    const publication: PublicationRecord = {
      branch, target: "main", expectedSha: sha, candidateSha, pushedSha: null,
      reviewIid: null, reviewUrl: null, replyMarker: null, replyNoteId: null,
      reviewHeadSha: null, dispatching: null, outcome: "intent",
    };
    const state = await runScenario({
      action: "implement", publication, publisherOutcome: "retry",
    });

    expect(state.result).toBe("retry");
    expect(publisherMock.resume).toHaveBeenCalledOnce();
    expect(runAgent).not.toHaveBeenCalled();
    expect(state.worktrees.prepareWorktree).not.toHaveBeenCalled();
    expect(state.sqlCalls.some(sql => sql.includes("INSERT INTO autoworker.publications"))).toBe(false);
    expect(state.worktrees.removeJob).not.toHaveBeenCalled();
  });

  it("does not load configuration or call the publisher for a terminal job", async () => {
    const state = await runScenario({ action: "implement", initialState: "succeeded", terminal: true });

    expect(state.result).toBe("succeeded");
    expect(state.configLoad).not.toHaveBeenCalled();
    expect(publisherMock.resume).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("settles cancellation before loading configuration when no intent exists", async () => {
    const state = await runScenario({ action: "implement", initialState: "cancel_requested" });

    expect(state.result).toBe("cancelled");
    expect(state.configLoad).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("marks publishing without an intent as needs_attention", async () => {
    const state = await runScenario({ action: "implement", initialState: "publishing" });

    expect(state.result).toBe("needs_attention");
    expect(state.currentJob.reasonCode).toBe("PUBLICATION_INTENT_MISSING");
    expect(runAgent).not.toHaveBeenCalled();
    expect(publisherMock.resume).not.toHaveBeenCalled();
  });

  it("propagates database failures while a durable publication intent exists", async () => {
    const error = new Error("publication state unavailable");
    const publication: PublicationRecord = {
      branch, target: "main", expectedSha: sha, candidateSha, pushedSha: null,
      reviewIid: null, reviewUrl: null, replyMarker: null, replyNoteId: null,
      reviewHeadSha: null, dispatching: null, outcome: "intent",
    };

    await expect(runScenario({ action: "implement", publication, publisherError: error })).rejects.toBe(error);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("preserves artifacts when the attempt is aborted and always stops its monitor", async () => {
    const state = await runScenario({
      action: "implement", linked: false, review: null, abortDuringRunner: true,
    });

    expect(state.error).toMatchObject({ message: "attempt lease lost" });
    expect(state.worktrees.prepareWorktree).toHaveBeenCalledOnce();
    expect(state.worktrees.removeJob).toHaveBeenCalledOnce();
    expect(state.monitorStop).toHaveBeenCalledOnce();
  });

  it.each([
    ["@autoworker explain why we use a loop", "The loop preserves insertion order."],
    ["Can we change this?", "Which ordering do you want to change?"],
  ])("returns the model reply without pushing when approved feedback has no diff: %s", async (commentBody, modelOutput) => {
    const state = await runScenario({ action: "follow_up", commentBody, modelOutput, check: ["verify"] });

    expect(state.result).toBe("succeeded");
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      mode: "code", task: expect.stringContaining(commentBody),
    }), expect.any(AbortSignal));
    expect(runCheck).not.toHaveBeenCalled();
    expect(state.worktrees.pinCandidate).not.toHaveBeenCalled();
    expect(state.worktrees.stageReply).toHaveBeenCalledWith({ source }, expect.any(String), `> ${modelOutput}`);
    expect(state.insertedIntent[0][4]).toBeNull();
    expect(state.insertedIntent[0][9]).toMatch(/^reply:/u);
  });

  it.each(["reply", "clarify"] as const)("keeps %s jobs read-only and lets the model explain missing approval", async action => {
    const modelOutput = "Updating the loop requires approval on the linked issue.";
    const state = await runScenario({ action, commentBody: "@autoworker fix the loop", modelOutput });

    expect(state.result).toBe("succeeded");
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      mode: "answer", task: expect.stringContaining("implementation approval"),
    }), expect.any(AbortSignal));
    expect(commitChanges).not.toHaveBeenCalled();
    expect(state.worktrees.pinCandidate).not.toHaveBeenCalled();
    expect(state.worktrees.stageReply).toHaveBeenCalledWith({ source }, expect.any(String), `> ${modelOutput}`);
    expect(state.insertedIntent).toHaveLength(1);
  });

  it("reports the pushed commit even when the agent returns no summary", async () => {
    const state = await runScenario({ action: "follow_up", changedSha: candidateSha, modelOutput: " " });
    expect(state.worktrees.stageReply).toHaveBeenCalledWith({ source }, expect.any(String), `Pushed \`${candidateSha}\`.`);
  });

  it("does not start ACP or create intent when the reply marker already exists", async () => {
    const state = await runScenario({ action: "reply", alreadyAnswered: true });

    expect(state.result).toBe("succeeded");
    expect(runAgent).not.toHaveBeenCalled();
    expect(state.worktrees.prepareWorktree).not.toHaveBeenCalled();
    expect(state.worktrees.stageReply).not.toHaveBeenCalled();
    expect(state.insertedIntent).toHaveLength(0);
    expect(publisherMock.resume).not.toHaveBeenCalled();
  });

  it("quotes, escapes mentions, and preserves each model-output line as reply content", async () => {
    const state = await runScenario({
      action: "reply", modelOutput: " /merge\n@team\n\nhello ",
    });

    expect(state.worktrees.stageReply).toHaveBeenCalledWith(
      { source }, expect.any(String), "> /merge\n> @\u200Bteam\n> \n> hello",
    );
    expect(state.insertedIntent).toHaveLength(1);
  });

  it("limits model replies to 12,000 characters before line quoting", async () => {
    const state = await runScenario({ action: "reply", modelOutput: "x".repeat(12_001) });

    expect(state.worktrees.stageReply).toHaveBeenCalledWith(
      { source }, expect.any(String), `> ${"x".repeat(12_000)}`,
    );
  });

  it("checks candidate B and stages no candidate, reply, or intent when that check fails", async () => {
    const state = await runScenario({
      action: "follow_up", changedSha: candidateSha, check: ["verify"], checkPass: false,
    });

    expect(state.result).toBe("failed");
    expect(state.currentJob.reasonCode).toBe("CHECK_FAILED");
    expect(state.worktrees.prepareCheckCheckout).toHaveBeenCalledWith({ source }, state.worktree, candidateSha);
    expect(runCheck).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/worker/jobs/check-checkout" }), ["verify"], expect.any(AbortSignal),
    );
    expect(state.worktrees.pinCandidate).not.toHaveBeenCalled();
    expect(state.worktrees.stageReply).not.toHaveBeenCalled();
    expect(state.insertedIntent).toHaveLength(0);
    expect(publisherMock.resume).not.toHaveBeenCalled();
  });

  it("preserves final artifacts and requests replacement when check shutdown is unconfirmed", async () => {
    const state = await runScenario({
      action: "follow_up", changedSha: candidateSha, check: ["verify"],
      checkError: new RunnerError("ACP_CLEANUP_UNCONFIRMED"),
    });

    expect(state.result).toBe("needs_attention");
    expect(state.currentJob.reasonCode).toBe("RUNNER_STOP_UNCONFIRMED");
    expect(state.recordRunnerStopped).not.toHaveBeenCalled();
    expect(state.worktrees.removeJob).toHaveBeenCalledOnce();
    expect(state.onRunnerCleanupUnconfirmed).toHaveBeenCalledOnce();
    expect(state.monitorStop).toHaveBeenCalledOnce();
  });
});
