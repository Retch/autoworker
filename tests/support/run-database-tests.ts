import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

const host = "127.0.0.1";

async function freePort(): Promise<number> {
  await using server = createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  return address.port;
}

async function run(): Promise<void> {
  if (process.getuid?.() === 0) throw new Error("Run npm run test:db as a non-root user.");

  const port = await freePort();
  const password = randomBytes(24).toString("hex");
  const env = { ...process.env };
  delete env.DATABASE_URL;
  env.AUTOWORKER_TEST_DATABASE_URL = `postgresql://postgres:${password}@${host}:${port}/autoworker_test`;

  // Keep initdb's password file private and clean up even if initialization fails.
  const root = mkdtempSync(join(tmpdir(), "autoworker-postgres-"));
  process.env.TMPDIR = root;
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  const postgres = new EmbeddedPostgres({
    databaseDir: join(root, "data"),
    port,
    password,
    authMethod: "scram-sha-256",
    autoRehydrateSymlinks: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-h", host, "-c", "unix_socket_directories="],
    onLog: message => {
      if (message.includes("FATAL:")) console.error(message);
    },
  });

  await postgres.initialise();
  await postgres.start();
  try {
    await postgres.createDatabase("autoworker_test");
    const tests = spawn("vitest", ["run", ...process.argv.slice(2)], { env, stdio: "inherit" });
    // embedded-postgres handles server shutdown on these signals.
    process.once("SIGINT", () => tests.kill("SIGINT"));
    process.once("SIGTERM", () => tests.kill("SIGTERM"));
    const [code] = await once(tests, "exit");
    process.exitCode = code ?? 1;
  } finally {
    await postgres.stop();
  }
}

run().catch(error => {
  console.error(error ?? "Embedded PostgreSQL failed to start.");
  process.exitCode = 1;
});
