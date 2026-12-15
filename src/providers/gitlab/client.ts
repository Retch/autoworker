import type { GitLabTokenTrust } from "../../config/credential-trust.js";
import { canonicalGitLabBaseUrl } from "../../config/resolve.js";
import type { SourceConfig } from "../../config/schema.js";
import { ProviderWriteRejected, type GitCredential, type ReadSecret } from "../contracts.js";

export class GitLabHttpError extends Error {
  constructor(readonly status: number, readonly method: "GET" | "POST") {
    super(`GitLab ${method} returned HTTP ${status}.`);
    this.name = "GitLabHttpError";
  }
}

export class GitLabClient {
  constructor(private readonly access?: GitLabBotAccess) {}

  async connect(source: SourceConfig): Promise<GitLabConnection> {
    // Capture the exact values authorized before awaiting a lookup. The
    // configuration object may be shared with another caller.
    const { botTokenRef, projectId } = source;
    const baseUrl = canonicalGitLabBaseUrl(source.baseUrl);
    if (!this.access?.trust.permits(botTokenRef, baseUrl)) {
      throw new Error("The GitLab PAT reference is not authorized for this base URL.");
    }
    const token = await this.access.readSecret(botTokenRef);
    if (!token || !/^[\x21-\x7e]+$/u.test(token)) {
      throw new Error("The configured GitLab bot token is unavailable or invalid.");
    }
    return new GitLabConnection(baseUrl, projectId, token, this.access.readOnly ?? false);
  }
}

export interface GitLabBotAccess {
  trust: GitLabTokenTrust;
  readSecret: ReadSecret;
  readOnly?: boolean;
}

function isValidationEndpoint(path: string): boolean {
  return /^\/projects\/\d+\/merge_requests$/u.test(path) ||
    /^\/projects\/\d+\/(?:issues|merge_requests)\/\d+\/(?:notes|discussions\/[a-zA-Z0-9_-]+\/notes)$/u.test(path);
}

function isValidationErrorBody(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const message = (value as { message?: unknown }).message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const fields = Object.values(message);
  if (!fields.length || !fields.every(messages =>
    Array.isArray(messages) && messages.length > 0 &&
      messages.every(item => typeof item === "string" && item.trim().length > 0),
  )) return false;
  const details = fields.flat() as string[];
  return !details.some(detail => /\b(?:already|exist(?:s|ed|ing)?|duplicate|conflict|taken)\b/iu.test(detail));
}

/**
 * GitLab documents 401/403 as authentication/permission denials, 400 field
 * validation errors as a machine-readable message map, and 422 as
 * unprocessable (including validation failure in the MR API). We treat only
 * these specific rejection semantics as non-applying. For 400/422, the
 * endpoint and field-error JSON checks below are additional local guards; the
 * exact body contract is not documented uniformly for these endpoints, and
 * this is not a blanket GitLab transaction guarantee. Other POST failures
 * stay ambiguous.
 *
 * @see https://docs.gitlab.com/api/rest/authentication/
 * @see https://docs.gitlab.com/api/rest/troubleshooting/
 * @see https://docs.gitlab.com/api/merge_requests/
 * @see https://docs.gitlab.com/api/notes/
 * @see https://docs.gitlab.com/api/discussions/
 */
async function writeRejection(path: string, response: Response): Promise<ProviderWriteRejected["code"] | undefined> {
  if (response.status === 401) return "AUTHENTICATION_REJECTED";
  if (response.status === 403) return "AUTHORIZATION_REJECTED";
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if ((response.status !== 400 && response.status !== 422) || !isValidationEndpoint(path) ||
      contentType !== "application/json") return undefined;
  try {
    const body: unknown = await response.clone().json();
    return isValidationErrorBody(body) ? "VALIDATION_REJECTED" : undefined;
  } catch {
    return undefined;
  }
}

/** A trusted worker connection uses one resolved PAT for identity checks and requests. */
class GitLabConnection {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #readOnly: boolean;
  readonly projectPath: string;

  constructor(baseUrl: string, projectId: number, token: string, readOnly: boolean) {
    this.#baseUrl = baseUrl;
    this.projectPath = `/projects/${projectId}`;
    this.#token = token;
    this.#readOnly = readOnly;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  async get(path: string, query?: Record<string, string>): Promise<unknown> {
    return (await this.#request("GET", path, query)).json();
  }

  async post(path: string, data: Record<string, string>): Promise<unknown> {
    if (this.#readOnly) throw new Error("This GitLab client only permits API reads.");
    return (await this.#request("POST", path, undefined, data)).json();
  }

  async *pages(path: string, query?: Record<string, string>): AsyncGenerator<unknown[]> {
    const perPage = 100;
    for (let page = 1; page <= 1000; page++) {
      const response = await this.#request("GET", path, { ...query, per_page: String(perPage), page: String(page) });
      const items: unknown = await response.json();
      if (!Array.isArray(items)) throw new Error("GitLab returned an invalid list.");
      yield items;
      const next = response.headers.get("x-next-page");
      if (next === "" || (next === null && items.length < perPage)) return;
      if (next !== null && next !== String(page + 1)) throw new Error("GitLab returned invalid pagination.");
    }
    throw new Error("GitLab pagination exceeded the supported limit.");
  }

  /**
   * Hand this to the trusted Git runner only. It must use an isolated,
   * URL-scoped credential helper, disable redirects, and keep the PAT out of
   * persistent Git config, command arguments, and the agent environment.
   */
  gitCredential(remoteUrl: string): GitCredential {
    if (this.#readOnly) throw new Error("This GitLab client does not hand out Git credentials.");
    const remote = this.#trustedUrl(remoteUrl);
    if (remote.search || !remote.pathname.endsWith(".git")) throw new Error("Invalid GitLab repository URL.");
    return { remoteUrl: remote.href, username: "autoworker", password: this.#token };
  }

  async probeGitDownload(remoteUrl: string): Promise<void> {
    const credential = this.gitCredential(remoteUrl);
    const response = await fetch(`${credential.remoteUrl}/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString("base64")}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new GitLabHttpError(response.status, "GET");
    if (!response.headers.get("content-type")?.startsWith("application/x-git-upload-pack-advertisement")) {
      throw new Error("GitLab did not advertise Git download for the configured project.");
    }
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, string>,
    data?: Record<string, string>,
  ): Promise<Response> {
    const url = this.#trustedUrl(`${this.#baseUrl}/api/v4${path}`);
    if (!url.href.startsWith(`${this.#baseUrl}/api/v4/`)) throw new Error("Invalid GitLab API path.");
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    const headers: Record<string, string> = { accept: "application/json", "private-token": this.#token };
    if (data) headers["content-type"] = "application/json";
    const response = await fetch(url, {
      method,
      headers,
      body: data ? JSON.stringify(data) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const rejected = method === "POST" ? await writeRejection(path, response) : undefined;
      await response.body?.cancel();
      if (rejected) throw new ProviderWriteRejected(rejected);
      throw new GitLabHttpError(response.status, method);
    }
    return response;
  }

  #trustedUrl(input: string): URL {
    const url = new URL(input);
    if (!url.href.startsWith(`${this.#baseUrl}/`) || url.username || url.password || url.hash) {
      throw new Error("The request URL is outside the authorized GitLab base URL.");
    }
    return url;
  }
}

export type { GitLabConnection };
