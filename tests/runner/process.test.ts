import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MainConfig } from "../../src/config/schema.js";
import type { AgentRequest } from "../../src/runner/contracts.js";
import { spawnAgent } from "../../src/runner/process.js";

const fsMock = vi.hoisted(() => ({
  chmod: vi.fn(async (..._args: unknown[]) => undefined),
  cp: vi.fn(async (..._args: unknown[]) => undefined),
  lstat: vi.fn(async (_path: string) => ({})),
  mkdir: vi.fn(async (..._args: unknown[]) => undefined),
  symlink: vi.fn(async (..._args: unknown[]) => undefined),
  writeFile: vi.fn(async (..._args: unknown[]) => undefined),
}));
const spawnMock = vi.hoisted(() => vi.fn((..._args: unknown[]): unknown => undefined));

vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  ...fsMock,
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: spawnMock,
}));
vi.mock("../../src/runner/worktree.js", () => ({
  ACP_GID: 12001,
  ACP_UID: 12001,
  assertTrustedDirectory: vi.fn(async () => undefined),
  assignAgentOwnership: vi.fn(async () => undefined),
}));

const baseRequest: AgentRequest = {
  worktree: {
    jobId: "00000000-0000-4000-8000-000000000001",
    path: "/worker/jobs/hash-job/checkout",
    runtimePath: "/worker/jobs/hash-job",
    baseSha: "a".repeat(40),
  },
  runner: {
    transport: "acp-stdio",
    command: "npx",
    args: ["--yes", "--package=@opencode/cli@2.5.1", "--", "opencode", "acp"],
  } as MainConfig["runner"],
  model: "openai/test-model",
  modelApiKey: "test-model-key",
  mode: "code",
  instructions: "Follow project conventions.",
  task: "Make the requested change.",
  deadlineSeconds: 60,
};

describe("isolated ACP process preparation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMock.lstat.mockImplementation(async (path: string) => {
      if (path === "/etc/opencode") throw Object.assign(new Error("not found"), { code: "ENOENT" });
      if (path === baseRequest.worktree.path) {
        return { uid: 0, mode: 0o41777, isDirectory: () => true, isFile: () => false };
      }
      return {
        uid: 0,
        mode: 0o40755,
        isDirectory: () => [".opencode", ".agents", ".claude", ".git"].some(name => path.endsWith(`/${name}`)),
        isFile: () => ![".opencode", ".agents", ".claude", ".git"].some(name => path.endsWith(`/${name}`)),
      };
    });
    spawnMock.mockReturnValue({ pid: 12345 });
  });

  it.each(["answer", "code"] as const)("permits native skill use in %s mode without opening plugins or MCP", async mode => {
    await spawnAgent({ ...baseRequest, mode }, new AbortController().signal);
    const config = JSON.parse(String(fsMock.writeFile.mock.calls.find(([file]) => String(file).endsWith("opencode.json"))?.[1]));
    expect(config.skills).toBeUndefined();
    expect(config.permissions).toContainEqual({ action: "skill", resource: "*", effect: "allow" });
    expect(config.policies).not.toContainEqual({ action: "skill.use", resource: "*", effect: "deny" });
    for (const action of ["plugin.use", "mcp.use"]) {
      expect(config.policies).toContainEqual({ action, resource: "*", effect: "deny" });
    }
    if (mode === "answer") {
      for (const resource of ["edit:*", "shell:*"]) {
        expect(config.policies).toContainEqual({ action: "tool.use", resource, effect: "deny" });
      }
    }
    expect(fsMock.chmod).toHaveBeenCalledWith(
      "/worker/jobs/hash-job/managed",
      0o555,
    );
    expect(spawnMock).toHaveBeenCalledWith(
      "/usr/bin/setpriv",
      expect.arrayContaining(["--reuid=12001", "--regid=12001"]),
      expect.objectContaining({ cwd: baseRequest.worktree.path, shell: false, detached: true }),
    );
    const spawnOptions = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(spawnOptions.env.OPENAI_API_KEY).toBe("test-model-key");
    expect(spawnOptions.env.GITLAB_TOKEN).toBeUndefined();
    expect(spawnOptions.env.AUTOWORKER_DATABASE_URL).toBeUndefined();
  });
});
