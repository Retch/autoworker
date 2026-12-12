import type { SourceConfig } from "../config/schema.js";
import type { RepositoryProvider, ReviewProvider, WorkItemProvider } from "./contracts.js";
import { GitLabAdapter } from "./gitlab/adapter.js";
import type { GitLabBotAccess } from "./gitlab/client.js";

export type Provider = WorkItemProvider & ReviewProvider & RepositoryProvider;

export interface ProviderRegistry {
  get(provider: SourceConfig["provider"]): Provider;
}

export function createProviderRegistry(access?: GitLabBotAccess): ProviderRegistry {
  const gitlab = new GitLabAdapter(access);
  return {
    get(provider) {
      if (provider === "gitlab") return gitlab;
      throw new Error("Unsupported Autoworker provider.");
    },
  };
}
