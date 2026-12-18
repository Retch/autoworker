import { canonicalGitLabBaseUrl, ConfigValidationError, type ResolvedConfig } from "./resolve.js";
import type { ConfigDiagnostic, SourceConfig } from "./schema.js";

/** Provisioned outside the Git configuration repository, independently of any revision. */
export class GitLabTokenTrust {
  readonly #baseUrls = new Map<string, string>();

  constructor(entries: Readonly<Record<string, string>>) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new Error("The GitLab PAT trust policy must map secret references to HTTPS base URLs.");
    }
    for (const [reference, url] of Object.entries(entries)) {
      if (!/^[A-Z_][A-Z0-9_]*$/u.test(reference) || typeof url !== "string") {
        throw new Error("The GitLab PAT trust policy contains an invalid entry.");
      }
      this.#baseUrls.set(reference, canonicalGitLabBaseUrl(url));
    }
  }

  permits(reference: SourceConfig["botTokenRef"], baseUrl: SourceConfig["baseUrl"]): boolean {
    return this.#baseUrls.get(reference) === canonicalGitLabBaseUrl(baseUrl);
  }

  assertConfig(config: ResolvedConfig): void {
    const diagnostics: ConfigDiagnostic[] = [];
    for (const source of config.sources.values()) {
      if (!this.permits(source.botTokenRef, source.baseUrl)) {
        diagnostics.push({
          code: "BOT_TOKEN_ORIGIN_NOT_TRUSTED",
          file: `sources/${source.id}.yaml`,
          fieldPath: "/botTokenRef",
          message: "The deployment has not authorized this PAT reference for the configured GitLab base URL.",
        });
      }
    }
    if (diagnostics.length) throw new ConfigValidationError(diagnostics);
  }
}
