import { describe, expect, it } from "vitest";
import type { WorkLink } from "../../src/db/publication.js";
import { buildReviewTask, isBotReview } from "../../src/workflows/review.js";
import {
  binding, botReview, normalizedIssueCommentEvent, normalizedReviewCommentEvent, source,
} from "../support/fixtures.js";

const reviewComment = (body: string) => normalizedReviewCommentEvent({ comment: { id: 81, body } });

const linkedReview: WorkLink = {
  branch: "autoworker/project/11",
  workItemSourceId: source.id,
  workItemProjectKey: "gitlab:https://gitlab.example.test:5",
  workItemIid: 11,
  reviewIid: 13,
  implementationBindingId: "implement",
  targetBranch: "main",
  confirmedSha: "b".repeat(40),
};

describe("review feedback classification", () => {
  it.each([
    ["@autoworker explain the current behavior", "answer"],
    ["@autoworker fix the implementation", "fix"],
    ["@autoworker", "clarify"],
    ["@autoworker do something", "clarify"],
    ["Please update the implementation", "fix"],
    ["Why does this happen?", "answer"],
  ] as const)("classifies %s as %s without model-based routing", (body, kind) => {
    expect(buildReviewTask(reviewComment(body), linkedReview)).toEqual({ kind });
  });

  it("ignores unlinked reviews and unmentioned issue comments", () => {
    expect(buildReviewTask(reviewComment("@autoworker explain this"), null))
      .toEqual({ kind: "ignored", reasonCode: "NO_LINKED_REVIEW" });
    const issueComment = normalizedIssueCommentEvent({ comment: { id: 82, body: "Please update this" } });
    expect(buildReviewTask(issueComment, linkedReview)).toEqual({ kind: "ignored", reasonCode: "NO_MENTION" });
  });

  it("recognizes explicit explain and fix mentions on the linked work item", () => {
    const explain = normalizedIssueCommentEvent({
      comment: { id: 83, body: "@autoworker explain the linked change" },
    });
    const fix = normalizedIssueCommentEvent({
      comment: { id: 84, body: "@autoworker fix the linked change" },
    });

    expect(buildReviewTask(explain, linkedReview)).toEqual({ kind: "answer" });
    expect(buildReviewTask(fix, linkedReview)).toEqual({ kind: "fix" });
  });

  it("recognizes only the configured bot-owned review identity", () => {
    const configBinding = binding();
    expect(isBotReview(configBinding, botReview(), linkedReview.branch, linkedReview.reviewIid)).toBe(true);
    expect(isBotReview(configBinding, botReview({ author: { sourceId: source.id, userId: 18 } }), linkedReview.branch))
      .toBe(false);
    expect(isBotReview(configBinding, botReview({ sourceBranch: "human/branch" }), linkedReview.branch)).toBe(false);
  });
});
