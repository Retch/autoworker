import { describe, expect, it, vi } from "vitest";
import type { RuntimeTransaction } from "../../src/db/store.js";
import { RUN_QUEUE, RuntimeQueue } from "../../src/queue/pg-boss.js";
import { job } from "../support/fixtures.js";

type CapturedHandler = (jobs: unknown[]) => Promise<unknown>;

function runtimeQueueWithCapturedHandler() {
  let handler: CapturedHandler | undefined;
  const boss = {
    work: vi.fn(async (_name: string, _options: unknown, callback: CapturedHandler) => {
      handler = callback;
      return "test-worker";
    }),
  };
  return {
    queue: new RuntimeQueue(boss as never),
    boss,
    invoke: async (value: unknown) => {
      if (!handler) throw new Error("The runtime queue consumer was not registered.");
      return handler([value]);
    },
  };
}

function queueJob(id: string) {
  return {
    id,
    data: { jobId: id },
    retryCount: 0,
    retryLimit: 3,
    signal: new AbortController().signal,
    startedOn: new Date("2026-12-01T10:00:00.000Z"),
  };
}

describe("runtime queue consumer fences", () => {
  it.each([
    ["succeeded", "completed"],
    ["cancelled", "completed"],
    ["failed", "deadletter"],
    ["needs_attention", "deadletter"],
    ["retry", "failed"],
  ] as const)("maps a claimed run's %s outcome to pg-boss status %s", async (outcome, status) => {
    const queued = runtimeQueueWithCapturedHandler();
    const waiting = job();
    const delivery = queueJob(waiting.id);
    const attemptId = "00000000-0000-4000-8000-000000000022";
    const tx = {
      executeSql: vi.fn(async () => ({ rows: [{ started: delivery.startedOn.toISOString() }] })),
    } as unknown as RuntimeTransaction;
    const session = {
      signal: new AbortController().signal,
      transaction: async <T>(action: (transaction: RuntimeTransaction) => Promise<T>) => action(tx),
    };
    const store = {
      getJob: vi.fn(async () => waiting),
      claimRun: vi.fn(async () => attemptId),
      withRunLease: vi.fn(async (_id: string, run: (lease: typeof session) => Promise<unknown>) =>
        ({ acquired: true, value: await run(session) })),
    };
    const handler = vi.fn(async () => outcome);
    await queued.queue.registerRunConsumer(store as never, handler);
    await expect(queued.invoke(delivery)).resolves.toEqual([{ id: waiting.id, status }]);
    expect(store.claimRun).toHaveBeenCalledWith(tx, waiting.id);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(waiting.id, expect.objectContaining({
      ownership: expect.objectContaining({ jobId: waiting.id, attemptId }),
    }));
  });

  it("does not revive a terminal application job when its queue job is delivered again", async () => {
    const queued = runtimeQueueWithCapturedHandler();
    const terminalJob = job({ state: "succeeded", terminalAt: new Date("2026-12-01T10:01:00Z") });
    const store = {
      getJob: vi.fn(async () => terminalJob),
      withRunLease: vi.fn(),
      claimRun: vi.fn(),
    };
    const handler = vi.fn(async () => "succeeded" as const);

    await queued.queue.registerRunConsumer(store as never, handler);
    await expect(queued.invoke(queueJob(terminalJob.id))).resolves.toEqual([
      { id: terminalJob.id, status: "completed" },
    ]);

    expect(queued.boss.work).toHaveBeenCalledWith(
      RUN_QUEUE,
      expect.objectContaining({ batchSize: 1, localConcurrency: 1 }),
      expect.any(Function),
    );
    expect(store.getJob).toHaveBeenCalledOnce();
    expect(store.withRunLease).not.toHaveBeenCalled();
    expect(store.claimRun).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses an expired pg-boss claim before claiming the app job or launching its handler", async () => {
    const queued = runtimeQueueWithCapturedHandler();
    const activeJob = job({ state: "waiting", terminalAt: null });
    const executeSql = vi.fn(async (_sql: string) => ({ rows: [] }));
    const tx = { executeSql } as unknown as RuntimeTransaction;
    const store = {
      getJob: vi.fn(async () => activeJob),
      claimRun: vi.fn(async () => activeJob.attemptId),
      withRunLease: vi.fn(async (
        _id: string,
        run: (lease: {
          signal: AbortSignal;
          transaction<T>(action: (transaction: RuntimeTransaction) => Promise<T>): Promise<T>;
        }) => Promise<unknown>,
      ) => ({
        acquired: true,
        value: await run({
          signal: new AbortController().signal,
          transaction: async action => action(tx),
        }),
      })),
    };
    const handle = vi.fn(async () => "succeeded" as const);

    await queued.queue.registerRunConsumer(store as never, handle);
    await expect(queued.invoke(queueJob(activeJob.id))).resolves.toEqual([
      { id: activeJob.id, status: "failed" },
    ]);

    expect(executeSql).toHaveBeenCalledOnce();
    expect(executeSql.mock.calls[0][0]).toContain("started_on + expire_seconds * interval '1 second'");
    expect(executeSql.mock.calls[0][0]).toContain("heartbeat_on + heartbeat_seconds * interval '1 second'");
    expect(store.claimRun).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });
});
