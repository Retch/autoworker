import { describe, expect, it, vi } from "vitest";
import { resolveConfig, type ResolvedBinding } from "../../src/config/resolve.js";
import { botBranch } from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import type { SourceConfig } from "../../src/config/schema.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { assertRunnerAvailable } from "../../src/runner/process.js";
import { commitChanges, remoteHead } from "../../src/worker/git.js";
import { loadTaskContext } from "../../src/worker/context.js";
import { verifyPendingBotBranch } from "../../src/worker/pending-branch.js";
import { prepareProfileSkills } from "../../src/skills/lock.js";
import { RunWorker } from "../../src/worker/run.js";

vi.mock("../../src/runner/acp-stdio.js", () => ({ runAgent: vi.fn() }));
vi.mock("../../src/runner/process.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/runner/process.js")>();
  return { ...actual, assertRunnerAvailable: vi.fn() };
});
vi.mock("../../src/worker/git.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/worker/git.js")>();
  return { ...actual, commitChanges: vi.fn(), remoteHead: vi.fn() };
});
vi.mock("../../src/worker/context.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/worker/context.js")>();
  return { ...actual, loadTaskContext: vi.fn() };
});
vi.mock("../../src/worker/pending-branch.js", () => ({ verifyPendingBotBranch: vi.fn() }));
vi.mock("../../src/skills/lock.js", () => ({ prepareProfileSkills: vi.fn() }));
vi.mock("../../src/worker/check.js", () => ({ runCheck: vi.fn() }));
vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});

const sha = "a".repeat(40);
const source = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.com",
  projectId: 5,
  webhookSecretRef: "WEBHOOK_SECRET",
  botTokenRef: "GITLAB_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
} as SourceConfig;
const key = "gitlab:https://gitlab.example.com:5";
const branch = botBranch({ workItemProjectKey: key, workItemIid: 42 });
const review = {
  ref: { sourceId: "gitlab", projectId: 5, kind: "review", iid: 10 },
  state: "opened",
  author: { sourceId: "gitlab", userId: 900 },
  sourceProjectId: 5,
  sourceBranch: branch,
  targetBranch: "main",
  headSha: sha,
  draft: true,
};
const workItem = {
  ref: { kind: "work_item" as const, sourceId: "gitlab", projectId: 5, iid: 42 },
  state: "open" as const,
  labels: ["agent:ready"],
  title: "Linked work item",
  description: "Current item context",
};

function job(): JobRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    configRevision: "c".repeat(40),
    deliveryId: null,
    bindingId: "implement",
    approvalId: "00000000-0000-4000-8000-000000000011",
    workItemSourceId: source.id,
    workItemProjectKey: key,
    workItemIid: 42,
    repositorySourceId: source.id,
    repositoryKey: key,
    reviewIid: null,
    commentSubject: null,
    noteId: null,
    commentActorId: null,
    commentBodySha: null,
    action: "implement",
    notBefore: new Date("2026-12-01T10:00:00Z"),
    state: "running",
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
  };
}

describe("linked review precedence over pending bot-branch adoption", () => {
  it("uses the linked review's head and context without looking up pending ownership", async () => {
    const currentJob = job();
    const link = {
      branch,
      workItemSourceId: source.id,
      workItemProjectKey: key,
      workItemIid: currentJob.workItemIid,
      reviewIid: review.ref.iid,
      implementationBindingId: "implement",
      targetBranch: "main",
      confirmedSha: sha,
    };
    const binding = {
      binding: { id: "implement" },
      enabled: true,
      workflow: { id: "implementation", action: { type: "implement" } },
      profile: { id: "implementation-profile", model: "openai/test-model", instructions: "Use current context." },
      workItems: source,
      repository: source,
      repositoryKey: key,
    } as unknown as ResolvedBinding;
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[binding.binding.id, binding]]),
      limits: { codingDeadlineSeconds: 60 },
      main: { runner: { command: "opencode", args: [] } },
    } as never);
    vi.mocked(loadTaskContext).mockResolvedValue({ item: workItem, review, comment: null } as never);
    vi.mocked(prepareProfileSkills).mockResolvedValue({ required: [], optional: [] } as never);
    vi.mocked(runAgent).mockResolvedValue({ stopReason: "end_turn", output: "" } as never);
    vi.mocked(commitChanges).mockResolvedValue(null);
    vi.mocked(remoteHead).mockResolvedValue(sha);

    const queries: string[] = [];
    const tx = {
      executeSql: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) return { rows: [] };
        if (sql.includes("FROM autoworker.work_links")) return { rows: [link] };
        if (sql.includes("SET state = $3")) return { rows: [{ id: currentJob.id }] };
        return { rows: [{ id: currentJob.id }] };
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
    const worktree = { jobId: currentJob.id, path: "/job/checkout", runtimePath: "/job", baseSha: sha };
    const worktrees = {
      repositoryDirectory: vi.fn(async () => "/cache"),
      removeJob: vi.fn(async () => undefined),
      fetchBase: vi.fn(async () => ({ sha, defaultBranch: "main" })),
      prepareWorktree: vi.fn(async () => worktree),
      finishEditing: vi.fn(async () => undefined),
    };
    const provider = {
      repositoryAccess: vi.fn(async () => ({ defaultBranch: "main", credential: {} })),
      findOpenReviewByBranch: vi.fn(async () => review),
    };
    const worker = new RunWorker({
      store: store as never,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      providers: { get: () => provider } as never,
      runtimeDirectory: "/tmp/pending-branch-linked-review",
      readModelKey: vi.fn(async () => "model-key"),
    });
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
    Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });
    vi.spyOn(worker.control, "assertWriteAllowed").mockResolvedValue({ job: currentJob, binding, approvedItem: workItem });
    vi.spyOn(worker.control, "monitor").mockReturnValue({
      signal: new AbortController().signal,
      stop: vi.fn(async () => undefined),
    } as never);
    vi.spyOn(worker.control, "recordRunnerStarting").mockResolvedValue(undefined);
    vi.spyOn(worker.control, "recordRunnerStopped").mockResolvedValue(undefined);

    await expect(worker.runJob(currentJob.id, attempt)).resolves.toBe("succeeded");

    expect(queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
    expect(verifyPendingBotBranch).not.toHaveBeenCalled();
    expect(remoteHead).toHaveBeenCalledWith("/cache", expect.anything(), branch);
    expect(worktrees.fetchBase).toHaveBeenCalledWith(
      { source }, { reviewIid: review.ref.iid, expectedSha: sha },
    );
    expect(loadTaskContext).toHaveBeenCalledWith(currentJob, binding, expect.anything(), link, workItem);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({
      model: "openai/test-model",
      instructions: "Use current context.",
      task: expect.stringContaining("Current item context"),
    }), expect.any(AbortSignal));
    expect(assertRunnerAvailable).toHaveBeenCalled();
  });
});
