/**
 * Contract tests: the app's Kit client and processor replay the documented
 * Kit responses (tests/fixtures/kit, synthetic until recorded live) and must
 * read and classify each one correctly. The transport here only replays
 * fixture files; it has no Kit logic of its own.
 */
import { describe, expect, it } from "vitest";
import account from "../fixtures/kit/account.json";
import bulkFailures from "../fixtures/kit/bulk-tag-failures-200.json";
import create201 from "../fixtures/kit/subscriber-create-201.json";
import create422 from "../fixtures/kit/subscriber-create-422.json";
import createWarnings from "../fixtures/kit/subscriber-create-warnings.json";
import upsert200 from "../fixtures/kit/subscriber-upsert-existing-200.json";
import update200 from "../fixtures/kit/subscriber-update-200.json";
import tag201 from "../fixtures/kit/tag-subscriber-201.json";
import tag200 from "../fixtures/kit/tag-subscriber-200.json";
import tag404 from "../fixtures/kit/tag-subscriber-404.json";
import seq201 from "../fixtures/kit/sequence-add-201.json";
import form201 from "../fixtures/kit/form-add-201.json";
import form422 from "../fixtures/kit/form-add-422-archived.json";
import listTags from "../fixtures/kit/list-tags.json";
import listFields from "../fixtures/kit/list-custom-fields.json";
import listSeq from "../fixtures/kit/list-sequences.json";
import listForms from "../fixtures/kit/list-forms.json";
import {
  KitApi,
  KitError,
  parseBulkTagFailures,
  parseSubscriber,
  parseWarnings,
  type KitResponse,
} from "../../src/core/kit-client";
import { executePlan } from "../../src/core/execute-plan";
import type { WritePlan } from "../../src/core/mapping";

type Fixture = { response: { status: number; body?: unknown; text?: string } };
const asResponse = (f: Fixture): KitResponse => ({
  status: f.response.status,
  text: f.response.text ?? JSON.stringify(f.response.body),
  json: f.response.body ?? null,
});

/** Replays fixtures by route prefix, in order. Records the calls. */
function replay(routes: Array<[RegExp, Fixture]>) {
  const calls: string[] = [];
  const api = new KitApi(async (method, path) => {
    calls.push(`${method} ${path}`);
    const hit = routes.find(([re]) => re.test(`${method} ${path}`));
    if (!hit) throw new Error(`no fixture for ${method} ${path}`);
    return asResponse(hit[1]);
  });
  return { api, calls };
}

const plan = (p: Partial<WritePlan> = {}): WritePlan => ({
  kind: "write",
  email: "alice@example.com",
  firstName: "Alice",
  fields: [],
  tagIds: [],
  sequenceId: null,
  formId: null,
  ...p,
});
const opts = { staleSubscriberId: null, referrer: "https://tally.so/r/VwbNEw" };

describe("parsers on documented shapes", () => {
  it("subscriber from create 201, upsert 200, update 200", () => {
    expect(parseSubscriber(create201.response.body)).toMatchObject({
      id: 24,
      state: "active",
      fields: { last_name: "Lamarr" },
    });
    expect(parseSubscriber(upsert200.response.body)).toMatchObject({
      id: 26,
      state: "inactive",
      fields: {},
    });
    expect(parseSubscriber(update200.response.body)?.id).toBe(29);
  });
  it("warnings array", () => {
    expect(parseWarnings(createWarnings.response.body)).toHaveLength(1);
    expect(parseWarnings(create201.response.body)).toEqual([]);
  });
  it("bulk tag failures, including the null tag_id on 'Tag does not exist'", () => {
    const f = parseBulkTagFailures(bulkFailures.response.body);
    expect(f).toEqual([
      { errors: ["Subscriber does not exist"], tagId: 40, subscriberId: null },
      { errors: ["Tag does not exist"], tagId: null, subscriberId: 77 },
    ]);
  });
  it("account plan object", () => {
    expect(account.response.body.account.plan).toMatchObject({
      plan_type: "creator",
      on_trial: false,
    });
  });
});

