import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { testControls } from "../src/core/runtime";
import { http, HttpResponse } from "msw";
import { network } from "./helpers/network";

beforeAll(async () => {
  network.enable();
  // Each test file gets its own isolated storage; migrate it once.
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(() => {
  // Tests drive Durable Object alarms by hand with runDurableObjectAlarm().
  testControls.reset();
  testControls.setManualAlarms(true);
  // Safety net: no test may reach the real network. Handlers added in a test
  // are prepended, so they take precedence over this catch-all.
  network.use(
    http.all("*", ({ request }) => {
      console.error(
        `unmocked outbound request: ${request.method} ${new URL(request.url).origin}`,
      );
      return HttpResponse.json(
        { errors: ["unmocked request in test"] },
        { status: 599 },
      );
    }),
  );
});

afterEach(() => {
  network.resetHandlers();
  testControls.reset();
});

afterAll(() => network.disable());
