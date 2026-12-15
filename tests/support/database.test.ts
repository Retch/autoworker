import { afterEach, describe, expect, it, vi } from "vitest";
import { openIsolatedTestDatabase } from "./database.js";

describe("isolated PostgreSQL test database prerequisites", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fails closed when the explicit test URL is unset instead of choosing a fallback", async () => {
    vi.stubEnv("AUTOWORKER_TEST_DATABASE_URL", "");

    await expect(openIsolatedTestDatabase("database-safety"))
      .rejects.toThrow("AUTOWORKER_TEST_DATABASE_URL is required");
  });

  it.each([
    {
      label: "a non-PostgreSQL URL",
      url: "https://example.test/autoworker_test",
      diagnostic: "must use the postgres: or postgresql: protocol",
    },
    {
      label: "a non-disposable database name",
      url: "postgresql://127.0.0.1:5432/postgres",
      diagnostic: "must name a dedicated disposable database",
    },
    {
      label: "a malformed disposable-name prefix",
      url: "postgresql://127.0.0.1:5432/autoworker_test-evil",
      diagnostic: "must name a dedicated disposable database",
    },
  ])("rejects $label before attempting a connection", async ({ url, diagnostic }) => {
    vi.stubEnv("AUTOWORKER_TEST_DATABASE_URL", url);

    await expect(openIsolatedTestDatabase("database-safety")).rejects.toThrow(diagnostic);
  });

  it("rejects an invalid suite identifier before any database connection", async () => {
    vi.stubEnv("AUTOWORKER_TEST_DATABASE_URL", "");

    await expect(openIsolatedTestDatabase("../unsafe")).rejects.toThrow("Invalid integration suite name");
  });
});
