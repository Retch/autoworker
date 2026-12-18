import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config/resolve.js";
import { botBranch, type PendingBotBranch, type WorkLink } from "../../src/db/publication.js";
import type { JobRecord, RuntimeTransaction } from "../../src/db/store.js";
import { ReviewBranchConflict, type Review } from "../../src/providers/contracts.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { selectBranch } from "../../src/worker/branch.js";
import { assertConfirmedReview } from "../../src/worker/context.js";
import { remoteHead } from "../../src/worker/git.js";
import { RunWorker } from "../../src/worker/run.js";
import { approvalScope } from "../../src/workflows/approval.js";
import { routeEvent } from "../../src/workflows/route.js";
import { approvedIssue, binding, botReview, issue, job, normalizedEvent, resolvedConfig, source } from "../support/fixtures.js";

vi.mock("../../src/worker/git.js", () => ({ remoteHead: vi.fn() }));
vi.mock("../../src/runner/acp-stdio.js", () => ({ runAgent: vi.fn() }));
vi.mock("../../src/config/resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/config/resolve.js")>();
  return { ...actual, resolveConfig: vi.fn() };
});

beforeEach(() => {
  vi.clearAllMocks();
});

const sha = "b".repeat(40);
const branchFor = (current = job()) => botBranch(current);

function linkedJob(overrides: Parameters<typeof job>[0] = {}) {
  return job({ state: "running", attemptId: "00000000-0000-4000-8000-000000000022", ...overrides });
}

function workLink(current = linkedJob(), overrides: Partial<WorkLink> = {}): WorkLink {
  return {
    branch: branchFor(current),
    workItemSourceId: current.workItemSourceId,
    workItemProjectKey: current.workItemProjectKey,
    workItemIid: current.workItemIid,
    reviewIid: 13,
    implementationBindingId: "implement",
    targetBranch: "main",
    confirmedSha: sha,
    ...overrides,
  };
}

function pendingBranch(current = linkedJob()): PendingBotBranch {
  return {
    repositoryKey: current.repositoryKey,
    branch: branchFor(current),
    workItemSourceId: current.workItemSourceId,
    workItemProjectKey: current.workItemProjectKey,
    workItemIid: current.workItemIid,
    implementationBindingId: current.bindingId,
    confirmedApprovalId: "00000000-0000-4000-8000-000000000010",
    targetBranch: "main",
    confirmedSha: sha,
    confirmedJobId: "00000000-0000-4000-8000-000000000019",
    confirmedAt: "2026-12-01T10:00:00.000Z",
  };
}

function reviewFor(current = linkedJob(), overrides: Partial<Review> = {}) {
  return botReview({
    ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
    sourceBranch: branchFor(current),
    targetBranch: "main",
    headSha: sha,
    ...overrides,
  });
}

function harness(options: {
  current?: ReturnType<typeof linkedJob>;
  link?: WorkLink | null;
  pending?: PendingBotBranch | null;
  review?: Review | null;
  onBranchLookup?: () => Promise<Review | null>;
}) {
  const current = options.current ?? linkedJob();
  const queries: string[] = [];
  const tx = {
    executeSql: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes("FROM autoworker.work_links")) return { rows: options.link ? [options.link] : [] };
      if (sql.includes("FROM autoworker.pending_bot_branches")) {
        return { rows: options.pending ? [{
          ...options.pending,
          workItemIid: String(options.pending.workItemIid),
        }] : [] };
      }
      return { rows: [] };
    }),
  } as unknown as RuntimeTransaction;
  const transaction = async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => action(tx);
  const attempt = {
    jobId: current.id,
    attemptId: current.attemptId!,
    signal: new AbortController().signal,
    transaction,
    settlementTransaction: transaction,
    assertQueueClaim: vi.fn(async () => undefined),
  };
  const provider = {
    loadWorkItem: vi.fn(async () => approvedIssue()),
    loadReview: vi.fn(async () => options.review ?? reviewFor(current)),
    findOpenReviewByBranch: vi.fn(async () =>
      options.onBranchLookup ? options.onBranchLookup() : options.review ?? reviewFor(current)),
    repositoryAccess: vi.fn(async () => ({
      defaultBranch: "main",
      credential: { remoteUrl: "https://gitlab.example.test/project.git", username: "bot", password: "secret" },
    })),
  };
  return {
    queries,
    provider,
    input: {
      job: current, binding: binding(), attempt,
      store: { getJob: vi.fn(async () => current) } as never,
      providers: { get: () => provider } as never,
      loadItem: provider.loadWorkItem,
      worktrees: {
        repositoryDirectory: vi.fn(async () => "/private/repository-cache"),
        fetchBase: vi.fn(async () => ({ sha, defaultBranch: "main" })),
      } as never,
    },
  };
}

