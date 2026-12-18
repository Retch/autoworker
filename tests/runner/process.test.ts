import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MainConfig } from "../../src/config/schema.js";
import type { AgentRequest } from "../../src/runner/contracts.js";
import { spawnAgent } from "../../src/runner/process.js";
import { assignOwnership } from "../../src/runner/worktree.js";
import { runCheck } from "../../src/worker/check.js";

const fsMock = vi.hoisted(() => ({
  cp: vi.fn(async (..._args: unknown[]) => undefined),
  lstat: vi.fn(async (_path: string) => ({})),
  mkdir: vi.fn(async (..._args: unknown[]) => undefined),
  readdir: vi.fn(async (): Promise<string[]> => []),
  rm: vi.fn(async (..._args: unknown[]) => undefined),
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
  ACP_UID: 12001,
  CHECK_UID: 12002,
  assertTrustedDirectory: vi.fn(async () => undefined),
  assignOwnership: vi.fn(async () => undefined),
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
  model: "custom-provider/org/test-model",
  mode: "code",
  instructions: "Follow project conventions.",
  task: "Make the requested change.",
  deadlineSeconds: 60,
};

describe("isolated ACP process preparation", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.clearAllMocks();
    fsMock.lstat.mockImplementation(async (path: string) => {
      if (path === "/var/lib/opencode/home") return { uid: 12001, gid: 12001, mode: 0o40700, isDirectory: () => true };
      if (path.endsWith("/checkout")) {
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
    vi.stubEnv("GITLAB_TOKEN", "worker-only");
    vi.stubEnv("AUTOWORKER_PG_PASSWORD_FILE", "/worker-only");
    vi.stubEnv("OPENAI_API_KEY", "do-not-inherit");
    vi.stubEnv("XDG_DATA_HOME", "/unrelated");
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
    expect(fsMock.writeFile).toHaveBeenCalledWith("/etc/opencode/opencode.json", expect.any(String),
      expect.objectContaining({ flag: "wx", mode: 0o444 }));
    expect(config.policies.map((rule: { action: string }) => rule.action)).not.toContain("provider.use");
    expect(spawnMock).toHaveBeenCalledWith(
      "/usr/bin/setpriv",
      expect.arrayContaining(["--reuid=12001", "--regid=12001"]),
      expect.objectContaining({ cwd: baseRequest.worktree.path, shell: false, detached: true }),
    );
    const spawnOptions = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(spawnOptions.env).toMatchObject({
      HOME: "/var/lib/opencode/home",
      TMPDIR: "/worker/jobs/hash-job/tmp",
      npm_config_cache: "/worker/jobs/hash-job/npm-cache",
    });
    expect(spawnOptions.env.OPENAI_API_KEY).toBeUndefined();
    expect(spawnOptions.env.GITLAB_TOKEN).toBeUndefined();
    expect(spawnOptions.env.AUTOWORKER_PG_PASSWORD_FILE).toBeUndefined();
    expect(spawnOptions.env.XDG_DATA_HOME).toBeUndefined();
    expect(spawnOptions.env.DATABASE_URL).toBeUndefined();
  });

  it("rejects unexpected system configuration before changing files or starting ACP", async () => {
    fsMock.readdir.mockResolvedValueOnce(["opencode.jsonc"]);
    await expect(spawnAgent(baseRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_UNEXPECTED_SYSTEM_CONFIG" });
    expect(fsMock.rm).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("uses the same native home but different scratch space across jobs", async () => {
    const runtimePath = "/worker/jobs/next";
    await spawnAgent(baseRequest, new AbortController().signal);
    await spawnAgent({ ...baseRequest, worktree: {
      ...baseRequest.worktree, runtimePath, path: `${runtimePath}/checkout`,
    } }, new AbortController().signal);
    const [first, second] = spawnMock.mock.calls.map(call => (call[2] as { env: NodeJS.ProcessEnv }).env);
    expect(second.HOME).toBe(first.HOME);
    expect(second.TMPDIR).not.toBe(first.TMPDIR);
    expect(second.npm_config_cache).not.toBe(first.npm_config_cache);
  });

  it("refuses a shared home owned by the check user", async () => {
    const lstat = fsMock.lstat.getMockImplementation()!;
    fsMock.lstat.mockImplementation(async path => path === "/var/lib/opencode/home"
      ? { uid: 12002, gid: 12002, mode: 0o40700, isDirectory: () => true } : lstat(path));
    await expect(spawnAgent(baseRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_HOME_NOT_PRIVATE" });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("uses a separate unprivileged user and disposable home for checks", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    });
    await expect(runCheck(baseRequest.worktree, ["true"], new AbortController().signal)).resolves.toBe(true);
    const home = "/worker/jobs/hash-job/check-home";
    expect(assignOwnership).toHaveBeenCalledWith(home, 12002);
    expect(spawnMock).toHaveBeenCalledWith("/usr/bin/setpriv",
      expect.arrayContaining(["--reuid=12002", "--regid=12002", "--clear-groups", "--bounding-set=-all"]),
      expect.objectContaining({ env: expect.objectContaining({ HOME: home, XDG_DATA_HOME: `${home}/.local/share` }) }));
  });
});
