/**
 * Contract tests: Kit's documented responses (tests/fixtures/kit, synthetic
 * until recorded live) are replayed through the app's response check and its
 * Kit write steps, which must read and classify each one correctly.
 */
import { describe, expect, it } from "vitest";
import bulkFailures from "../fixtures/kit/bulk-tag-failures-200.json";
import create201 from "../fixtures/kit/subscriber-create-201.json";
import create422 from "../fixtures/kit/subscriber-create-422.json";
import createWarnings from "../fixtures/kit/subscriber-create-warnings.json";
import error429 from "../fixtures/kit/error-429.json";
import form201 from "../fixtures/kit/form-add-201.json";
import form422 from "../fixtures/kit/form-add-422-archived.json";
import listTags from "../fixtures/kit/list-tags.json";
import seq201 from "../fixtures/kit/sequence-add-201.json";
import update200 from "../fixtures/kit/subscriber-update-200.json";
import upsert200 from "../fixtures/kit/subscriber-upsert-existing-200.json";
import { writeToKit } from "../../src/deliver";
import { check, listAll, type KitCall } from "../../src/kit";
import type { WritePlan } from "../../src/mapping";

type Fixture = { response: { status: number; body?: unknown } };

/** A KitCall that answers from fixtures by route, through the app's own check(). */
function replay(routes: Array<[RegExp, Fixture]>) {
  const calls: Array<{ call: string; body: unknown }> = [];
  const kit: KitCall = async (method, path, body) => {
    const call = `${method} ${path}`;
    calls.push({ call, body });
    const hit = routes.find(([re]) => re.test(call));
    if (!hit) throw new Error(`no fixture for ${call}`);
    return check(call, hit[1].response.status, hit[1].response.body ?? null);
  };
  return { kit, calls };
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
const referrer = "https://tally.so/r/VwbNEw";

describe("check() on documented answers", () => {
  it("2xx bodies pass through", () => {
    expect(check("POST /v4/subscribers", 201, create201.response.body)).toBe(
      create201.response.body,
    );
  });

  it("429 is rate_limited, 5xx is retry, 4xx is park, warnings are park", () => {
    const problem = (status: number, body: unknown = null) => {
      try {
        check("X", status, body);
        return "ok";
      } catch (e) {
        return (e as { problem: string }).problem;
      }
    };
    expect(problem(error429.response.status)).toBe("rate_limited");
    expect(problem(503)).toBe("retry");
    expect(problem(create422.response.status, create422.response.body)).toBe(
      "park",
    );
    expect(problem(404)).toBe("park");
    expect(problem(201, createWarnings.response.body)).toBe("park");
  });
});

describe("writeToKit against replayed fixtures", () => {
  it("upsert, fields, tags, sequence and form, in that order, with the subscriber id", async () => {
    const { kit, calls } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^PUT \/v4\/subscribers\/24$/, update200],
      [
        /^POST \/v4\/bulk\/tags\/subscribers$/,
        { response: { status: 200, body: { subscribers: [], failures: [] } } },
      ],
      [/^POST \/v4\/sequences\//, seq201],
      [/^POST \/v4\/forms\//, form201],
    ]);
    await writeToKit(
      kit,
      plan({
        fields: [["last_name", "Lamarr"]],
        tagIds: [150],
        sequenceId: 119,
        formId: 36,
      }),
      referrer,
    );
    expect(calls.map((c) => c.call)).toEqual([
      "POST /v4/subscribers",
      "PUT /v4/subscribers/24",
      "POST /v4/bulk/tags/subscribers",
      "POST /v4/sequences/119/subscribers/24",
      "POST /v4/forms/36/subscribers/24",
    ]);
    expect(calls[1]!.body).toEqual({
      email_address: "alice@example.com",
      first_name: "Alice",
      fields: { last_name: "Lamarr" },
    });
    expect(calls[2]!.body).toEqual({
      taggings: [{ tag_id: 150, subscriber_id: 24 }],
    });
    expect(calls[4]!.body).toEqual({ referrer }); // the schema marks it required
  });

  it("an existing subscriber (upsert 200) is written the same way", async () => {
    const { kit, calls } = replay([
      [/^POST \/v4\/subscribers$/, upsert200],
      [/^PUT \/v4\/subscribers\/26$/, update200],
    ]);
    await writeToKit(
      kit,
      plan({ fields: [["last_name", "Lamarr"]] }),
      referrer,
    );
    expect(calls.map((c) => c.call)).toEqual([
      "POST /v4/subscribers",
      "PUT /v4/subscribers/26",
    ]);
  });

  it("a bulk tag 200 that lists a failure parks, never passes", async () => {
    const { kit } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/bulk\/tags\/subscribers$/, bulkFailures],
    ]);
    await expect(
      writeToKit(kit, plan({ tagIds: [1, 2] }), referrer),
    ).rejects.toMatchObject({
      problem: "park",
    });
  });

  it("an archived form (422) parks", async () => {
    const { kit } = replay([
      [/^POST \/v4\/subscribers$/, create201],
      [/^POST \/v4\/forms\//, form422],
    ]);
    await expect(
      writeToKit(kit, plan({ formId: 36 }), referrer),
    ).rejects.toMatchObject({
      problem: "park",
    });
  });

  it("an unknown custom field parks, whether Kit answers with warnings or a 422", async () => {
    for (const fixture of [createWarnings, create422]) {
      const { kit } = replay([
        [/^POST \/v4\/subscribers$/, create201],
        [/^PUT \/v4\/subscribers\/24$/, fixture],
      ]);
      await expect(
        writeToKit(kit, plan({ fields: [["no_such_key", "x"]] }), referrer),
      ).rejects.toMatchObject({ problem: "park" });
    }
  });
});

describe("listAll", () => {
  it("reads the documented list shape", async () => {
    const { kit } = replay([[/^GET \/v4\/tags/, listTags]]);
    expect((await listAll(kit, "/v4/tags", "tags")).map((t) => t.name)).toEqual(
      ["Tag B", "Tag A"],
    );
  });
});
