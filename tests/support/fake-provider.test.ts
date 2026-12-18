import { describe, expect, it } from "vitest";
import { ProviderWriteRejected, ReviewBranchConflict } from "../../src/providers/contracts.js";
import { FakeProvider } from "./fake-provider.js";
import { botReview, discussion, issue, publicComment, source, workItemRef } from "./fixtures.js";

const reviewRef = botReview().ref;

describe("test fake provider", () => {
  it("serves current issue labels/state, review head/state, and public discussion reads", async () => {
    const provider = new FakeProvider();
    provider.setIssueLabels(workItemRef(), ["agent:ready"]);
    provider.setIssueState(workItemRef(), "closed");
    provider.setReviewHead(reviewRef, "c".repeat(40));
    provider.setReviewState(reviewRef, "closed");
    provider.setDiscussion(
      { subject: reviewRef, noteId: 81 },
      {
        id: "discussion-1",
        subject: reviewRef,
        individualNote: false,
        notes: [publicComment(), publicComment({ id: 82, internal: true, body: "private" })],
      },
    );

    await expect(provider.loadWorkItem(source, workItemRef())).resolves.toMatchObject({
      state: "closed",
      labels: ["agent:ready"],
    });
    await expect(provider.loadReview(source, reviewRef)).resolves.toMatchObject({
      state: "closed",
      headSha: "c".repeat(40),
    });
    const result = await provider.findOrReplyToThread(
      source, { subject: reviewRef, noteId: 81 }, { kind: "load" },
    );
    expect(result).toMatchObject({
      kind: "thread",
      note: { internal: false },
      thread: { notes: [{ id: 81 }] },
    });
    expect(provider.issueReads).toHaveLength(1);
    expect(provider.reviewReads).toHaveLength(1);
    expect(provider.discussionReads).toMatchObject([{ kind: "load", ref: { noteId: 81 } }]);
  });

  it("finds the same source branch even when its review targets another branch", async () => {
    const provider = new FakeProvider();
    const review = botReview({ targetBranch: "release" });
    provider.setReview(review);
    await expect(provider.findOpenReviewByBranch(source, review.sourceBranch)).resolves.toEqual(review);
  });

  it("ignores an identically named branch from a fork", async () => {
    const provider = new FakeProvider();
    const fork = botReview({ sourceProjectId: source.projectId + 1 });
    provider.setReview(fork);
    await expect(provider.findOpenReviewByBranch(source, fork.sourceBranch)).resolves.toBeNull();
    const local = botReview({ ref: { ...reviewRef, iid: reviewRef.iid + 1 } });
    provider.setReview(local);
    await expect(provider.findOpenReviewByBranch(source, local.sourceBranch)).resolves.toEqual(local);
  });

  it("supports success, proven rejection, unknown failure, and lost response after draft creation", async () => {
    const provider = new FakeProvider();
    const draft = { sourceBranch: "autoworker/project/11", targetBranch: "main", title: "Work", description: "Draft" };
    const dispatch = async <T>(begin: () => Promise<T>) => begin();

    await expect(provider.createDraftReview(source, draft, dispatch)).resolves.toMatchObject({ state: "opened" });
    provider.queueWriteOutcome("draft", { kind: "proven_rejection", code: "VALIDATION_REJECTED" });
    await expect(provider.createDraftReview(source, draft, dispatch))
      .rejects.toBeInstanceOf(ProviderWriteRejected);

    const unknown = new Error("transport unavailable");
    provider.queueWriteOutcome("draft", { kind: "unknown_failure", error: unknown });
    await expect(provider.createDraftReview(source, draft, dispatch)).rejects.toBe(unknown);

    provider.queueWriteOutcome("draft", { kind: "lost_response", error: new Error("connection lost") });
    await expect(provider.createDraftReview(source, draft, dispatch)).rejects.toThrow("connection lost");
    await expect(provider.findOpenReviewByBranch(source, draft.sourceBranch))
      .rejects.toBeInstanceOf(ReviewBranchConflict);
    expect(provider.draftWrites).toHaveLength(4);
  });

  it("supports reply rejection, unknown failure, and a lost response discoverable by marker", async () => {
    const provider = new FakeProvider();
    const ref = { subject: reviewRef, noteId: 81 };
    provider.setDiscussion(ref, discussion([publicComment()]));
    const operation = {
      kind: "reply" as const,
      marker: "reply:lost-response",
      body: "A test response",
      dispatch: async <T>(begin: () => Promise<T>) => begin(),
    };

    provider.queueWriteOutcome("reply", { kind: "proven_rejection", code: "VALIDATION_REJECTED" });
    await expect(provider.findOrReplyToThread(source, ref, operation))
      .rejects.toBeInstanceOf(ProviderWriteRejected);

    const unknown = new Error("reply transport unavailable");
    provider.queueWriteOutcome("reply", { kind: "unknown_failure", error: unknown });
    await expect(provider.findOrReplyToThread(source, ref, operation)).rejects.toBe(unknown);

    provider.queueWriteOutcome("reply", { kind: "lost_response", error: new Error("reply response lost") });
    await expect(provider.findOrReplyToThread(source, ref, operation)).rejects.toThrow("reply response lost");
    await expect(provider.findOrReplyToThread(source, ref, {
      kind: "find_reply",
      marker: operation.marker,
    })).resolves.toMatchObject({ kind: "reply", existing: true });
    expect(provider.replyWrites).toHaveLength(3);
  });

  it("supports changing issue, review, discussion, and note visibility state while logging reads", async () => {
    const provider = new FakeProvider();
    const ref = { subject: reviewRef, noteId: 81 };
    provider.setIssue(issue({ title: "Initial title", labels: ["agent:ready"] }));
    provider.setIssueLabels(workItemRef(), ["agent:ready", "priority:high"]);
    provider.setIssueState(workItemRef(), "closed");
    provider.setReview(botReview({ headSha: "b".repeat(40) }));
    provider.setReviewHead(reviewRef, "c".repeat(40));
    provider.setReviewState(reviewRef, "closed");
    const otherRef = { subject: reviewRef, noteId: 82 };
    const history = discussion([
      publicComment({ id: 81, body: "Original note" }),
      publicComment({ id: 82, body: "Other note" }),
    ]);
    provider.setDiscussion(ref, history);
    provider.setDiscussion(otherRef, history);
    provider.setDiscussionVisibility(otherRef, 82, true);

    await expect(provider.loadWorkItem(source, workItemRef())).resolves.toMatchObject({
      state: "closed",
      labels: ["agent:ready", "priority:high"],
    });
    await expect(provider.loadReview(source, reviewRef)).resolves.toMatchObject({
      state: "closed",
      headSha: "c".repeat(40),
    });
    await expect(provider.findOrReplyToThread(source, ref, { kind: "load" })).resolves.toMatchObject({
      kind: "thread",
      thread: { notes: [{ id: 81 }, { id: 82 }] },
    });
    await expect(provider.findOrReplyToThread(source, {
      subject: reviewRef,
      noteId: 82,
    }, { kind: "load" })).resolves.toEqual({ kind: "thread_not_found" });
    provider.setDiscussionVisibility(otherRef, 82, false);
    await expect(provider.findOrReplyToThread(source, otherRef, { kind: "load" })).resolves.toMatchObject({
      kind: "thread",
      note: { id: 82, internal: false },
    });
    expect(provider.issueReads).toHaveLength(1);
    expect(provider.reviewReads).toHaveLength(1);
    expect(provider.discussionReads).toMatchObject([
      { kind: "load", ref: { noteId: 81 } },
      { kind: "load", ref: { noteId: 82 } },
      { kind: "load", ref: { noteId: 82 } },
    ]);
  });

  it("releases a paused write only after explicit synchronization", async () => {
    const provider = new FakeProvider();
    const gate = provider.pauseNextWrite("reply");
    let completed = false;
    const reply = provider.findOrReplyToThread(source, { subject: reviewRef, noteId: 81 }, {
      kind: "reply",
      marker: "reply:gate",
      body: "A reply",
      dispatch: async <T>(begin: () => Promise<T>) => begin(),
    }).then(result => { completed = true; return result; });

    await gate.started;
    expect(completed).toBe(false);
    gate.release();
    await expect(reply).resolves.toMatchObject({ kind: "reply", existing: false });
    expect(provider.replyWrites).toHaveLength(1);
  });
});
