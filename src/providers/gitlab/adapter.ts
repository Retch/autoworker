import type { SourceConfig } from "../../config/schema.js";
import type {
  DispatchWrite,
  CommentRef,
  DraftReview,
  GitCredential,
  Payload,
  RepositoryProvider,
  Review,
  ReviewProvider,
  ReviewRef,
  ReviewThread,
  ThreadNote,
  ThreadOperation,
  ThreadResult,
  WorkItem,
  WorkItemProvider,
  WorkItemRef,
} from "../contracts.js";
import { ReviewBranchConflict } from "../contracts.js";
import { GitLabClient, type GitLabBotAccess, type GitLabConnection } from "./client.js";
import { isInternalNote } from "./note-visibility.js";
import { normalizeEvent, positiveId, record, verifyDelivery } from "./webhook.js";

function object(value: unknown): Payload {
  const result = record(value);
  if (!result) throw new Error("GitLab returned an invalid object.");
  return result;
}

function projectRef(source: SourceConfig) {
  return { sourceId: source.id, projectId: source.projectId };
}

function assertSubject(source: SourceConfig, ref: WorkItemRef | ReviewRef): void {
  if (ref.sourceId !== source.id || ref.projectId !== source.projectId || !positiveId(ref.iid)) {
    throw new Error("The subject does not belong to the configured GitLab source.");
  }
}

function reviewFrom(source: SourceConfig, value: unknown): Review {
  const item = object(value);
  const author = object(item.author);
  const state = item.state;
  const headSha = item.sha ?? record(item.diff_refs)?.head_sha;
  if (
    item.target_project_id !== source.projectId || !positiveId(item.source_project_id) ||
    !positiveId(item.iid) || !positiveId(author.id) ||
    (state !== "opened" && state !== "closed" && state !== "merged" && state !== "locked") ||
    typeof item.source_branch !== "string" || typeof item.target_branch !== "string" ||
    typeof headSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(headSha)
  ) throw new Error("GitLab returned an invalid or mismatched merge request.");
  return {
    ref: { ...projectRef(source), kind: "review", iid: item.iid },
    state,
    author: { sourceId: source.id, userId: author.id, username: typeof author.username === "string" ? author.username : undefined },
    sourceProjectId: item.source_project_id,
    sourceBranch: item.source_branch,
    targetBranch: item.target_branch,
    headSha,
    draft: item.draft === true || item.work_in_progress === true,
    url: typeof item.web_url === "string" ? item.web_url : undefined,
  };
}

function noteFrom(source: SourceConfig, value: unknown): ThreadNote {
  const note = object(value);
  const author = object(note.author);
  if (!positiveId(note.id) || !positiveId(author.id) || typeof note.body !== "string") {
    throw new Error("GitLab returned an invalid discussion note.");
  }
  const created = typeof note.created_at === "string" ? Date.parse(note.created_at) : NaN;
  const updated = typeof note.updated_at === "string" ? Date.parse(note.updated_at) : NaN;
  return {
    id: note.id,
    author: { sourceId: source.id, userId: author.id, username: typeof author.username === "string" ? author.username : undefined },
    body: note.body,
    system: note.system === true,
    internal: isInternalNote(note),
    edited: updated > created,
    position: record(note.position),
  };
}

