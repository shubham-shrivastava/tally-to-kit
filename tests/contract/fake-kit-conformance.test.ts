/**
 * Holds the fake Kit to the documented shapes: for every fixture with a
 * request, the fake's response to the same request must carry at least the
 * fixture's keys, recursively, with the same JSON types. If the fake drifts
 * from Kit's docs, the fault suite would be testing against a fiction; this
 * test is what stops that.
 */
import { describe, expect, it } from "vitest";
import { now } from "../../src/core/runtime";
import { FakeKit } from "../helpers/fake-kit";

const fixtures = import.meta.glob<{
  request?: { method: string; path: string; body?: unknown };
  response: { status: number; body?: unknown; text?: string };
}>("../fixtures/kit/*.json", { eager: true, import: "default" });

/** Every key path in `expected` must exist in `actual` with the same JSON type. Arrays compare their first element. */
function shapeDiff(expected: unknown, actual: unknown, path = "$"): string[] {
  const t = (v: unknown) =>
    v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  if (expected === null) return []; // nullable in the docs; any type is fine
  if (t(expected) !== t(actual) && !(t(actual) === "null"))
    return [`${path}: expected ${t(expected)}, got ${t(actual)}`];
  if (
    t(expected) === "array" &&
    Array.isArray(actual) &&
    (expected as unknown[]).length &&
    actual.length
  )
    return shapeDiff((expected as unknown[])[0], actual[0], `${path}[0]`);
  if (t(expected) === "object" && t(actual) === "object") {
    const out: string[] = [];
    for (const k of Object.keys(expected as object)) {
      if (!(k in (actual as object))) {
        out.push(`${path}.${k}: missing`);
        continue;
      }
      out.push(
        ...shapeDiff(
          (expected as Record<string, unknown>)[k],
          (actual as Record<string, unknown>)[k],
          `${path}.${k}`,
        ),
      );
    }
    return out;
  }
  return [];
}

