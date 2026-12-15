import { DeliveryError, ProviderWriteRejected, ReviewBranchConflict } from "../../src/providers/contracts.js";
import type {
  CommentRef,
  DispatchWrite,
  DraftReview,
  GitCredential,
  Normalization,
  Payload,
  RawDelivery,
  RepositoryProvider,
  Review,
  ReviewProvider,
  ThreadNote,
  ThreadOperation,
  ThreadResult,
  VerifiedDelivery,
  WorkItem,
  WorkItemProvider,
  WorkItemRef,
} from "../../src/providers/contracts.js";
import type { SourceConfig } from "../../src/config/schema.js";
import { botActor, botReview, comment, discussion, issue, source } from "./fixtures.js";

type WriteEffect = "draft" | "reply";

function isPayload(value: unknown): value is Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type FakeWriteOutcome =
  | { kind: "success" }
  | { kind: "proven_rejection"; code: ConstructorParameters<typeof ProviderWriteRejected>[0] }
  | { kind: "unknown_failure"; error?: Error }
  | { kind: "lost_response"; error?: Error };

interface Deferred {
  started: Promise<void>;
  release(): void;
  wait(): Promise<void>;
}

function deferred(): Deferred {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { started, release, wait: async () => { markStarted(); await released; } };
}

export interface FakeProviderOptions {
  secret?: string;
  credential?: GitCredential;
  defaultBranch?: string;
}

export class FakeProvider implements WorkItemProvider, ReviewProvider, RepositoryProvider {
  readonly issueReads: Array<{ source: SourceConfig; ref: WorkItemRef }> = [];
  readonly reviewReads: Array<{ source: SourceConfig; ref: Review["ref"] }> = [];
  readonly discussionReads: Array<{ source: SourceConfig; ref: CommentRef; kind: ThreadOperation["kind"] }> = [];
  readonly draftWrites: Array<{ source: SourceConfig; draft: DraftReview }> = [];
  readonly replyWrites: Array<{ source: SourceConfig; ref: CommentRef; marker: string; body: string }> = [];

  private readonly issues = new Map<string, WorkItem>();
  private readonly reviews = new Map<string, Review>();
  private readonly threads = new Map<string, ReturnType<typeof discussion>>();
  private readonly normalizations = new Map<string, Normalization>();
  private readonly outcomes: Record<WriteEffect, FakeWriteOutcome[]> = { draft: [], reply: [] };
  private readonly gates: Record<WriteEffect, Deferred[]> = { draft: [], reply: [] };
  private readonly secret: string;
  private readonly credential: GitCredential;
  private readonly defaultBranch: string;
  private nextNoteId = 1000;
  private nextReviewIid = 100;
  private nextDeliveryId = 1;

  constructor(options: FakeProviderOptions = {}) {
    this.secret = options.secret ?? "fake-webhook-secret";
    this.credential = options.credential ?? {
      remoteUrl: "https://gitlab.example.test/project.git",
      username: "bot",
      password: "fake-token",
    };
    this.defaultBranch = options.defaultBranch ?? "main";
    this.setIssue(issue());
  }

  setIssue(value: WorkItem): void {
    this.issues.set(this.issueKey(value.ref), structuredClone(value));
  }

  setIssueLabels(ref: WorkItemRef, labels: string[]): void {
    const current = this.issues.get(this.issueKey(ref)) ?? issue({ ref });
    this.setIssue({ ...current, labels: [...labels] });
  }

  setIssueState(ref: WorkItemRef, state: WorkItem["state"]): void {
    const current = this.issues.get(this.issueKey(ref)) ?? issue({ ref });
    this.setIssue({ ...current, state });
  }

  setReview(value: Review): void {
    this.reviews.set(this.reviewKey(value.ref), structuredClone(value));
  }

  setReviewHead(ref: Review["ref"], headSha: string): void {
    const current = this.reviews.get(this.reviewKey(ref)) ?? botReview({ ref });
    this.setReview({ ...current, headSha });
  }

