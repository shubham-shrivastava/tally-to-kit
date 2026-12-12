import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { now, testControls } from "../../src/core/runtime";
import {
  accountStatus,
  call,
  createConnection,
  defaultMapping,
  deliver,
  drain,
  install,
  newFakeKit,
  row,
  saveMapping,
  seed,
  setupMapped,
  submission,
  K,
} from "../helpers/app";

describe("Kit OAuth install", () => {
  it("sends the creator to Kit's authorize URL with client id, redirect URI and state", async () => {
    const res = await call("/kit/install?redirect=https://app.kit.com/apps/1");
    const url = new URL(res.headers.get("Location")!);
    expect(url.origin + url.pathname).toBe(
      "https://api.kit.com/v4/oauth/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "synthetic-client-id",
      response_type: "code",
      redirect_uri: "https://t2k.test/kit/callback",
    });
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{48}$/);
    expect(res.headers.getSetCookie().join()).toMatch(
      /t2k_oauth=.*HttpOnly.*Secure.*SameSite=Lax/,
    );
  });

  it("returns the creator to Kit's redirect at the end", async () => {
    const fake = newFakeKit();
    const { location } = await install(
      fake,
      "https://app.kit.com/apps/77?success=true",
    );
    expect(location).toBe("https://app.kit.com/apps/77?success=true");
  });

  it("never redirects anywhere but app.kit.com (open redirect)", async () => {
    const fake = newFakeKit();
    const { location } = await install(fake, "https://evil.example.com/steal");
    expect(location).toBe("/settings?installed=1");
  });

  it("rejects a callback whose state does not match the cookie", async () => {
    const fake = newFakeKit();
    const start = await call("/kit/install");
    const cookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const res = await call(
      `/kit/callback?code=${fake.issueCode()}&state=forged`,
      { cookie },
    );
    expect(res.status).toBe(400);
    expect(
      fake.requests.filter((r) => r.path === "/v4/oauth/token"),
    ).toHaveLength(0);
  });

  it("rejects a callback with no state cookie, and one where Kit sent an error", async () => {
    expect((await call("/kit/callback?code=x&state=y")).status).toBe(400);
    const start = await call("/kit/install");
    const cookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const state = new URL(start.headers.get("Location")!).searchParams.get(
      "state",
    );
    expect(
      (
        await call(`/kit/callback?error=access_denied&state=${state}`, {
          cookie,
        })
      ).status,
    ).toBe(400);
  });

  it("reports a refused code exchange instead of half-installing", async () => {
    newFakeKit();
    const start = await call("/kit/install");
    const cookie = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const state = new URL(start.headers.get("Location")!).searchParams.get(
      "state",
    );
    expect(
      (await call(`/kit/callback?code=never-issued&state=${state}`, { cookie }))
        .status,
    ).toBe(502);
  });

  it("sends the documented token request (confidential client, JSON body)", async () => {
    const fake = newFakeKit();
    await install(fake);
    expect(fake.accessTokens.size).toBe(1);
    expect(await accountStatus(fake.accountId)).toBe("active");
  });
});

describe("disconnect", () => {
  it("revokes both tokens, deletes our Kit webhook, parks new submissions; re-install resumes", async () => {
    const { fake, conn, cookie, accountId } = await setupMapped();
    expect(
      (
        await call("/disconnect", {
          method: "POST",
          cookie,
          headers: { Origin: "https://evil.example.com" },
        })
      ).status,
    ).toBe(403);
    const res = await call("/disconnect", { method: "POST", cookie });
    expect(res.status).toBe(200);
    expect(fake.revokeCalls).toBe(2);
    expect([...fake.accessTokens.values()].every((t) => t.revoked)).toBe(true);
    expect(fake.webhookEndpoints.size).toBe(0);
    expect(await accountStatus(accountId)).toBe("uninstalled");

    await deliver(conn.id, conn.secret, submission({ submissionId: "after" }));
    await drain(accountId);
    expect(await row(conn.id, "after")).toMatchObject({
      status: "parked",
      park_reason: "uninstalled",
    });

    await install(fake);
    await drain(accountId);
    expect((await row(conn.id, "after"))?.status).toBe("done");
  });
});

