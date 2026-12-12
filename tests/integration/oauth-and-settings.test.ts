/**
 * Kit OAuth and the guards on the settings API.
 */
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import {
  accountStatus,
  call,
  cookiesFrom,
  defaultMapping,
  install,
  newFakeKit,
  saveMapping,
  setupMapped,
  testEnv,
} from "../helpers/app";

/** Starts an install and returns the OAuth cookie and state Kit would echo back. */
async function startInstall() {
  const res = await call("/kit/install");
  const state = new URL(res.headers.get("Location")!).searchParams.get("state");
  return { cookie: `oauth=${cookiesFrom(res).oauth}`, state };
}

describe("Kit OAuth", () => {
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
      /oauth=.*HttpOnly.*Secure.*SameSite=Lax/,
    );
  });

  it("returns the creator to Kit's redirect at the end, and only to app.kit.com over https", async () => {
    const fake = newFakeKit();
    expect(
      (await install(fake, "https://app.kit.com/apps/77?success=true"))
        .location,
    ).toBe("https://app.kit.com/apps/77?success=true");
    for (const evil of [
      "https://app.kit.com.evil.example.com/",
      "http://app.kit.com/apps",
      "javascript:alert(1)",
    ])
      expect((await install(fake, evil)).location).toBe("/");
    expect(await accountStatus(fake.accountId)).toBe("active");
  });

  it("refuses a callback with a forged state, no state cookie, or an error from Kit", async () => {
    const fake = newFakeKit();
    const { cookie, state } = await startInstall();
    const forged = await call(
      `/kit/callback?code=${fake.issueCode()}&state=forged`,
      { cookie },
    );
    expect(forged.status).toBe(400);
    expect((await call(`/kit/callback?code=x&state=${state}`)).status).toBe(
      400,
    );
    const denied = await call(
      `/kit/callback?error=access_denied&state=${state}`,
      { cookie },
    );
    expect(denied.status).toBe(400);
    expect(
      fake.requests.filter((r) => r.path === "/v4/oauth/token"),
    ).toHaveLength(0);
  });

  it("a code Kit refuses installs nothing", async () => {
    const fake = newFakeKit();
    const { cookie, state } = await startInstall();
    const res = await call(`/kit/callback?code=never-issued&state=${state}`, {
      cookie,
    });
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie().join()).not.toContain("session=");
    expect(await accountStatus(fake.accountId)).toBeNull();
  });
});

describe("settings API guards", () => {
  it("needs a session, and refuses writes from another site or with no Origin", async () => {
    const { cookie } = await setupMapped();
    expect((await call("/api/me")).status).toBe(401);
    const crossSite = await call("/api/connections", {
      method: "POST",
      cookie,
      headers: { Origin: "https://evil.example.com" },
    });
    expect(crossSite.status).toBe(403);
    const noOrigin = new Request("https://t2k.test/api/connections", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(noOrigin.headers.has("Origin")).toBe(false);
    const res = await worker.fetch(noOrigin, testEnv, createExecutionContext());
    expect(res.status).toBe(403);
  });

  it("one account cannot read or change another account's form", async () => {
    const a = await setupMapped();
    const b = await setupMapped();
    const secret = await call(`/api/connections/${a.conn.id}/secret`, {
      cookie: b.cookie,
    });
    expect(secret.status).toBe(404);
    expect(
      (await saveMapping(b.cookie, a.conn.id, defaultMapping(a.seeds))).status,
    ).toBe(404);
  });

  it("a session older than 12 hours is refused", async () => {
    const { cookie } = await setupMapped();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    try {
      expect((await call("/api/me", { cookie })).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a malformed mapping", async () => {
    const { cookie, conn } = await setupMapped();
    const res = await saveMapping(cookie, conn.id, { emailFieldKey: "" });
    expect(res.status).toBe(400);
  });

  it("renames a form for its owner only, and refuses an empty name", async () => {
    const a = await setupMapped();
    const b = await setupMapped();
    const rename = (cookie: string, name: unknown) =>
      call(`/api/connections/${a.conn.id}`, {
        method: "PATCH",
        cookie,
        body: JSON.stringify({ name }),
        headers: { "Content-Type": "application/json" },
      });
    expect((await rename(b.cookie, "Stolen")).status).toBe(404);
    expect((await rename(a.cookie, "   ")).status).toBe(400);
    expect((await rename(a.cookie, { x: 1 })).status).toBe(400);
    const res = await rename(a.cookie, "  Newsletter signup  ");
    expect(await res.json()).toEqual({ name: "Newsletter signup" });
    const me = await (
      await call("/api/me", { cookie: a.cookie })
    ).json<{
      connections: Array<{ id: string; name: string }>;
    }>();
    expect(me.connections.find((c) => c.id === a.conn.id)?.name).toBe(
      "Newsletter signup",
    );
  });

  it("refuses a rename from another site", async () => {
    const { cookie, conn } = await setupMapped();
    const res = await call(`/api/connections/${conn.id}`, {
      method: "PATCH",
      cookie,
      body: JSON.stringify({ name: "x" }),
      headers: { Origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(403);
  });

  it("shows the signing secret to its owner", async () => {
    const { cookie, conn } = await setupMapped();
    const res = await call(`/api/connections/${conn.id}/secret`, { cookie });
    expect(await res.json()).toEqual({ signing_secret: conn.secret });
  });
});