  setReviewState(ref: Review["ref"], state: Review["state"]): void {
    const current = this.reviews.get(this.reviewKey(ref)) ?? botReview({ ref });
    this.setReview({ ...current, state });
  }

  setDiscussion(ref: CommentRef, value: ReturnType<typeof discussion>): void {
    this.threads.set(this.threadKey(ref), structuredClone(value));
  }

  setDiscussionVisibility(ref: CommentRef, noteId: number, internal: boolean): void {
    const key = this.threadKey(ref);
    const current = this.threads.get(key) ?? discussion();
    this.threads.set(key, {
      ...current,
      notes: current.notes.map(note => note.id === noteId ? { ...note, internal } : note),
    });
  }

  setNormalization(caseId: string, value: Normalization): void {
    this.normalizations.set(caseId, value);
  }

  queueWriteOutcome(effect: WriteEffect, outcome: FakeWriteOutcome): void {
    this.outcomes[effect].push(outcome);
  }

  /** Pause the next matching write until the test explicitly calls release(). */
  pauseNextWrite(effect: WriteEffect): { started: Promise<void>; release(): void } {
    const gate = deferred();
    this.gates[effect].push(gate);
    return { started: gate.started, release: gate.release };
  }

  verifyDelivery(testSource: SourceConfig, input: RawDelivery, secret: string): VerifiedDelivery {
    if (secret !== this.secret) throw new DeliveryError("INVALID_AUTH");
    let payload: Payload;
    try {
      const parsed: unknown = JSON.parse(input.body.toString("utf8"));
      if (!isPayload(parsed)) throw new Error("not an object");
      payload = parsed;
    } catch {
      throw new DeliveryError("INVALID_DELIVERY");
    }
    const projectIds = [payload.project_id].filter(value => value !== undefined);
    if (projectIds.length === 0 || projectIds.some(value => value !== testSource.projectId)) {
      throw new DeliveryError("WRONG_PROJECT");
    }
    const deliveryHeader = input.headers["webhook-id"] ?? input.headers["idempotency-key"];
    const suppliedId = typeof deliveryHeader === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(deliveryHeader)
      ? deliveryHeader
      : undefined;
    return { deliveryKey: suppliedId ?? `fake-delivery-${this.nextDeliveryId++}`, payload };
  }

  normalizeEvent(_source: SourceConfig, payload: Payload): Normalization {
    const key = typeof payload.fakeCase === "string" ? payload.fakeCase : "";
    const value = this.normalizations.get(key);
    return value ?? { kind: "ignored", reason: "UNSUPPORTED_EVENT" };
  }

  async loadWorkItem(_source: SourceConfig, ref: WorkItemRef): Promise<WorkItem> {
    this.issueReads.push({ source: _source, ref: structuredClone(ref) });
    const value = this.issues.get(this.issueKey(ref));
    if (!value) throw new Error(`Fake issue not found: ${this.issueKey(ref)}`);
    return structuredClone(value);
  }

  async loadReview(_source: SourceConfig, ref: Review["ref"]): Promise<Review> {
    this.reviewReads.push({ source: _source, ref: structuredClone(ref) });
    const value = this.reviews.get(this.reviewKey(ref));
    if (!value) throw new Error(`Fake review not found: ${this.reviewKey(ref)}`);
    return structuredClone(value);
  }

