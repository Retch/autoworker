import { Pool, type PoolClient } from "pg";
import { describe } from "vitest";
import { migrateRuntime } from "../../src/db/migrate.js";
import { RuntimeStore, type RuntimeTransaction } from "../../src/db/store.js";

const DATABASE_URL_VARIABLE = "AUTOWORKER_TEST_DATABASE_URL";
const DATABASE_NAME_PATTERN = /^autoworker_test(?:_[a-z0-9][a-z0-9_-]*)?$/u;
const SERIALIZATION_LOCK_KEY = 7810048597712304n;

export const describeDatabase = describe.skipIf(!process.env[DATABASE_URL_VARIABLE]);

export interface IsolatedTestDatabase {
  readonly pool: Pool;
  readonly store: RuntimeStore;
  transaction<T>(action: (transaction: RuntimeTransaction) => Promise<T>): Promise<T>;
  /** Revalidate the disposable database and held process lock before exact-row cleanup. */
  cleanup(action: (pool: Pool) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

function requiredTestDatabaseUrl(): URL {
  const raw = process.env[DATABASE_URL_VARIABLE];
  if (raw === undefined || raw === "") {
    throw new Error(
      `${DATABASE_URL_VARIABLE} is required for PostgreSQL integration tests. ` +
      "Create a dedicated disposable database named autoworker_test (or autoworker_test_<suffix>) and set its URL explicitly.",
    );
  }
  if (raw.trim() !== raw) {
    throw new Error(`${DATABASE_URL_VARIABLE} must be a valid PostgreSQL connection URL.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${DATABASE_URL_VARIABLE} must be a valid PostgreSQL connection URL.`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`${DATABASE_URL_VARIABLE} must use the postgres: or postgresql: protocol.`);
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error(
      `${DATABASE_URL_VARIABLE} must name a dedicated disposable database matching ` +
      "`autoworker_test` or `autoworker_test_<suffix>`; refusing any other database.",
    );
  }
  if (!DATABASE_NAME_PATTERN.test(database)) {
    throw new Error(
      `${DATABASE_URL_VARIABLE} must name a dedicated disposable database matching ` +
      "`autoworker_test` or `autoworker_test_<suffix>`; refusing any other database.",
    );
  }
  return url;
}

export async function openIsolatedTestDatabase(suite: string): Promise<IsolatedTestDatabase> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(suite)) throw new Error("Invalid integration suite name.");
  const url = requiredTestDatabaseUrl();
  const expectedDatabase = decodeURIComponent(url.pathname.slice(1));
  const pool = new Pool({ connectionString: url.toString(), max: 8 });
  let lockClient: PoolClient | undefined;
  try {
    lockClient = await pool.connect();
    const identity = await lockClient.query<{ database: string }>("SELECT current_database() AS database");
    if (identity.rows[0]?.database !== expectedDatabase) {
      throw new Error(
        `${DATABASE_URL_VARIABLE} resolved to a different database than its URL; refusing integration tests.`,
      );
    }
    await lockClient.query("SELECT pg_advisory_lock($1::bigint)", [SERIALIZATION_LOCK_KEY.toString()]);
    await assertIdentity(lockClient, expectedDatabase, suite);
    await migrateRuntime(pool);
    const store = new RuntimeStore(pool);

    return {
      pool,
      store,
      transaction: action => store.transaction(action),
      cleanup: async action => {
        await assertIdentity(lockClient!, expectedDatabase, suite);
        await action(pool);
      },
      close: async () => {
        try {
          await assertIdentity(lockClient!, expectedDatabase, suite);
          await lockClient!.query("SELECT pg_advisory_unlock($1::bigint)", [SERIALIZATION_LOCK_KEY.toString()]);
        } finally {
          lockClient!.release();
          await pool.end();
        }
      },
    };
  } catch (error) {
    if (lockClient) {
      try {
        await lockClient.query("SELECT pg_advisory_unlock($1::bigint)", [SERIALIZATION_LOCK_KEY.toString()]);
      } catch {
        // The connection is discarded when closing the pool below.
      }
      lockClient.release();
    }
    await pool.end();
    if (error instanceof Error && error.message.includes("AUTOWORKER_TEST_DATABASE_URL")) throw error;
    throw new Error(
      `PostgreSQL integration prerequisite failed for "${suite}". ` +
      "Verify the dedicated disposable database is reachable and the test role can migrate it.",
      { cause: error },
    );
  }
}

async function assertIdentity(
    client: PoolClient,
  expectedDatabase: string,
  suite: string,
): Promise<void> {
  const high = Number((SERIALIZATION_LOCK_KEY >> 32n) & 0xffffffffn);
  const low = Number(SERIALIZATION_LOCK_KEY & 0xffffffffn);
  const { rows } = await client.query<{ database: string; locked: boolean }>(`
    SELECT current_database() AS database,
           EXISTS (
             SELECT 1 FROM pg_locks
             WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
               AND classid = $1::oid AND objid = $2::oid AND objsubid = 1
           ) AS locked
  `, [high, low]);
  if (rows[0]?.database !== expectedDatabase || rows[0]?.locked !== true) {
    throw new Error(`Lost isolated PostgreSQL identity or lock for integration suite "${suite}".`);
  }
}