describe("settings API", () => {
  it("needs a session, and refuses cross-site writes", async () => {
    const { cookie } = await setupMapped();
    expect((await call("/api/me")).status).toBe(401);
    expect(
      (
        await call("/api/connections", {
          method: "POST",
          cookie,
          headers: { Origin: "https://evil.example.com" },
        })
      ).status,
    ).toBe(403);
  });

  it("one account cannot read another account's connection", async () => {
    const a = await setupMapped();
    const b = await setupMapped();
    expect(
      (await call(`/api/connections/${a.conn.id}/secret`, { cookie: b.cookie }))
        .status,
    ).toBe(404);
    expect(
      (await saveMapping(b.cookie, a.conn.id, defaultMapping(a.seeds))).status,
    ).toBe(404);
  });

  it("an expired session is refused", async () => {
    const { cookie } = await setupMapped();
    testControls.advance(13 * 3600_000);
    expect((await call("/api/me", { cookie })).status).toBe(401);
  });

  it("lists the fields of the latest submission (labels, never answers)", async () => {
    const fake = newFakeKit();
    seed(fake);
    const { cookie } = await install(fake);
    const conn = await createConnection(cookie);
    await deliver(
      conn.id,
      conn.secret,
      submission({ email: "private@example.com" }),
    );
    const res = await call(`/api/connections/${conn.id}/fields`, { cookie });
    const text = await res.text();
    expect(text).toContain(K.email);
    expect(text).not.toContain("private@example.com");
    const fields = (
      JSON.parse(text) as { fields: Array<{ key: string; supported: boolean }> }
    ).fields;
    expect(fields.find((f) => f.key === "question_nW2ONw")?.supported).toBe(
      false,
    ); // file upload
  });

  it("a row received before any mapping is parked, then processed when the mapping is saved", async () => {
    const fake = newFakeKit();
    const seeds = seed(fake);
    const { cookie } = await install(fake);
    const conn = await createConnection(cookie);
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "early", email: "early@example.com" }),
    );
    await drain(fake.accountId);
    expect(await row(conn.id, "early")).toMatchObject({
      status: "parked",
      park_reason: "no_mapping",
    });
    expect(
      (await saveMapping(cookie, conn.id, defaultMapping(seeds))).status,
    ).toBe(200);
    await drain(fake.accountId);
    expect((await row(conn.id, "early"))?.status).toBe("done");
  });

  it("refuses a mapping that points at missing Kit resources or is malformed", async () => {
    const { cookie, conn, seeds } = await setupMapped();
    const missing = await saveMapping(cookie, conn.id, {
      ...defaultMapping(seeds),
      alwaysTagIds: [424242],
      sequenceId: 515151,
    });
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      missing: ["tag:424242", "sequence:515151"],
    });
    expect(
      (await saveMapping(cookie, conn.id, { emailFieldKey: "" })).status,
    ).toBe(400);
  });

  it("the settings page needs sign-in and is served with a strict CSP", async () => {
    const { cookie } = await setupMapped();
    expect(await (await call("/settings")).text()).toContain(
      "Sign in with Kit",
    );
    const page = await call("/settings", { cookie });
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "script-src 'self'",
    );
    expect((await call("/settings.js")).headers.get("Content-Type")).toContain(
      "javascript",
    );
  });
});

describe("public status and test hooks", () => {
  it("/status.json holds aggregates only", async () => {
    const { conn, accountId } = await setupMapped();
    await deliver(
      conn.id,
      conn.secret,
      submission({ submissionId: "st1", email: "status-person@example.com" }),
    );
    await drain(accountId);
    const text = await (await call("/status.json")).text();
    expect(text).not.toContain("status-person");
    expect(text).not.toContain(conn.id);
    expect(JSON.parse(text)).toMatchObject({
      inbox: { done: expect.any(Number) },
    });
  });

  it("test hooks answer 404 without the CI token and report a run by its run_id", async () => {
    const { conn, accountId } = await setupMapped();
    const raw = submission({
      submissionId: "run1",
      edit: (b) =>
        (b.data.fields as unknown[]).push({
          key: "question_run",
          label: "run_id",
          type: "HIDDEN_FIELDS",
          value: "2026-12-12-abc-1",
        }),
    });
    await deliver(conn.id, conn.secret, raw);
    await drain(accountId);
    expect((await call("/api/test/runs/2026-12-12-abc-1")).status).toBe(404);
    const res = await call("/api/test/runs/2026-12-12-abc-1", {
      headers: { Authorization: "Bearer synthetic-ci-token" },
    });
    expect(await res.json()).toMatchObject({ status: "done" });
  });
});

describe("cron sweeper housekeeping", () => {
  it("purges the payload of done rows after 7 days", async () => {
    const { conn, accountId } = await setupMapped();
    await deliver(conn.id, conn.secret, submission({ submissionId: "pg1" }));
    await drain(accountId);
    testControls.advance(8 * 24 * 3600_000);
    await worker.scheduled(
      createScheduledController({
        scheduledTime: new Date(now()),
        cron: "* * * * *",
      }),
      env,
    );
    const r = await env.DB.prepare(
      "SELECT payload_enc FROM inbox WHERE submission_id = 'pg1'",
    ).first<{ payload_enc: string | null }>();
    expect(r?.payload_enc).toBeNull();
  });
});
