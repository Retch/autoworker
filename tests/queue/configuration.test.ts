import { describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS } from "../../src/config/schema.js";
import { EVENT_QUEUE, FAILED_EVENT_QUEUE, RUN_QUEUE, RuntimeQueue } from "../../src/queue/pg-boss.js";

describe("runtime queue retry and retention policy", () => {
  it("configures bounded retries, expiry, heartbeat, dead-lettering, and per-queue retention", async () => {
    const createQueue = vi.fn(async (_name: string, _options: Record<string, unknown>) => undefined);
    const updateQueue = vi.fn(async (_name: string, _options: Record<string, unknown>) => undefined);
    const getQueue = vi.fn(async (name: string) => ({
      name,
      policy: name === RUN_QUEUE ? "singleton" : "standard",
    }));
    const queue = new RuntimeQueue({ createQueue, updateQueue, getQueue } as never);

    await queue.configureQueues({ pendingSeconds: 3_600, terminalSeconds: 86_400 });

    expect(createQueue).toHaveBeenCalledTimes(3);
    expect(updateQueue).toHaveBeenCalledTimes(3);
    expect(createQueue).toHaveBeenCalledWith(
      EVENT_QUEUE,
      expect.objectContaining({
        policy: "standard",
        retryLimit: 3,
        retryDelay: 5,
        retryDelayMax: 60,
        retryBackoff: true,
        expireInSeconds: DEFAULT_LIMITS.queueExpirySeconds,
        heartbeatSeconds: DEFAULT_LIMITS.queueHeartbeatSeconds,
        retentionSeconds: 3_600,
        deleteAfterSeconds: 86_400,
        deadLetter: FAILED_EVENT_QUEUE,
      }),
    );
    expect(createQueue).toHaveBeenCalledWith(
      FAILED_EVENT_QUEUE,
      expect.objectContaining({ policy: "standard", retryLimit: 3 }),
    );
    expect(createQueue.mock.calls.find(([name]) => name === FAILED_EVENT_QUEUE)?.[1])
      .not.toHaveProperty("deadLetter");
    expect(createQueue).toHaveBeenCalledWith(
      RUN_QUEUE,
      expect.objectContaining({ policy: "singleton", retryLimit: 3, retryBackoff: true }),
    );
  });

  it("scrubs the event payload after delivery retries reach the dead-letter queue", async () => {
    type FailedJob = { data: { deliveryId: string } };
    type FailedHandler = (
      jobs: [FailedJob],
      db: { executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> },
    ) => Promise<void>;
    let handleFailed: FailedHandler | undefined;
    const work = vi.fn(async (_name: string, _options: unknown, handler: FailedHandler) => {
      handleFailed = handler;
      return "failed-consumer";
    });
    const queue = new RuntimeQueue({ work } as never);
    const finishDelivery = vi.fn(async () => undefined);
    const executeSql = vi.fn(async () => ({ rows: [] }));

    await queue.registerFailedEventConsumer({ finishDelivery } as never);
    if (!handleFailed) throw new Error("The failed-event consumer was not registered.");
    await handleFailed([{ data: { deliveryId: "delivery-id" } }], { executeSql });

    expect(work).toHaveBeenCalledWith(FAILED_EVENT_QUEUE, expect.objectContaining({
      batchSize: 1,
      localConcurrency: 1,
      transactional: true,
    }), expect.any(Function));
    expect(finishDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ executeSql: expect.any(Function) }),
      "delivery-id",
      "failed",
      "EVENT_RETRIES_EXHAUSTED",
    );
    expect(executeSql).not.toHaveBeenCalled();
  });
});
