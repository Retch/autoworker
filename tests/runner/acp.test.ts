import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRequest } from "../../src/runner/contracts.js";
import { runAgent } from "../../src/runner/acp-stdio.js";
import { spawnAgent } from "../../src/runner/process.js";

vi.mock("../../src/runner/process.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/runner/process.js")>();
  return { ...actual, spawnAgent: vi.fn() };
});

const fakeAcpPath = fileURLToPath(new URL("../support/fake-acp.mjs", import.meta.url));

function signalPromise<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

const baseRequest: AgentRequest = {
  worktree: {
    jobId: "job-id",
    path: "/fake/job/checkout",
    runtimePath: "/fake/job",
    baseSha: "a".repeat(40),
  },
  runner: { transport: "acp-stdio", command: "npx", args: ["--yes", "--package=@opencode/cli@2.5.1", "--", "opencode", "acp"] },
  model: "openai/test-model",
  mode: "code",
  instructions: "Preserve the existing behavior.",
  task: "Make the requested change.",
  skills: { required: [], optional: [] },
  deadlineSeconds: 30,
};

let environment: NodeJS.ProcessEnv = {};
let promptStarted: ReturnType<typeof signalPromise<string>>;
let cancellationSeen: ReturnType<typeof signalPromise<void>>;
let descendantStarted: ReturnType<typeof signalPromise<number>>;
let children: ChildProcessWithoutNullStreams[];

beforeEach(() => {
  environment = {};
  children = [];
  promptStarted = signalPromise<string>();
  cancellationSeen = signalPromise<void>();
  descendantStarted = signalPromise<number>();
  vi.mocked(spawnAgent).mockImplementation(async (_request, _signal) => {
    const child = spawn(process.execPath, [fakeAcpPath], {
      detached: true,
      stdio: "pipe",
      env: environment,
    }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stderrPartial = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrPartial += chunk.toString("utf8");
      let newline = stderrPartial.indexOf("\n");
      while (newline !== -1) {
        const line = stderrPartial.slice(0, newline);
        stderrPartial = stderrPartial.slice(newline + 1);
        if (line.startsWith("FAKE_PROMPT:")) {
          promptStarted.resolve(JSON.parse(line.slice("FAKE_PROMPT:".length)) as string);
        }
        if (line.startsWith("FAKE_DESCENDANT_PID:")) {
          descendantStarted.resolve(Number(line.slice("FAKE_DESCENDANT_PID:".length)));
        }
        if (line === "FAKE_CANCEL_RECEIVED") cancellationSeen.resolve();
        newline = stderrPartial.indexOf("\n");
      }
    });
    return { subprocess: child, managed: "/fake/managed", required: "/fake/required" };
  });
});

