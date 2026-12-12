import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Every binding the suite needs is declared here with synthetic values, so a
// local .dev.vars can never make a test pass on one machine and fail in CI.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(
        path.join(import.meta.dirname, "migrations"),
      );
      return {
        main: "./src/index.ts",
        miniflare: {
          compatibilityDate: "2026-12-01",
          d1Databases: ["DB"],
          durableObjects: {
            ACCOUNT_DO: { className: "AccountDO", useSQLite: true },
          },
          bindings: {
            TEST_MIGRATIONS: migrations,
            PUBLIC_URL: "https://t2k.test",
            KIT_API_BASE: "https://api.kit.com",
            KIT_TIMEOUT_MS: "300",
            TEST_HOOKS: "1",
            CI_RUN_TOKEN: "synthetic-ci-token",
            KIT_CLIENT_ID: "synthetic-client-id",
            KIT_CLIENT_SECRET: "synthetic-client-secret",
            // 32 bytes of 0x01 / 0x02, base64. Synthetic test keys, never used anywhere real.
            TOKEN_KEK: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
            SESSION_SECRET: "synthetic-session-secret",
            EMAIL_PEPPER: "synthetic-email-pepper",
          },
        },
      };
    }),
  ],
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/live/**", "tests/e2e/**", "node_modules/**"],
    setupFiles: ["./tests/setup.ts"],
  },
});
