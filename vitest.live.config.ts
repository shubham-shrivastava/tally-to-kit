import { defineConfig } from "vitest/config";

// Live suite: plain Node, real network. Skipped test by test when its
// credentials are missing.
export default defineConfig({
  test: {
    include: ["tests/live/**/*.live.test.ts"],
    environment: "node",
    testTimeout: 10 * 60_000,
  },
});
