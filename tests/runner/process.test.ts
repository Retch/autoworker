import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MainConfig } from "../../src/config/schema.js";
import type { AgentRequest } from "../../src/runner/contracts.js";
import { spawnAgent } from "../../src/runner/process.js";
import { makeBundle } from "../../src/skills/bundle.js";
import type { PreparedSkill } from "../../src/skills/lock.js";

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
  instructions: "Follow the selected skills.",
  task: "Make the requested change.",
  skills: { required: [], optional: [] },
  deadlineSeconds: 60,
};

function preparedSkill(name: string): PreparedSkill {
  const instructions = `Instructions for ${name}.`;
  const bundle = makeBundle([{
    path: "SKILL.md",
    mode: "100644",
    content: Buffer.from(`---\nname: ${name}\ndescription: Test skill ${name}.\n---\n\n${instructions}\n`),
  }], name);
  return {
    id: name,
    name,
    commit: "a".repeat(40),
    sha256: bundle.sha256,
    directory: `/locked/${name}`,
    bundle,
  };
}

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

  it("stages only selected skills into their managed discovery locations and grants optional skill use explicitly", async () => {
    const required = preparedSkill("required-guidance");
    const selectedOptional = preparedSkill("optional-review");
    const ignoredOptional = preparedSkill("not-selected");
    const request: AgentRequest = {
      ...baseRequest,
      skills: { required: [required], optional: [selectedOptional] },
    };

    await spawnAgent(request, new AbortController().signal);

    const writes = fsMock.writeFile.mock.calls.map(([path, body]) => [String(path), String(body)]);
    expect(writes).toContainEqual([
      "/worker/jobs/hash-job/managed/required/required-guidance/SKILL.md",
      required.bundle.files[0].content.toString(),
    ]);
    expect(writes).toContainEqual([
      "/worker/jobs/hash-job/managed/skills/optional-review/SKILL.md",
      selectedOptional.bundle.files[0].content.toString(),
    ]);
    expect(writes.some(([path]) => path.includes(ignoredOptional.name))).toBe(false);
    const config = writes.find(([path]) => path.endsWith("/managed/config/opencode/opencode.json"))?.[1];
    expect(config).toContain('"skills":["/worker/jobs/hash-job/managed/skills"]');
    expect(config).toContain('"resource":"optional-review"');
    expect(config).not.toContain(ignoredOptional.name);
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

  it("rejects a selected skill whose staged bundle identity does not match its approved digest", async () => {
    const selected = preparedSkill("tampered-skill");
    const request: AgentRequest = {
      ...baseRequest,
      skills: { required: [], optional: [{ ...selected, sha256: "f".repeat(64) }] },
    };

    await expect(spawnAgent(request, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_SKILL_INTEGRITY_ERROR" });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
