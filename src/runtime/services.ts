import { stat, writeFile, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { resolveConfig } from "../config/resolve.js";
import { assertRuntimeMigrations, migrateRuntime } from "../db/migrate.js";
import { inTransaction, RuntimeStore } from "../db/store.js";
import { createProviderRegistry } from "../providers/registry.js";
import { EVENT_QUEUE, FAILED_EVENT_QUEUE, RUN_QUEUE, RuntimeQueue } from "../queue/pg-boss.js";
import { RunnerError } from "../runner/process.js";
import { DeliveryAcceptor } from "../webhooks/accept.js";
import { createWebhookServer } from "../webhooks/server.js";
import { RunWorker } from "../worker/run.js";
import { createEventHandler } from "../workflows/events.js";
import {
  configRepository, databasePool, loadTrust, postgresSettings, readGitLabSecret, readModelKey, readWebhookSecret,
} from "./settings.js";

const queueSchema = "pgboss";
const workerReady = "/run/autoworker-worker-ready";

function log(code: string): void {
  process.stderr.write(`${JSON.stringify({ code })}\n`);
}

function seconds(name: string, fallback: number, maximum = 2147483647): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Invalid ${name}.`);
  return value;
}

async function retry(code: string, signal: AbortSignal, action: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      if (attempt === 30) throw error;
      if (attempt === 1) log(code);
      await delay(2_000, undefined, { signal });
    }
  }
}

async function grantWorkerAccess(pool: Pool): Promise<void> {
  await inTransaction(pool, async tx => {
    await tx.executeSql(`
      GRANT USAGE ON SCHEMA autoworker, pgboss TO autoworker_worker;
      GRANT SELECT ON autoworker.schema_migrations, autoworker.active_revision, autoworker.worker_volume,
        autoworker.approval_generations, autoworker.approval_withdrawals, autoworker.jobs,
        autoworker.publications, autoworker.work_links TO autoworker_worker;
      -- PostgreSQL row locking requires UPDATE privilege on at least one column.
      GRANT UPDATE (singleton) ON autoworker.active_revision TO autoworker_worker;
      GRANT UPDATE (revoked_at, revocation_reason) ON autoworker.approval_generations TO autoworker_worker;
      GRANT UPDATE ON autoworker.jobs TO autoworker_worker;
      GRANT INSERT ON autoworker.worker_volume TO autoworker_worker;
      GRANT INSERT, UPDATE ON autoworker.approval_withdrawals, autoworker.publications,
        autoworker.work_links TO autoworker_worker;
      GRANT SELECT, INSERT, UPDATE, DELETE ON autoworker.pending_bot_branches TO autoworker_worker;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO autoworker_worker;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO autoworker_worker;
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO autoworker_worker;
    `);
  });
}

async function assertReady(pool: Pool): Promise<void> {
  await assertRuntimeMigrations(pool);
  const { rows } = await pool.query<{ name: string; policy: string; dead_letter: string | null }>(`
    SELECT name, policy, dead_letter FROM pgboss.queue WHERE name = ANY($1::text[])
  `, [[EVENT_QUEUE, FAILED_EVENT_QUEUE, RUN_QUEUE]]);
  if (rows.length !== 3 || !rows.some(row => row.name === RUN_QUEUE && row.policy === "singleton") ||
      !rows.some(row => row.name === EVENT_QUEUE && row.policy === "standard" && row.dead_letter === FAILED_EVENT_QUEUE) ||
      !rows.some(row => row.name === FAILED_EVENT_QUEUE && row.policy === "standard")) {
    throw new Error("The runtime queues are not configured.");
  }
}

type Sweep = (cursor?: string) => Promise<{ nextCursor?: string }>;

async function sweepPages(signal: AbortSignal, page: Sweep): Promise<void> {
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    ({ nextCursor: cursor } = await page(cursor));
  } while (cursor !== undefined);
}

async function service(role: "dispatcher" | "worker"): Promise<void> {
  const dispatcher = role === "dispatcher";
  const controller = new AbortController();
  const { signal } = controller;
  let exitDeadline: ReturnType<typeof setTimeout> | undefined;
  let runnerCleanupUnconfirmed = false;
  const armExitDeadline = () => exitDeadline ??= setTimeout(() => process.exit(process.exitCode || 1), 35_000);
  const onSignal = () => {
    armExitDeadline();
    controller.abort();
  };
  const replaceWorker = () => {
    if (runnerCleanupUnconfirmed) return;
    runnerCleanupUnconfirmed = true;
    process.exitCode = 1;
    armExitDeadline().ref();
    log("WORKER_REPLACEMENT_REQUIRED");
    controller.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  let pool: Pool | undefined;
  let boss: PgBoss | undefined;
  let http: FastifyInstance | undefined;
  let ready = false;
  let phase = "SERVICE_CONFIGURATION_FAILED";
  try {
    if (!dispatcher) await rm(workerReady, { force: true });
    const config = configRepository();
    await config.assertAvailable();
    const providers = createProviderRegistry({ trust: await loadTrust(), readSecret: readGitLabSecret, readOnly: dispatcher });
    const maintenanceSeconds = seconds("AUTOWORKER_SWEEP_SECONDS", 60, 86400);
    const eventKeep = seconds("AUTOWORKER_DELIVERY_DEDUP_SECONDS", 7 * 86400);
    const jobKeep = seconds("AUTOWORKER_JOB_HISTORY_SECONDS", 30 * 86400);

    const db = pool = await databasePool();
    db.on("error", () => log("RUNTIME_DATABASE_ERROR"));
    const store = new RuntimeStore(db);
    phase = "DATABASE_STARTUP_FAILED";
    await retry("WAITING_FOR_POSTGRES", signal, async () => { await db.query("SELECT 1"); });
    if (dispatcher) {
      phase = "RUNTIME_MIGRATION_FAILED";
      await migrateRuntime(db);
    } else {
      phase = "RUNTIME_READINESS_FAILED";
      await retry("WAITING_FOR_DISPATCHER_MIGRATIONS", signal, () => assertReady(db));
    }

    phase = "QUEUE_STARTUP_FAILED";
    const queues = boss = new PgBoss({
      ...await postgresSettings(), schema: queueSchema, max: 10, migrate: dispatcher,
      supervise: dispatcher, schedule: false,
    });
    queues.on("error", () => log("QUEUE_RUNTIME_ERROR"));
    await queues.start({ attempts: 5 });
    signal.throwIfAborted();
    const queue = new RuntimeQueue(queues, queueSchema);
    if (dispatcher) {
      await queue.configureQueues({
        pendingSeconds: seconds("AUTOWORKER_QUEUE_PENDING_SECONDS", 7 * 86400),
        terminalSeconds: seconds("AUTOWORKER_QUEUE_TERMINAL_SECONDS", 7 * 86400),
      });
      await grantWorkerAccess(db);
    }
    await assertReady(db);
    phase = "ACTIVE_CONFIG_UNREADABLE";
    const active = await store.getActiveRevision();
    if (active) resolveConfig(await config.loadConfig(active));
    const deps = { config, store, queue, providers };
    let maintenance: () => Promise<void>;
    if (dispatcher) {
      phase = "EVENT_CONSUMER_STARTUP_FAILED";
      const recoverEvents = () => sweepPages(signal, cursor => queue.reconcilePendingEvents(store, cursor));
      await recoverEvents();
      await queue.registerEventConsumer(store, createEventHandler(deps));
      await queue.registerFailedEventConsumer(store);
      maintenance = async () => {
        await recoverEvents();
        await store.purgeRuntimeHistory({ deliveryDedupSeconds: eventKeep, jobHistorySeconds: jobKeep });
      };
      phase = "WEBHOOK_LISTEN_FAILED";
      http = createWebhookServer(new DeliveryAcceptor({ ...deps, readWebhookSecret }), {
        isReady: async () => {
          if (!ready) return false;
          await assertReady(db);
          return true;
        },
      });
      await http.listen({ host: "0.0.0.0", port: 8080 });
    } else {
      phase = "WORKER_RECOVERY_STARTUP_FAILED";
      const worker = new RunWorker({
        config, store, providers, readModelKey,
        runtimeDirectory: process.env.AUTOWORKER_RUNTIME_DIR ?? "/var/lib/autoworker",
        onRunnerCleanupUnconfirmed: replaceWorker,
      });
      maintenance = async () => {
        await sweepPages(signal, cursor => worker.reconcile(queue, cursor));
        await worker.cleanupWorktrees();
      };
      await worker.register(queue, maintenance);
      await writeFile(workerReady, "ready\n", { flag: "wx", mode: 0o600 });
    }
    ready = true;
    log(dispatcher ? "DISPATCHER_READY" : "WORKER_READY");
    phase = "SERVICE_RUNTIME_FAILED";
    while (!signal.aborted) {
      await delay(maintenanceSeconds * 1000, undefined, { signal });
      try {
        await maintenance();
      } catch (error) {
        if (error instanceof RunnerError && error.code === "ACP_CLEANUP_UNCONFIRMED") {
          replaceWorker();
          throw error;
        }
        if (!signal.aborted) log("RUNTIME_SWEEP_FAILED");
      }
    }
  } catch {
    if (!signal.aborted) {
      log(phase);
      process.exitCode = 1;
    }
  } finally {
    ready = false;
    armExitDeadline();
    try {
      try {
        if (dispatcher) await http?.close();
        else await rm(workerReady, { force: true });
      } finally {
        try {
          await boss?.stop({ graceful: dispatcher || runnerCleanupUnconfirmed, timeout: 15_000 });
        } finally {
          await pool?.end();
        }
      }
    } catch {
      log("SERVICE_SHUTDOWN_FAILED");
      process.exitCode = 1;
    } finally {
      if (dispatcher) clearTimeout(exitDeadline);
      // pg-boss and PG may finish closing before the worker process exits.
      // A regular worker shutdown can exit naturally; a late failure re-refs this deadline.
      else if (!runnerCleanupUnconfirmed) exitDeadline?.unref();
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    }
  }
}

const [role] = process.argv.slice(2);
if (role === "dispatcher" || role === "worker") {
  await service(role);
} else if (role === "worker-health") {
  try {
    await stat(workerReady);
    const pool = await databasePool();
    try {
      await assertReady(pool);
    } finally {
      await pool.end();
    }
  } catch {
    process.exitCode = 1;
  }
} else {
  log("INVALID_SERVICE_ROLE");
  process.exitCode = 2;
}
