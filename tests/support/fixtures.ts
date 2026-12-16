import type {
  ActorRef,
  NormalizedEvent,
  Review,
  ReviewThread,
  ThreadNote,
  WorkItem,
  WorkItemRef,
} from "../../src/providers/contracts.js";
import type { ResolvedBinding } from "../../src/config/resolve.js";
import type { ResolvedConfig } from "../../src/config/resolve.js";
import { DEFAULT_LIMITS, type SourceConfig, type WorkflowConfig } from "../../src/config/schema.js";
import type { JobRecord } from "../../src/db/store.js";
import type { PublicationRecord } from "../../src/db/publication.js";
import type { RunControl } from "../../src/worker/control.js";

/** Exercise publisher preflight and durable markers without the authorization store. */
export const dispatchAfterChecks: RunControl["guardedDispatch"] = (_input, preflight, arm) =>
  async begin => {
    await preflight?.();
    await arm?.();
    return begin();
  };

export const revision = "a".repeat(40);

export const source: SourceConfig = {
  id: "gitlab",
  provider: "gitlab",
  baseUrl: "https://gitlab.example.test",
  projectId: 5,
  webhookSecretRef: "TEST_WEBHOOK_SECRET",
  webhookVerification: "legacy-secret",
  botTokenRef: "TEST_BOT_TOKEN",
  policy: { botUserId: 900, authorizedActorIds: [17] },
};

export function actor(overrides: Partial<ActorRef> = {}): ActorRef {
  return { sourceId: source.id, userId: 17, username: "authorized-user", ...overrides };
}

export const authorizedActor = (overrides: Partial<ActorRef> = {}): ActorRef => actor(overrides);
export const unauthorizedActor = (overrides: Partial<ActorRef> = {}): ActorRef =>
  actor({ userId: 18, username: "unauthorized-user", ...overrides });
export const botActor = (overrides: Partial<ActorRef> = {}): ActorRef =>
  actor({ userId: source.policy.botUserId, username: "autoworker", ...overrides });

export function workItemRef(overrides: Partial<WorkItemRef> = {}): WorkItemRef {
  return {
    sourceId: source.id,
    projectId: source.projectId,
    kind: "work_item",
    iid: 11,
    ...overrides,
  };
}

export function issue(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    ref: workItemRef(),
    state: "open",
    labels: [],
    title: "Test work item",
    description: "Test work item description",
    ...overrides,
  };
}

export const openIssue = (overrides: Partial<WorkItem> = {}): WorkItem => issue(overrides);
export const approvedIssue = (overrides: Partial<WorkItem> = {}): WorkItem =>
  issue({ labels: ["agent:ready"], ...overrides });
export const closedIssue = (overrides: Partial<WorkItem> = {}): WorkItem =>
  issue({ state: "closed", ...overrides });

export function botReview(overrides: Partial<Review> = {}): Review {
  return {
    ref: { sourceId: source.id, projectId: source.projectId, kind: "review", iid: 13 },
    state: "opened",
    author: botActor(),
    sourceProjectId: source.projectId,
    sourceBranch: "autoworker/project/11",
    targetBranch: "main",
    headSha: "b".repeat(40),
    draft: true,
    ...overrides,
  };
}

export function comment(overrides: Partial<ThreadNote> = {}): ThreadNote {
  return {
    id: 81,
    author: authorizedActor(),
    body: "A public test comment.",
    system: false,
    internal: false,
    edited: false,
    ...overrides,
  };
}

export const publicComment = (overrides: Partial<ThreadNote> = {}): ThreadNote =>
  comment({ internal: false, ...overrides });
export const internalComment = (overrides: Partial<ThreadNote> = {}): ThreadNote =>
  comment({ internal: true, ...overrides });

export function discussion(
  notes: ThreadNote[] = [publicComment()],
  overrides: Partial<ReviewThread> = {},
): ReviewThread {
  return {
    id: "discussion-1",
    subject: botReview().ref,
    individualNote: false,
    notes,
    ...overrides,
  };
}

export function normalizedEvent(
  overrides: Omit<Partial<Extract<NormalizedEvent, { workItem: WorkItem }>>, "workItem"> & {
    workItem?: Partial<WorkItem>;
  } = {},
): Extract<NormalizedEvent, { workItem: WorkItem }> {
  const base: Extract<NormalizedEvent, { workItem: WorkItem }> = {
    sourceId: source.id,
    projectId: source.projectId,
    actor: authorizedActor(),
    raw: {},
    system: false,
    type: "work_item.created",
    workItem: approvedIssue(),
    changes: {},
    labelsAdded: ["agent:ready"],
    labelsRemoved: [],
  };
  return { ...base, ...overrides, workItem: { ...base.workItem, ...overrides.workItem } };
}

