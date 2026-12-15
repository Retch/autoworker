import { describe, expect, it, vi } from "vitest";
import type { RuntimeTransaction } from "../../src/db/store.js";
import { RunWorker } from "../../src/worker/run.js";
import { job } from "../support/fixtures.js";

describe("worker startup worktree reconciliation", () => {
  it("preserves active jobs and removes only terminal or orphaned worktrees under the job lease", async () => {
    const active = job({ id: "00000000-0000-4000-8000-000000000001", state: "running" });
    const terminal = job({
      id: "00000000-0000-4000-8000-000000000002",
      state: "succeeded",
      terminalAt: new Date("2026-12-01T10:01:00Z"),
    });
    const jobs = new Map([[active.id, active], [terminal.id, terminal]]);
    const executeSql = vi.fn(async () => ({ rows: [] }));
    const tx = { executeSql } as unknown as RuntimeTransaction;
    const leaseCalls: string[] = [];
    const store = {
      getJob: vi.fn(async (id: string) => jobs.get(id)),
      withRunLease: vi.fn(async <T>(
        id: string,
        run: (lease: { transaction<U>(action: (transaction: RuntimeTransaction) => Promise<U>): Promise<U> }) => Promise<T>,
      ) => {
        leaseCalls.push(id);
        const value = await run({ transaction: action => action(tx) });
        return { acquired: true as const, value };
      }),
    };
    const removeActive = vi.fn(async () => {});
    const removeTerminal = vi.fn(async () => {});
    const removeOrphan = vi.fn(async () => {});
    const worktrees = {
      reconcile: vi.fn(async (cleanup: (id: string, remove: () => Promise<void>) => Promise<void>) => {
        await cleanup(active.id, removeActive);
        await cleanup(terminal.id, removeTerminal);
        await cleanup("00000000-0000-4000-8000-000000000003", removeOrphan);
      }),
    };
    const worker = new RunWorker({
      store: store as never,
      config: { loadConfig: vi.fn() } as never,
      providers: { get: vi.fn() } as never,
      runtimeDirectory: "/worker/runtime",
      readModelKey: vi.fn(),
    });
    Object.defineProperty(worker, "volumeLock", { value: {}, writable: true });
    Object.defineProperty(worker, "worktrees", { value: worktrees, writable: true });

    await worker.cleanupWorktrees();

    expect(store.withRunLease).toHaveBeenCalledTimes(3);
    expect(leaseCalls).toEqual([active.id, terminal.id, "00000000-0000-4000-8000-000000000003"]);
    expect(removeActive).not.toHaveBeenCalled();
    expect(removeTerminal).toHaveBeenCalledOnce();
    expect(removeOrphan).toHaveBeenCalledOnce();
  });
});