  async findOpenReviewByBranch(
    source: SourceConfig,
    sourceBranch: string,
  ): Promise<Review | null> {
    const matches = [...this.reviews.values()].filter(review =>
      review.state === "opened" && review.ref.projectId === source.projectId &&
      review.sourceProjectId === source.projectId && review.sourceBranch === sourceBranch);
    if (new Set(matches.map(review => review.ref.iid)).size > 1) throw new ReviewBranchConflict();
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  async createDraftReview(
    _source: SourceConfig,
    draft: DraftReview,
    dispatch: DispatchWrite,
  ): Promise<Review> {
    this.draftWrites.push({ source: _source, draft: structuredClone(draft) });
    await this.waitForWrite("draft");
    const outcome = this.nextOutcome("draft");
    if (outcome.kind === "proven_rejection") throw new ProviderWriteRejected(outcome.code);
    if (outcome.kind === "unknown_failure") throw outcome.error ?? new Error("Fake draft result is unknown.");

    const created = botReview({
      ref: { sourceId: _source.id, projectId: _source.projectId, kind: "review", iid: this.nextReviewIid++ },
      sourceBranch: draft.sourceBranch,
      targetBranch: draft.targetBranch,
      state: "opened",
      draft: true,
    });
    const written = await dispatch(async () => {
      this.setReview(created);
      return created;
    });
    if (outcome.kind === "lost_response") {
      throw outcome.error ?? new Error("Fake response was lost after draft creation.");
    }
    return structuredClone(written);
  }

  async findOrReplyToThread(_source: SourceConfig, ref: CommentRef, operation: ThreadOperation): Promise<ThreadResult> {
    this.discussionReads.push({ source: _source, ref: structuredClone(ref), kind: operation.kind });
    const key = this.threadKey(ref);
    const thread = this.threads.get(key);
    if (operation.kind === "load") {
      const note = thread?.notes.find(value => value.id === ref.noteId);
      return thread && note && !note.internal
        ? {
          kind: "thread",
          thread: { ...structuredClone(thread), notes: thread.notes.filter(value => !value.internal).map(value => structuredClone(value)) },
          note: structuredClone(note),
        }
        : { kind: "thread_not_found" };
    }
    if (operation.kind === "find_reply") {
      const note = thread?.notes.find(value => value.body.includes(`<!-- autoworker:${operation.marker} -->`) && !value.internal);
      return note ? { kind: "reply", note: structuredClone(note), existing: true } : { kind: "reply_not_found" };
    }

    this.replyWrites.push({
      source: _source, ref: structuredClone(ref), marker: operation.marker, body: operation.body,
    });
    await this.waitForWrite("reply");
    const outcome = this.nextOutcome("reply");
    if (outcome.kind === "proven_rejection") throw new ProviderWriteRejected(outcome.code);
    if (outcome.kind === "unknown_failure") throw outcome.error ?? new Error("Fake reply result is unknown.");

    const note: ThreadNote = comment({
      id: this.nextNoteId++,
      author: botActor(),
      body: `${operation.body}\n\n<!-- autoworker:${operation.marker} -->`,
      internal: false,
    });
    const written = await operation.dispatch(async () => {
      const updated = thread ?? discussion([], { subject: ref.subject });
      this.threads.set(key, { ...updated, notes: [...updated.notes, note] });
      return note;
    });
    if (outcome.kind === "lost_response") {
      throw outcome.error ?? new Error("Fake response was lost after reply creation.");
    }
    return { kind: "reply", note: structuredClone(written), existing: false };
  }

  async repositoryAccess(): Promise<{ defaultBranch: string; credential: GitCredential }> {
    return { defaultBranch: this.defaultBranch, credential: structuredClone(this.credential) };
  }

  private async waitForWrite(effect: WriteEffect): Promise<void> {
    const gate = this.gates[effect].shift();
    if (gate) await gate.wait();
  }

  private nextOutcome(effect: WriteEffect): FakeWriteOutcome {
    return this.outcomes[effect].shift() ?? { kind: "success" };
  }

  private issueKey(ref: WorkItemRef): string {
    return `${ref.sourceId}:${ref.projectId}:issue:${ref.iid}`;
  }

  private reviewKey(ref: Review["ref"]): string {
    return `${ref.sourceId}:${ref.projectId}:review:${ref.iid}`;
  }

  private threadKey(ref: CommentRef): string {
    return `${ref.subject.sourceId}:${ref.subject.projectId}:${ref.subject.kind}:${ref.subject.iid}:note:${ref.noteId}`;
  }
}