export function normalizedIssueCommentEvent(
  overrides: Partial<Extract<NormalizedEvent, { type: "work_item.comment.created" }>> = {},
): Extract<NormalizedEvent, { type: "work_item.comment.created" }> {
  const base: Extract<NormalizedEvent, { type: "work_item.comment.created" }> = {
    sourceId: source.id,
    projectId: source.projectId,
    actor: authorizedActor(),
    raw: {},
    system: false,
    type: "work_item.comment.created",
    workItem: workItemRef(),
    comment: { id: 81, body: "A public test comment." },
  };
  return { ...base, ...overrides, comment: { ...base.comment, ...overrides.comment } };
}

export function normalizedReviewCommentEvent(
  overrides: Partial<Extract<NormalizedEvent, { type: "review.comment.created" }>> = {},
): Extract<NormalizedEvent, { type: "review.comment.created" }> {
  const base: Extract<NormalizedEvent, { type: "review.comment.created" }> = {
    sourceId: source.id,
    projectId: source.projectId,
    actor: authorizedActor(),
    raw: {},
    system: false,
    type: "review.comment.created",
    review: botReview().ref,
    comment: { id: 82, body: "A public review comment." },
  };
  return { ...base, ...overrides, comment: { ...base.comment, ...overrides.comment } };
}

export function workflow(overrides: Partial<WorkflowConfig> = {}): WorkflowConfig {
  return {
    id: "implement",
    events: ["work_item.created", "work_item.updated"],
    filters: [{ path: "/workItem/labels", op: "contains", value: "agent:ready" }],
    priority: 100,
    profile: "pilot",
    slots: { workItems: source.id, repository: source.id },
    approval: { label: "agent:ready" },
    action: { type: "implement" },
    ...overrides,
  };
}

export function binding(overrides: Partial<ResolvedBinding> = {}): ResolvedBinding {
  const base: ResolvedBinding = {
    revision,
    binding: {
      id: "implement",
      workflow: "implement",
      slots: { workItems: source.id, repository: source.id },
    },
    enabled: true,
    workflow: workflow(),
    profile: {
      id: "pilot",
      model: "openai/test-model",
      instructions: "Use the supplied task context.",
      permittedActions: ["implement", "handle_feedback", "reply"],
    },
    workItems: source,
    repository: source,
    repositoryKey: "gitlab:https://gitlab.example.test:5",
    approvalWaitSeconds: 30,
  };
  return { ...base, ...overrides };
}

export function resolvedConfig(
  bindings: ResolvedBinding[] = [binding()],
  overrides: Partial<ResolvedConfig> = {},
): ResolvedConfig {
  const sources = new Map<string, SourceConfig>();
  const profiles = new Map<string, ResolvedBinding["profile"]>();
  const workflows = new Map<string, WorkflowConfig>();
  for (const resolved of bindings) {
    sources.set(resolved.workItems.id, resolved.workItems);
    sources.set(resolved.repository.id, resolved.repository);
    profiles.set(resolved.profile.id, resolved.profile);
    workflows.set(resolved.workflow.id, resolved.workflow);
  }
  return {
    revision,
    main: {
      schemaVersion: 1,
      runner: { transport: "acp-stdio", command: "npx", args: [] },
    },
    limits: { ...DEFAULT_LIMITS },
    sources,
    profiles,
    workflows,
    bindings: new Map(bindings.map(resolved => [resolved.binding.id, resolved])),
    catalog: { skills: {} },
    lock: { skills: {} },
    ...overrides,
  };
}

export function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    configRevision: revision,
    deliveryId: null,
    bindingId: "implement",
    approvalId: "00000000-0000-4000-8000-000000000011",
    workItemSourceId: source.id,
    workItemProjectKey: "gitlab:https://gitlab.example.test:5",
    workItemIid: 11,
    repositorySourceId: source.id,
    repositoryKey: "gitlab:https://gitlab.example.test:5",
    reviewIid: null,
    commentSubject: null,
    noteId: null,
    commentActorId: null,
    commentBodySha: null,
    action: "implement",
    notBefore: new Date("2026-12-01T10:00:30.000Z"),
    state: "waiting",
    reasonCode: null,
    attemptId: null,
    startedAt: null,
    runnerStartedAt: null,
    cancelRequestedAt: null,
    cancelReasonCode: null,
    runnerStoppedAt: null,
    completedSteps: [],
    checkResult: null,
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    terminalAt: null,
    ...overrides,
  };
}

export function publication(overrides: Partial<PublicationRecord> = {}): PublicationRecord {
  return {
    branch: "autoworker/project/11",
    target: "main",
    expectedSha: "b".repeat(40),
    candidateSha: null,
    pushedSha: null,
    reviewIid: null,
    reviewUrl: null,
    replyMarker: null,
    replyNoteId: null,
    reviewHeadSha: null,
    dispatching: null,
    outcome: "intent",
    ...overrides,
  };
}
