import type { EventType, SourceConfig } from "../config/schema.js";

export type Payload = Readonly<Record<string, unknown>>;
export type DeliveryHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;
export type ReadSecret = (reference: string) => string | undefined | Promise<string | undefined>;

export interface RawDelivery {
  sourceId: string;
  headers: DeliveryHeaders;
  body: Buffer;
}

export interface VerifiedDelivery {
  deliveryKey: string;
  payload: Payload;
}

export class DeliveryError extends Error {
  constructor(readonly code: "INVALID_AUTH" | "INVALID_DELIVERY" | "WRONG_PROJECT" | "SECRET_UNAVAILABLE") {
    super(code);
    this.name = "DeliveryError";
  }
}

export class ProviderWriteRejected extends Error {
  constructor(readonly code:
    | "AUTHENTICATION_REJECTED"
    | "AUTHORIZATION_REJECTED"
    | "VALIDATION_REJECTED") {
    super(code);
    this.name = "ProviderWriteRejected";
  }
}

/** More than one open review owns the same bot source branch in its project. */
export class ReviewBranchConflict extends Error {
  readonly code = "REVIEW_BRANCH_CONFLICT";

  constructor() {
    super("Multiple open reviews match the source branch.");
    this.name = "ReviewBranchConflict";
  }
}

export interface ActorRef {
  sourceId: string;
  userId: number;
  username?: string;
}

export interface ProjectRef {
  sourceId: string;
  projectId: number;
}

export interface WorkItemRef extends ProjectRef {
  kind: "work_item";
  iid: number;
}

export interface ReviewRef extends ProjectRef {
  kind: "review";
  iid: number;
}

export interface CommentRef {
  subject: WorkItemRef | ReviewRef;
  noteId: number;
}

export interface WorkItem {
  ref: WorkItemRef;
  state: "open" | "closed";
  labels: string[];
  title: string;
  description: string;
  updatedAt?: string;
  url?: string;
}

interface EventBase {
  sourceId: string;
  projectId: number;
  actor: ActorRef;
  /** Available for explicit provider-specific filters while the delivery is pending. */
  raw: Payload;
  occurredAt?: string;
  system?: boolean;
}

export type NormalizedEvent =
  | (EventBase & {
      type: Extract<EventType, `work_item.${"created" | "updated" | "closed"}`>;
      workItem: WorkItem;
      changes: Payload;
      labelsAdded: string[];
      labelsRemoved: string[];
    })
  | (EventBase & {
      type: "work_item.comment.created";
      workItem: WorkItemRef;
      comment: { id: number; body: string };
    })
  | (EventBase & {
      type: "review.comment.created";
      review: ReviewRef;
      comment: { id: number; body: string; position?: Payload };
    });

export type Normalization =
  | { kind: "event"; event: NormalizedEvent }
  | {
      kind: "ignored";
      reason: "UNSUPPORTED_EVENT" | "UNSUPPORTED_ACTION" | "SYSTEM_NOTE" | "BOT_COMMENT" | "INTERNAL_NOTE";
    };

export interface Review {
  ref: ReviewRef;
  state: "opened" | "closed" | "merged" | "locked";
  author: ActorRef;
  sourceProjectId: number;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  draft: boolean;
  url?: string;
}

export interface DraftReview {
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
}

/** Invoke the already prepared request under the worker's final authorization fence. */
export type DispatchWrite = <T>(begin: () => Promise<T>) => Promise<T>;

export interface ThreadNote {
  id: number;
  author: ActorRef;
  body: string;
  system: boolean;
  internal: boolean;
  edited?: boolean;
  position?: Payload;
}

export interface ReviewThread {
  id: string;
  subject: WorkItemRef | ReviewRef;
  individualNote: boolean;
  notes: ThreadNote[];
}

export type ThreadOperation =
  | { kind: "load" }
  | { kind: "find_reply"; marker: string }
  | { kind: "reply"; marker: string; body: string; dispatch: DispatchWrite };

export type ThreadResult =
  | { kind: "thread"; thread: ReviewThread; note: ThreadNote }
  | { kind: "thread_not_found" }
  | { kind: "reply"; note: ThreadNote; existing: boolean }
  | { kind: "reply_not_found" };

export interface WorkItemProvider {
  verifyDelivery(source: SourceConfig, input: RawDelivery, secret: string): VerifiedDelivery;
  normalizeEvent(source: SourceConfig, payload: Payload): Normalization;
  loadWorkItem(source: SourceConfig, ref: WorkItemRef): Promise<WorkItem>;
}

export interface ReviewProvider {
  loadReview(source: SourceConfig, ref: ReviewRef): Promise<Review>;
  findOpenReviewByBranch(source: SourceConfig, sourceBranch: string): Promise<Review | null>;
  createDraftReview(source: SourceConfig, draft: DraftReview, dispatch: DispatchWrite): Promise<Review>;
  findOrReplyToThread(source: SourceConfig, ref: CommentRef, operation: ThreadOperation): Promise<ThreadResult>;
}

/** Pass only to the trusted Git process integration; this contains the PAT. */
export interface GitCredential {
  remoteUrl: string;
  username: string;
  password: string;
}

export interface RepositoryProvider {
  repositoryAccess(source: SourceConfig): Promise<{ defaultBranch: string; credential: GitCredential }>;
}