describe("verified bot branch selection", () => {
  it("routes an approval and a later description edit to the same verified draft branch", async () => {
    const owner = binding();
    owner.binding.onDescriptionChange = true;
    const config = resolvedConfig([owner]);
    const approval = routeEvent(config, normalizedEvent({ type: "work_item.updated" }));
    if (approval.kind !== "matched" || !approval.grantsApproval) throw new Error("Missing initial grant");
    const initial = linkedJob(approvalScope(approval.binding, 11));
    const link = workLink(initial, { implementationBindingId: initial.bindingId });
    const review = reviewFor(initial);

    const event = normalizedEvent({
      type: "work_item.updated", labelsAdded: [],
      workItem: { description: "Handle empty input" },
      changes: { description: { previous: "Original", current: "Handle empty input" } },
    });
    const edit = routeEvent(config, event);
    if (edit.kind !== "matched" || edit.grantsApproval) throw new Error("Missing edit route");
    const current = linkedJob({ ...approvalScope(edit.binding, event.workItem.ref.iid), id: "edit-job" });
    const h = harness({ current, link, review });
    h.provider.loadWorkItem.mockResolvedValue(event.workItem);
    await expect(selectBranch({ ...h.input, binding: edit.binding })).resolves.toMatchObject({
      kind: "linked", branch: link.branch, review, context: { item: { description: "Handle empty input" } },
    });
  });

  it("selects a fresh implementation and loads its work item context once", async () => {
    const h = harness({});
    const selected = await selectBranch(h.input);

    expect(selected).toMatchObject({ kind: "fresh", branch: branchFor(h.input.job), context: { review: null } });
    expect(h.provider.loadWorkItem).toHaveBeenCalledOnce();
    expect(h.provider.loadReview).not.toHaveBeenCalled();
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(true);
  });

  it("selects a linked implementation only with its stored target and confirmed head", async () => {
    const current = linkedJob();
    const review = reviewFor(current);
    const h = harness({ current, link: workLink(current), review });

    const selected = await selectBranch(h.input);

    expect(selected).toMatchObject({ kind: "linked", link: workLink(current), review });
    expect(h.provider.findOpenReviewByBranch).toHaveBeenCalledWith(source, branchFor(current));
    expect(h.provider.loadWorkItem).toHaveBeenCalledOnce();
    expect(h.provider.loadReview).toHaveBeenCalledOnce();
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
  });

  it("selects a linked follow-up with the same verified review identity", async () => {
    const current = linkedJob({
      action: "follow_up", bindingId: "feedback", reviewIid: 13,
    });
    const review = reviewFor(current);
    const h = harness({ current, link: workLink(current), review });

    await expect(selectBranch(h.input)).resolves.toMatchObject({ kind: "linked", link: { reviewIid: 13 }, review });
    expect(h.provider.loadWorkItem).toHaveBeenCalledOnce();
    expect(h.provider.loadReview).toHaveBeenCalledOnce();
  });

  it("allows linked reply-only context without inventing legacy branch evidence", async () => {
    const current = linkedJob({
      action: "reply", bindingId: "feedback", reviewIid: 13,
    });
    const link = workLink(current, { targetBranch: null, confirmedSha: null });
    const review = reviewFor(current);
    const h = harness({ current, link, review });

    await expect(selectBranch(h.input)).resolves.toMatchObject({
      kind: "linked", link: { targetBranch: null, confirmedSha: null }, review,
    });
    expect(h.provider.loadWorkItem).toHaveBeenCalledOnce();
    expect(h.provider.loadReview).toHaveBeenCalledOnce();
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
  });

  it.each([
    ["wrong target", { targetBranch: "release" }, "WORK_LINK_CONFLICT"],
    ["wrong head", { headSha: "c".repeat(40) }, "REMOTE_BRANCH_CHANGED"],
  ] as const)("blocks a linked branch with a %s before loading agent context", async (_label, reviewChange, code) => {
    const current = linkedJob();
    const h = harness({
      current, link: workLink(current), review: reviewFor(current, reviewChange),
    });

    await expect(selectBranch(h.input)).rejects.toMatchObject({ code });
    expect(h.provider.loadWorkItem).not.toHaveBeenCalled();
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
  });

  it("blocks a legacy link without target/head and does not fall back to pending ownership", async () => {
    const current = linkedJob();
    const h = harness({
      current, link: workLink(current, { targetBranch: null, confirmedSha: null }),
      pending: pendingBranch(current),
    });

    await expect(selectBranch(h.input)).rejects.toMatchObject({ code: "LINKED_BRANCH_UNVERIFIED" });
    expect(h.provider.findOpenReviewByBranch).not.toHaveBeenCalled();
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
  });

  it("maps linked branch ambiguity to a hard link conflict", async () => {
    const current = linkedJob();
    const h = harness({
      current, link: workLink(current),
      onBranchLookup: async () => { throw new ReviewBranchConflict(); },
    });

    await expect(selectBranch(h.input)).rejects.toMatchObject({ code: "WORK_LINK_CONFLICT" });
    expect(h.queries.some(sql => sql.includes("pending_bot_branches"))).toBe(false);
  });

  it("verifies pending ownership and uses the verified base without loading another review", async () => {
    const current = linkedJob();
    const pending = pendingBranch(current);
    const review = reviewFor(current);
    const h = harness({ current, pending, review });
    vi.mocked(remoteHead).mockResolvedValue(sha);

    const selected = await selectBranch(h.input);

    expect(selected).toMatchObject({
      kind: "pending",
      verified: { baseSha: sha, review },
      context: { review },
    });
    expect(h.provider.findOpenReviewByBranch).toHaveBeenCalledOnce();
    expect(h.provider.loadReview).not.toHaveBeenCalled();
    expect(h.provider.loadWorkItem).toHaveBeenCalledOnce();
  });

  it.each([
    ["missing evidence", { targetBranch: null, confirmedSha: null }, "LINKED_BRANCH_UNVERIFIED"],
    ["wrong target", { targetBranch: "release", confirmedSha: sha }, "WORK_LINK_CONFLICT"],
    ["wrong head", { targetBranch: "main", confirmedSha: "c".repeat(40) }, "REMOTE_BRANCH_CHANGED"],
  ] as const)("asserts confirmed review evidence: %s", (_label, owner, code) => {
    expect(() => assertConfirmedReview(owner, reviewFor())).toThrowError(code);
  });

  it.each([
    ["implement", "wrong head", { headSha: "c".repeat(40) }, "REMOTE_BRANCH_CHANGED"],
    ["implement", "wrong target", { targetBranch: "release" }, "WORK_LINK_CONFLICT"],
    ["implement", "missing evidence", null, "LINKED_BRANCH_UNVERIFIED"],
    ["follow_up", "wrong head", { headSha: "c".repeat(40) }, "REMOTE_BRANCH_CHANGED"],
    ["follow_up", "wrong target", { targetBranch: "release" }, "WORK_LINK_CONFLICT"],
    ["follow_up", "missing evidence", null, "LINKED_BRANCH_UNVERIFIED"],
  ] as const)("blocks linked %s work with %s before running or pinning a candidate", async (
    action, _scenario, reviewChange, expectedCode,
  ) => {
    const current = linkedJob({
      action,
      bindingId: action === "implement" ? "implement" : "feedback",
      reviewIid: action === "implement" ? null : 13,
    });
    const link = workLink(current, reviewChange === null
      ? { targetBranch: null, confirmedSha: null }
      : {});
    const liveReview = reviewFor(current, reviewChange ?? {});
    const queries: string[] = [];
    const tx = {
      executeSql: vi.fn(async (sql: string, values: unknown[] = []) => {
        queries.push(sql);
        if (sql.includes("FROM autoworker.publications WHERE job_id = $1")) return { rows: [] };
        if (sql.includes("FROM autoworker.work_links")) return { rows: [link] };
        if (sql.includes("SET state = $3")) {
          current.state = values[2] as JobRecord["state"];
          current.reasonCode = values[3] as string;
          current.terminalAt = new Date();
          return { rows: [{ id: current.id }] };
        }
        return { rows: [] };
      }),
    } as unknown as RuntimeTransaction;
    const transaction = async <T>(callback: (transaction: RuntimeTransaction) => Promise<T>) => callback(tx);
    const attempt = {
      jobId: current.id, attemptId: current.attemptId!, signal: new AbortController().signal,
      transaction, settlementTransaction: transaction, assertQueueClaim: vi.fn(async () => undefined),
    };
    const provider = {
      loadWorkItem: vi.fn(async () => issue()),
      loadReview: vi.fn(async () => liveReview),
      findOpenReviewByBranch: vi.fn(async () => liveReview),
    };
    const currentBinding = binding({
      binding: { ...binding().binding, id: current.bindingId },
    });
    const worker = new RunWorker({
      store: { getJob: vi.fn(async () => current) } as never,
      config: { loadConfig: vi.fn(async () => ({})) } as never,
      providers: { get: () => provider } as never,
      runtimeDirectory: "/tmp/linked-branch-worker-test",
    });
    const worktrees = {
      removeJob: vi.fn(async () => undefined),
      pinCandidate: vi.fn(async () => undefined),
    };
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
    Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });
    vi.mocked(resolveConfig).mockReturnValue({
      bindings: new Map([[current.bindingId, currentBinding]]),
      limits: {},
    } as never);
    vi.spyOn(worker.control, "assertWriteAllowed").mockResolvedValue(undefined as never);
    vi.spyOn(worker.control, "monitor").mockReturnValue({
      signal: new AbortController().signal,
      stop: vi.fn(async () => undefined),
    } as never);

    await expect(worker.runJob(current.id, attempt)).resolves.toBe("needs_attention");

    expect(current.reasonCode).toBe(expectedCode);
    expect(runAgent).not.toHaveBeenCalled();
    expect(worktrees.pinCandidate).not.toHaveBeenCalled();
  });
});
