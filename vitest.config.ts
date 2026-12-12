import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Every binding the suite needs is declared here with synthetic values, so a
// local .dev.vars can never make a test pass on one machine and fail in CI.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        d1Databases: ["DB"],
        durableObjects: {
          KIT_TOKENS: { className: "KitTokens", useSQLite: true },
        },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(
            path.join(import.meta.dirname, "migrations"),
          ),
          KIT_CLIENT_ID: "synthetic-client-id",
          KIT_CLIENT_SECRET: "synthetic-client-secret",
          // 32 bytes of 0x01, base64. A synthetic test key, never used anywhere real.
          ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
          SESSION_SECRET: "synthetic-session-secret",
        },
      },
    })),
  ],
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/live/**", "tests/e2e/**", "node_modules/**"],
    setupFiles: ["./tests/setup.ts"],
    // Each file boots its own Workers runtime; on a busy CI runner a full
    // install-to-delivery test can pass 5 s, so allow 20 s.
    testTimeout: 20_000,
  },
});
