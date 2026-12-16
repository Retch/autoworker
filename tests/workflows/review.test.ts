import { describe, expect, it } from "vitest";
import { isBotReview } from "../../src/workflows/review.js";
import { binding, botReview, source } from "../support/fixtures.js";

describe("review ownership", () => {
  it("recognizes only the configured bot-owned review identity", () => {
    const configBinding = binding();
    const branch = "autoworker/project/11";
    expect(isBotReview(configBinding, botReview(), branch, 13)).toBe(true);
    expect(isBotReview(configBinding, botReview({ author: { sourceId: source.id, userId: 18 } }), branch))
      .toBe(false);
    expect(isBotReview(configBinding, botReview({ sourceBranch: "human/branch" }), branch)).toBe(false);
  });
});