describe("ACP stdio runner with fake ACP child", () => {
  it("initializes, selects the requested model, forwards prompt updates, and ignores stderr", async () => {
    const result = await runAgent(baseRequest, new AbortController().signal);
    const prompt = await promptStarted.promise;

    expect(result).toEqual({ stopReason: "end_turn", output: "fake output" });
    expect(prompt).toContain("Preserve the existing behavior.");
    expect(prompt).toContain("Make the requested change.");
    expect(result.output).not.toContain("fake ACP diagnostic");
  });

  it("returns an explicit error for unsupported permission requests", async () => {
    environment = { FAKE_ACP_PERMISSION: "1" };

    await expect(runAgent(baseRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_PERMISSION_REQUIRED" });
  });

  it("reports missing model authentication without waiting for interactive input", async () => {
    environment = { FAKE_ACP_AUTH: "1" };

    await expect(runAgent(baseRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_AUTH_REQUIRED" });
  });

  it("places required skill instructions in order and omits optional skill bodies from the prompt", async () => {
    const request: AgentRequest = {
      ...baseRequest,
      skills: {
        required: [
          { name: "first-required", bundle: { instructions: "FIRST_REQUIRED_INSTRUCTIONS" } },
          { name: "second-required", bundle: { instructions: "SECOND_REQUIRED_INSTRUCTIONS" } },
        ],
        optional: [
          { name: "optional-skill", bundle: { instructions: "OPTIONAL_BODY_MUST_NOT_ENTER_PROMPT" } },
        ],
      } as AgentRequest["skills"],
    };

    await runAgent(request, new AbortController().signal);
    const prompt = await promptStarted.promise;

    expect(prompt.indexOf("FIRST_REQUIRED_INSTRUCTIONS")).toBeLessThan(prompt.indexOf("SECOND_REQUIRED_INSTRUCTIONS"));
    expect(prompt).not.toContain("OPTIONAL_BODY_MUST_NOT_ENTER_PROMPT");
  });

  it("cancels the fake ACP process group after an explicitly observed prompt start", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autoworker-acp-"));
    const markerPath = join(directory, "descendant-stopped");
    try {
      environment = {
        FAKE_ACP_HANG_PROMPT: "1",
        FAKE_ACP_SPAWN_DESCENDANT: "1",
        FAKE_DESCENDANT_MARKER: markerPath,
      };
      const controller = new AbortController();
      const running = runAgent(baseRequest, controller.signal);

      const prompt = await promptStarted.promise;
      expect(prompt).toContain("Make the requested change.");
      controller.abort(new Error("test cancellation"));

      await expect(running).resolves.toMatchObject({ stopReason: "cancelled" });
      await cancellationSeen.promise;
      expect(await descendantStarted.promise).toBeGreaterThan(0);
      await vi.waitFor(async () => {
        const marker = await readFile(markerPath, "utf8").catch(() => "");
        expect(marker).toBe("stopped");
      }, { timeout: 3_000 });
      environment = {};
      await expect(runAgent(baseRequest, new AbortController().signal))
        .resolves.toMatchObject({ stopReason: "end_turn", output: "fake output" });
    } finally {
      environment = {};
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("enforces the coding deadline, confirms process-group shutdown, and permits a later launch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "autoworker-acp-deadline-"));
    const markerPath = join(directory, "descendant-stopped");
    try {
      environment = {
        FAKE_ACP_HANG_PROMPT: "1",
        FAKE_ACP_SPAWN_DESCENDANT: "1",
        FAKE_DESCENDANT_MARKER: markerPath,
      };
      const request: AgentRequest = { ...baseRequest, deadlineSeconds: 1 };
      const running = runAgent(request, new AbortController().signal);
      expect(await promptStarted.promise).toContain("Make the requested change.");

      await expect(running).rejects.toMatchObject({ code: "ACP_DEADLINE_EXCEEDED" });
      await cancellationSeen.promise;
      expect(await descendantStarted.promise).toBeGreaterThan(0);
      await vi.waitFor(async () => {
        expect(await readFile(markerPath, "utf8").catch(() => "")).toBe("stopped");
      }, { timeout: 3_000 });

      environment = {};
      await expect(runAgent(baseRequest, new AbortController().signal))
        .resolves.toMatchObject({ stopReason: "end_turn", output: "fake output" });
    } finally {
      environment = {};
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("latches an unconfirmed shutdown and prevents every subsequent ACP launch", async () => {
    environment = {};
    const launchesBefore = vi.mocked(spawnAgent).mock.calls.length;
    const realKill = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (typeof pid === "number" && pid < 0) {
        throw Object.assign(new Error("process-group signal was not confirmed"), { code: "EPERM" });
      }
      return realKill(pid, signal);
    });

    try {
      await expect(runAgent(baseRequest, new AbortController().signal))
        .rejects.toMatchObject({ code: "ACP_CLEANUP_UNCONFIRMED" });
    } finally {
      kill.mockRestore();
      environment = {};
    }

    expect(children).toHaveLength(1);
    const child = children[0];
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => child.once("exit", () => resolve()));
    }
    const launchesAfterCleanupFailure = vi.mocked(spawnAgent).mock.calls.length;
    expect(launchesAfterCleanupFailure).toBe(launchesBefore + 1);
    await expect(runAgent(baseRequest, new AbortController().signal))
      .rejects.toMatchObject({ code: "ACP_CLEANUP_UNCONFIRMED" });
    expect(vi.mocked(spawnAgent)).toHaveBeenCalledTimes(launchesAfterCleanupFailure);
  });
});
