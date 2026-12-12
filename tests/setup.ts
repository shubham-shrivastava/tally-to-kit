import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { queue } from "./helpers/app";
import { network } from "./helpers/network";

beforeAll(async () => {
  network.enable();
  // Each test file gets its own isolated storage; migrate it once.
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(() => {
  queue.sent = [];
  queue.delays = [];
  queue.failures = 0;
  // No test may reach the real network. Handlers added in a test are
  // prepended, so they take precedence over this catch-all.
  network.use(
    http.all("*", ({ request }) => {
      console.error(`unmocked request: ${request.method} ${request.url}`);
      return HttpResponse.json({ errors: ["unmocked"] }, { status: 599 });
    }),
  );
});

afterEach(() => network.resetHandlers());

afterAll(() => network.disable());
