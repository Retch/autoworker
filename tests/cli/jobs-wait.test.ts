import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { job } from "../support/fixtures.js";

const running = job({ state: "running" });
const finished = job({ state: "succeeded", terminalAt: new Date("2026-12-01T10:01:00Z") });
const readJob = vi.fn(() => running);
const query = vi.fn(async (sql: string, values?: unknown[]) => {
  if (sql.includes("FROM autoworker.jobs") && values?.[0] === running.id) {
    return { rows: [readJob()] };
  }
  return { rows: [] };
});

vi.mock("../../src/runtime/settings.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/runtime/settings.js")>(),
  databasePool: async () => ({
    connect: async () => ({ query, release() {} }),
    async end() {},
  }),
}));

// Node's named timers/promises export otherwise sleeps in real time.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => vi.advanceTimersByTimeAsync(ms),
}));

beforeEach(() => {
  // The CLI runs once at module load, using the current process arguments.
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["performance"] });
});

afterEach(() => {
  vi.useRealTimers();
  readJob.mockReset();
  query.mockClear();
});

async function wait(timeout: string) {
  const { argv, exitCode } = process;
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    process.argv = [process.execPath, "autoworker", "jobs", "wait", running.id, "--timeout", timeout, "--output", "json"];
    process.exitCode = 0;
    await import("../../src/cli/main.js");
    expect(stdout).toHaveBeenCalledOnce();
    return { status: process.exitCode, result: JSON.parse(String(stdout.mock.calls[0][0])) };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    stdout.mockRestore();
  }
}

it.each([0, 3])("reports WAIT_TIMEOUT after %i seconds without cancelling the job", async seconds => {
  expect(await wait(String(seconds))).toMatchObject({
    status: 3,
    result: {
      ok: false, code: "WAIT_TIMEOUT", timedOut: true,
      job: { id: running.id, state: "running", cancelRequestedAt: null, terminalAt: null },
    },
  });
  expect(performance.now()).toBe(seconds * 1000);
  for (const [sql] of query.mock.calls) {
    expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
  }
});

it("returns immediately for a finished job even with a zero timeout", async () => {
  readJob.mockReturnValue(finished);
  expect(await wait("0")).toMatchObject({
    status: 0, result: { ok: true, timedOut: false, job: { id: finished.id, state: "succeeded" } },
  });
  expect(performance.now()).toBe(0);
});

it("returns the updated job when it completes during the wait", async () => {
  readJob.mockReturnValueOnce(running).mockReturnValue(finished);
  expect(await wait("30")).toMatchObject({
    status: 0, result: { ok: true, timedOut: false, job: { id: finished.id, state: "succeeded" } },
  });
  expect(performance.now()).toBeGreaterThan(0);
  expect(performance.now()).toBeLessThan(30_000);
});

it.each([
  { timeout: "1.5", status: 2, code: "INVALID_ARGUMENTS" },
  { timeout: "86401", status: 1, code: "INVALID_TIMEOUT" },
])("rejects --timeout $timeout before reading a job", async ({ timeout, status, code }) => {
  expect(await wait(timeout)).toMatchObject({ status, result: { ok: false, code } });
  expect(query).not.toHaveBeenCalled();
});