async function seededFake() {
  const fake = new FakeKit({ now });
  const code = fake.issueCode();
  const tokRes = await fake.handle(
    new Request("https://api.kit.com/v4/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: fake.clientId,
        client_secret: fake.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: fake.redirectUri,
      }),
    }),
  );
  const pair = (await tokRes.json()) as {
    access_token: string;
    refresh_token: string;
  };
  for (const k of ["last_name", "birthday", "source"]) fake.addField(k);
  const tag = fake.addTag("t");
  const seq = fake.addSequence("s");
  const form = fake.addForm("f");
  const archived = fake.addForm("old", true);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fake.handle(
      new Request(`https://api.kit.com${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${pair.access_token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { fake, pair, call, tag, seq, form, archived };
}

describe("fake Kit matches the documented response shapes", () => {
  it("covers every fixture that has a request", async () => {
    const { fake, pair, call, tag, seq, form, archived } = await seededFake();
    const created = await call("POST", "/v4/subscribers", {
      email_address: "alice@example.com",
      first_name: "Alice",
      fields: { last_name: "Lamarr" },
    });
    const subId = (created.body as { subscriber: { id: number } }).subscriber
      .id;
    const checks: Record<
      string,
      () => Promise<{ status: number; body: unknown }>
    > = {
      "subscriber-create-201.json": () =>
        call("POST", "/v4/subscribers", {
          email_address: "new@example.com",
          fields: {
            last_name: "Lamarr",
            birthday: "Feb 17",
            source: "landing page",
          },
        }),
      "subscriber-upsert-existing-200.json": () =>
        call("POST", "/v4/subscribers", {
          email_address: "alice@example.com",
          first_name: "Alice",
        }),
      "subscriber-create-warnings.json": () =>
        call("POST", "/v4/subscribers", {
          email_address: "w@example.com",
          fields: { no_such_key: "x" },
        }),
      "subscriber-create-422.json": () =>
        call("POST", "/v4/subscribers", { email_address: "not-an-email" }),
      "subscriber-update-200.json": () =>
        call("PUT", `/v4/subscribers/${subId}`, {
          email_address: "alice@example.com",
          first_name: "Alice",
          fields: { last_name: "Lamarr" },
        }),
      "tag-subscriber-201.json": () =>
        call(
          "POST",
          `/v4/tags/${fake.addTag("fresh")}/subscribers/${subId}`,
          {},
        ),
      "tag-subscriber-200.json": async () => {
        await call("POST", `/v4/tags/${tag}/subscribers/${subId}`, {});
        return call("POST", `/v4/tags/${tag}/subscribers/${subId}`, {});
      },
      "tag-subscriber-404.json": () =>
        call("POST", `/v4/tags/99999/subscribers/${subId}`, {}),
      "bulk-tag-failures-200.json": () =>
        call("POST", "/v4/bulk/tags/subscribers", {
          taggings: [
            { tag_id: tag, subscriber_id: 999999 },
            { tag_id: 99999, subscriber_id: subId },
          ],
        }),
      "sequence-add-201.json": () =>
        call("POST", `/v4/sequences/${seq}/subscribers/${subId}`, {}),
      "form-add-201.json": () =>
        call("POST", `/v4/forms/${form}/subscribers/${subId}`, {
          referrer: "https://tally.so/r/x",
        }),
      "form-add-422-archived.json": () =>
        call("POST", `/v4/forms/${archived}/subscribers/${subId}`, {
          referrer: "https://tally.so/r/x",
        }),
      "list-tags.json": () => call("GET", "/v4/tags?per_page=1000"),
      "list-custom-fields.json": () =>
        call("GET", "/v4/custom_fields?per_page=1000"),
      "list-sequences.json": () => call("GET", "/v4/sequences?per_page=1000"),
      "list-forms.json": () => call("GET", "/v4/forms?per_page=1000"),
      "account.json": () => call("GET", "/v4/account"),
      "webhook-endpoint-create.json": () =>
        call("POST", "/v4/webhook_endpoints", {
          url: "https://example.com/kit/webhooks",
          events: ["tag.deleted"],
        }),
      "oauth-token-authorization-code.json": async () => {
        const code = fake.issueCode();
        const r = await fake.handle(
          new Request("https://api.kit.com/v4/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              client_id: fake.clientId,
              client_secret: fake.clientSecret,
              grant_type: "authorization_code",
              code,
              redirect_uri: fake.redirectUri,
            }),
          }),
        );
        return { status: r.status, body: await r.json() };
      },
      "oauth-token-refresh.json": async () => {
        const r = await fake.handle(
          new Request("https://api.kit.com/v4/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              client_id: fake.clientId,
              grant_type: "refresh_token",
              refresh_token: pair.refresh_token,
            }),
          }),
        );
        return { status: r.status, body: await r.json() };
      },
    };
    const withRequest = Object.entries(fixtures).filter(([, f]) => f.request);
    expect(withRequest.length).toBeGreaterThan(15);
    for (const [file, fx] of withRequest) {
      const name = file.split("/").pop()!;
      const check = checks[name];
      expect(check, `no conformance check for ${name}`).toBeTruthy();
      const got = await check!();
      expect(got.status, name).toBe(fx.response.status);
      if (fx.response.body !== undefined)
        expect(shapeDiff(fx.response.body, got.body), name).toEqual([]);
    }
  });

  it("refresh tokens are single-use, like Kit's (reuse gives invalid_grant)", async () => {
    const { fake, pair } = await seededFake();
    const refresh = () =>
      fake.handle(
        new Request("https://api.kit.com/v4/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: fake.clientId,
            grant_type: "refresh_token",
            refresh_token: pair.refresh_token,
          }),
        }),
      );
    expect((await refresh()).status).toBe(200);
    const again = await refresh();
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("429 is the plain text 'Retry later' with no Retry-After", async () => {
    const { fake, call } = await seededFake();
    fake.rateLimitPerMinute = 2;
    await call("GET", "/v4/account");
    await call("GET", "/v4/account");
    const res = await fake.handle(
      new Request("https://api.kit.com/v4/account", {
        headers: {
          Authorization: `Bearer ${[...fake.accessTokens.keys()][0]}`,
        },
      }),
    );
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("Retry later");
    expect(res.headers.get("Retry-After")).toBeNull();
  });
});