function threadFrom(source: SourceConfig, subject: WorkItemRef | ReviewRef, value: unknown): ReviewThread {
  const thread = object(value);
  if (typeof thread.id !== "string" || !/^[a-zA-Z0-9_-]+$/u.test(thread.id) || !Array.isArray(thread.notes)) {
    throw new Error("GitLab returned an invalid discussion.");
  }
  return {
    id: thread.id,
    subject,
    individualNote: thread.individual_note === true,
    notes: thread.notes.map(note => noteFrom(source, note)).filter(note => !note.internal),
  };
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(label => typeof label === "string");

export class GitLabAdapter implements WorkItemProvider, ReviewProvider, RepositoryProvider {
  readonly verifyDelivery = verifyDelivery;
  readonly normalizeEvent = normalizeEvent;
  private readonly client: GitLabClient;

  constructor(access?: GitLabBotAccess) {
    this.client = new GitLabClient(access);
  }

  async loadWorkItem(source: SourceConfig, ref: WorkItemRef): Promise<WorkItem> {
    assertSubject(source, ref);
    const api = await this.client.connect(source);
    const issue = object(await api.get(`${api.projectPath}/issues/${ref.iid}`));
    if (
      issue.project_id !== source.projectId || issue.iid !== ref.iid ||
      (issue.state !== "opened" && issue.state !== "closed") ||
      !isStringList(issue.labels) || typeof issue.title !== "string"
    ) throw new Error("GitLab returned an invalid or mismatched issue.");
    return {
      ref,
      state: issue.state === "opened" ? "open" : "closed",
      labels: issue.labels,
      title: issue.title,
      description: typeof issue.description === "string" ? issue.description : "",
      updatedAt: typeof issue.updated_at === "string" ? issue.updated_at : undefined,
      url: typeof issue.web_url === "string" ? issue.web_url : undefined,
    };
  }

  async loadReview(source: SourceConfig, ref: ReviewRef): Promise<Review> {
    assertSubject(source, ref);
    const api = await this.client.connect(source);
    const review = reviewFrom(source, await api.get(`${api.projectPath}/merge_requests/${ref.iid}`));
    if (review.ref.iid !== ref.iid) throw new Error("GitLab returned a mismatched merge request.");
    return review;
  }

  async findOpenReviewByBranch(source: SourceConfig, sourceBranch: string): Promise<Review | null> {
    const api = await this.client.connect(source);
    const matches = new Map<number, Review>();
    for await (const page of api.pages(`${api.projectPath}/merge_requests`, {
      scope: "all",
      state: "opened",
      source_branch: sourceBranch,
      source_project_id: String(source.projectId),
    })) {
      for (const value of page) {
        const row = object(value);
        // The project endpoint can include fork-originating or otherwise
        // unrelated merge requests. Discovery is intentionally source-branch
        // scoped, not target-branch or author scoped.
        if (row.target_project_id !== source.projectId) continue;
        const review = reviewFrom(source, row);
        if (
          review.state !== "opened" || review.sourceProjectId !== source.projectId ||
          review.sourceBranch !== sourceBranch
        ) continue;
        matches.set(review.ref.iid, review);
      }
    }
    if (matches.size > 1) throw new ReviewBranchConflict();
    return matches.values().next().value ?? null;
  }

  async createDraftReview(source: SourceConfig, draft: DraftReview, dispatch: DispatchWrite): Promise<Review> {
    const api = await this.client.connect(source);
    await this.requireBotIdentity(api, source);
    const data = {
      source_branch: draft.sourceBranch,
      target_branch: draft.targetBranch,
      title: `Draft: ${draft.title}`,
      description: draft.description,
    };
    const review = reviewFrom(source, await dispatch(() => api.post(`${api.projectPath}/merge_requests`, data)));
    if (
      !review.draft || review.state !== "opened" || review.author.userId !== source.policy.botUserId ||
      review.sourceProjectId !== source.projectId || review.sourceBranch !== draft.sourceBranch ||
      review.targetBranch !== draft.targetBranch
    ) throw new Error("GitLab returned a merge request that does not match the draft request.");
    return review;
  }

  async findOrReplyToThread(source: SourceConfig, ref: CommentRef, operation: ThreadOperation): Promise<ThreadResult> {
    const { subject, noteId } = ref;
    assertSubject(source, subject);
    if (!positiveId(noteId)) throw new Error("A valid GitLab note ID is required.");
    const api = await this.client.connect(source);
    const collection = subject.kind === "review" ? "merge_requests" : "issues";
    const path = `${api.projectPath}/${collection}/${subject.iid}`;
    let original: { thread: ReviewThread; note: ThreadNote } | undefined;
    let existing: ThreadNote | undefined;
    let internalOriginal = false;
    const marker = operation.kind === "load" ? undefined : `<!-- autoworker:${operation.marker} -->`;
    if (operation.kind !== "load" && !/^[a-zA-Z0-9_:-]{1,128}$/u.test(operation.marker)) {
      throw new Error("Invalid Autoworker reply marker.");
    }
    for await (const page of api.pages(`${path}/discussions`)) {
      for (const value of page) {
        const thread = threadFrom(source, subject, value);
        const apiThread = object(value);
        for (const rawNote of apiThread.notes as unknown[]) {
          const note = noteFrom(source, rawNote);
          if (note.id === noteId) {
            if (note.internal) {
              internalOriginal = true;
            } else {
              if (operation.kind === "load") return { kind: "thread", thread, note };
              original = { thread, note };
            }
          }
          if (marker && !note.internal && !note.system && note.author.userId === source.policy.botUserId &&
              note.body.split(/\r?\n/u).includes(marker)) {
            if (existing && existing.id !== note.id) throw new Error("Multiple GitLab notes match the reply marker.");
            existing = note;
          }
        }
      }
    }
    if (internalOriginal && operation.kind !== "find_reply") return { kind: "thread_not_found" };
    if (existing) return { kind: "reply", note: existing, existing: true };
    if (operation.kind === "find_reply") return { kind: "reply_not_found" };
    if (operation.kind === "load" || !original) return { kind: "thread_not_found" };

    await this.requireBotIdentity(api, source);
    const notesPath = original.thread.individualNote ? `${path}/notes` : `${path}/discussions/${original.thread.id}/notes`;
    const body = `${operation.body}\n\n${marker}`;
    const note = noteFrom(source, await operation.dispatch(() => api.post(notesPath, { body })));
    if (note.author.userId !== source.policy.botUserId) throw new Error("GitLab returned a reply by an unexpected user.");
    return { kind: "reply", note, existing: false };
  }

  /** Read-only checks; creation and push permissions must be checked at the actual write. */
  async inspectAccess(source: SourceConfig, role: "workItems" | "repository", publish = role === "repository") {
    const api = await this.client.connect(source);
    await this.requireBotIdentity(api, source);
    const project = await this.loadProject(api, source);
    const collection = role === "workItems" ? "issues" : "merge_requests";
    if (!Array.isArray(await api.get(`${api.projectPath}/${collection}`, { scope: "all", per_page: "1" }))) {
      throw new Error("GitLab returned an invalid access probe response.");
    }
    if (role === "repository") {
      await api.probeGitDownload(this.gitRemote(api, project));
      if (publish && (project.archived === true || project.can_create_merge_request_in === false)) {
        throw new Error("The GitLab target does not allow creating merge requests.");
      }
    }
    return {
      ...projectRef(source),
      botUserId: source.policy.botUserId,
      unverifiedWrites: role === "workItems" ? ["issue_reply"]
        : publish ? ["review_reply", "create_draft_review", "git_push"] : ["review_reply"],
    };
  }

  /** Only the trusted worker should obtain or pass the returned Git credential. */
  async repositoryAccess(source: SourceConfig): Promise<{ defaultBranch: string; credential: GitCredential }> {
    const api = await this.client.connect(source);
    await this.requireBotIdentity(api, source);
    const project = await this.loadProject(api, source);
    if (typeof project.default_branch !== "string" || !project.default_branch) {
      throw new Error("The configured GitLab repository has no default branch.");
    }
    return { defaultBranch: project.default_branch, credential: api.gitCredential(this.gitRemote(api, project)) };
  }

  private async requireBotIdentity(api: GitLabConnection, source: SourceConfig): Promise<void> {
    // Fine-grained PATs need User: Read on the token owner for this endpoint.
    const user = object(await api.get("/user"));
    if (user.id !== source.policy.botUserId) throw new Error("The GitLab PAT does not belong to the configured bot.");
  }

  private async loadProject(api: GitLabConnection, source: SourceConfig): Promise<Payload> {
    const project = object(await api.get(api.projectPath));
    if (project.id !== source.projectId) throw new Error("GitLab returned a different project than configured.");
    return project;
  }

  private gitRemote(api: GitLabConnection, project: Payload): string {
    const path = project.path_with_namespace;
    if (typeof path !== "string" || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/u.test(path) ||
      path.split("/").some(part => part === "." || part === "..")) {
      throw new Error("GitLab returned an invalid repository path.");
    }
    return `${api.baseUrl}/${path}.git`;
  }
}