describe("processor against replayed fixtures", () => {
  it("new subscriber with fields: one upsert, no PUT when Kit echoes the fields", async () => {
    const { api, calls } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/tags\//, tag201],
      [/^POST \/v4\/sequences\//, seq201],
      [/^POST \/v4\/forms\//, form201],
    ]);
    const r = await executePlan(
      api,
      plan({
        fields: [
          ["last_name", "Lamarr"],
          ["birthday", "Feb 17"],
        ],
        tagIds: [150],
        sequenceId: 119,
        formId: 36,
      }),
      opts,
    );
    expect(r.subscriberId).toBe(24);
    expect(calls).toEqual([
      "POST /v4/subscribers",
      "POST /v4/tags/150/subscribers/24",
      "POST /v4/sequences/119/subscribers/24",
      "POST /v4/forms/36/subscribers/24",
    ]);
  });

  it("existing subscriber whose upsert echoes no fields (probe P2 'ignored' outcome): PUT follows", async () => {
    const { api, calls } = replay([
      [/^POST \/v4\/subscribers$/, upsert200],
      [/^PUT \/v4\/subscribers\/26$/, update200],
    ]);
    await executePlan(api, plan({ fields: [["last_name", "Lamarr"]] }), opts);
    expect(calls).toEqual(["POST /v4/subscribers", "PUT /v4/subscribers/26"]);
  });

  it("already tagged (200) counts as success", async () => {
    const { api } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/tags\//, tag200],
    ]);
    await expect(
      executePlan(api, plan({ tagIds: [150] }), opts),
    ).resolves.toMatchObject({ subscriberId: 24 });
  });

  it("warnings on the upsert (probe P1 'schema' outcome) is MappingBroken, not green", async () => {
    const { api } = replay([[/^POST \/v4\/subscribers$/, createWarnings]]);
    await expect(
      executePlan(api, plan({ fields: [["no_such_key", "x"]] }), opts),
    ).rejects.toMatchObject({ cls: "MappingBroken" });
  });

  it("422 on the upsert with an unknown field key (probe P1 'error' outcome) is MappingBroken", async () => {
    const { api, calls } = replay([
      [/^POST \/v4\/subscribers$/, create422],
      [/^GET \/v4\/custom_fields/, listFields],
    ]);
    await expect(
      executePlan(api, plan({ fields: [["no_such_key", "x"]] }), opts),
    ).rejects.toMatchObject({
      cls: "MappingBroken",
      detail: "custom_field:no_such_key",
    });
    expect(calls[1]).toMatch(/^GET \/v4\/custom_fields\?per_page=1000/);
  });

  it("422 on the upsert when every field exists is Permanent (bad data such as the email)", async () => {
    const { api } = replay([
      [/^POST \/v4\/subscribers$/, create422],
      [/^GET \/v4\/custom_fields/, listFields],
    ]);
    await expect(
      executePlan(api, plan({ fields: [["last_name", "x"]] }), opts),
    ).rejects.toMatchObject({ cls: "Permanent" });
  });

  it("404 on a tag is MappingBroken", async () => {
    const { api } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/tags\//, tag404],
    ]);
    await expect(
      executePlan(api, plan({ tagIds: [999] }), opts),
    ).rejects.toMatchObject({ cls: "MappingBroken", detail: "tag:999" });
  });

  it("bulk tag 200 with failures is MappingBroken (F20)", async () => {
    const { api } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/bulk\/tags\/subscribers$/, bulkFailures],
    ]);
    await expect(
      executePlan(api, plan({ tagIds: [1, 2, 3, 4] }), opts),
    ).rejects.toMatchObject({ cls: "MappingBroken" });
  });

  it("422 on an archived form is MappingBroken", async () => {
    const { api } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/forms\//, form422],
    ]);
    await expect(
      executePlan(api, plan({ formId: 36 }), opts),
    ).rejects.toMatchObject({
      cls: "MappingBroken",
      detail: "form_unavailable:36",
    });
  });

  it("the form add always sends a referrer (schema marks it required)", async () => {
    const bodies: unknown[] = [];
    const api = new KitApi(async (method, path, body) => {
      bodies.push(body);
      return asResponse(
        method === "POST" && path === "/v4/subscribers" ? create201 : form201,
      );
    });
    await executePlan(api, plan({ formId: 36 }), opts);
    expect(bodies[1]).toEqual({ referrer: "https://tally.so/r/VwbNEw" });
  });

  it("resource lists follow the documented pagination shape", async () => {
    const { api } = replay([
      [/^GET \/v4\/tags/, listTags],
      [/^GET \/v4\/custom_fields/, listFields],
      [/^GET \/v4\/sequences/, listSeq],
      [/^GET \/v4\/forms/, listForms],
    ]);
    expect((await api.listAll("/v4/tags", "tags")).map((t) => t.name)).toEqual([
      "Tag B",
      "Tag A",
    ]);
    expect([...(await api.listCustomFieldKeys())]).toEqual(["last_name"]);
    expect((await api.listAll("/v4/sequences", "sequences"))[0]).toMatchObject({
      id: 1,
      active: true,
    });
    expect((await api.listAll("/v4/forms", "forms"))[0]).toMatchObject({
      id: 17,
      archived: false,
    });
  });

  it("KitError carries the class", () => {
    expect(new KitError("Retryable", "x", 500).cls).toBe("Retryable");
  });
});
