// The settings page: plain DOM, no framework. Every value from the API goes
// in through textContent, never as HTML.

const app = document.getElementById("app");
let kitResources = null;

/** Creates an element. `props` are set as properties (text via textContent). */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === "text") node.textContent = value;
    else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else node[name] = value;
  }
  node.append(...children.filter(Boolean));
  return node;
}

/** A labelled row of controls. */
const row = (label, ...controls) =>
  el("div", { className: "row" }, [el("label", { text: label }), ...controls]);

/** A <select> with an empty first choice. `choices` are [value, label] pairs. */
function select(choices, current, empty = "(none)") {
  const options = [["", empty], ...choices].map(([value, label]) =>
    el("option", {
      value: String(value),
      text: label,
      selected: String(value) === String(current ?? ""),
    }),
  );
  return el("select", {}, options);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function load() {
  const res = await api("GET", "/api/me");
  if (res.status === 401) return showSignIn();
  render(res.body);
}

function showSignIn() {
  app.replaceChildren(
    el("p", {
      text: "Tally to Kit turns every Tally form submission into a Kit subscriber, with tags and custom fields.",
    }),
    el("a", { className: "button", href: "/login", text: "Sign in with Kit" }),
  );
}

function render(me) {
  app.replaceChildren(
    accountCard(me.account),
    el("h2", { text: "Tally forms" }),
    ...me.connections.map(connectionCard),
    newConnectionCard(),
    el("h2", { text: "Recent submissions" }),
    submissionsTable(me),
  );
}

function accountCard(account) {
  const help = {
    needs_reauth: "Kit refused our access. Sign in with Kit again.",
    no_access:
      "Kit refused access, often because the plan lapsed. Restore it, then sign in with Kit again.",
  }[account.status];
  return el("div", { className: "card" }, [
    el("h2", { text: account.name || "Kit account" }),
    help &&
      el("p", {
        className: "banner-bad",
        text: `${help} Waiting submissions are sent once you do.`,
      }),
    help && el("a", { className: "button", href: "/login", text: "Sign in" }),
  ]);
}

function newConnectionCard() {
  const name = el("input", { type: "text", placeholder: "Form name" });
  const create = async () => {
    const res = await api("POST", "/api/connections", { name: name.value });
    if (res.status !== 201) return alert("Could not add the form.");
    alert(
      `Paste into Tally > Integrations > Webhooks:\n\nEndpoint URL:\n${res.body.webhook_url}\n\nSigning secret:\n${res.body.signing_secret}`,
    );
    load();
  };
  return el("div", { className: "card" }, [
    el("h3", { text: "Add a Tally form" }),
    el("div", { className: "row" }, [
      name,
      el("button", { text: "Create webhook", onclick: create }),
    ]),
  ]);
}

function connectionCard(connection) {
  const secret = el("code", { text: "hidden" });
  const showSecret = async () => {
    const res = await api("GET", `/api/connections/${connection.id}/secret`);
    secret.textContent = res.body.signing_secret ?? "?";
  };
  const editor = el("div");
  const label = connection.mapping ? "Edit mapping" : "Set up mapping";
  return el("div", { className: "card" }, [
    el("h3", { text: connection.name }),
    row("Webhook URL", el("code", { text: connection.webhook_url })),
    row(
      "Signing secret",
      secret,
      el("button", {
        className: "secondary",
        text: "Show",
        onclick: showSecret,
      }),
    ),
    el("button", {
      text: label,
      onclick: () => openEditor(connection, editor),
    }),
    editor,
  ]);
}

function submissionsTable(me) {
  const names = new Map(me.connections.map((c) => [c.id, c.name]));
  const header = ["Received", "Form", "Status", "Detail", ""];
  const rows = me.recent.map((s) =>
    el("tr", {}, [
      el("td", { text: new Date(s.received_at).toLocaleString() }),
      el("td", { text: names.get(s.connection_id) ?? "(deleted form)" }),
      el("td", { className: `status-${s.status}`, text: s.status }),
      el("td", { className: "mono", text: s.reason ?? "" }),
      el("td", {}, [s.status !== "done" && retryButton(s)]),
    ]),
  );
  return el("table", {}, [
    el(
      "tr",
      {},
      header.map((h) => el("th", { text: h })),
    ),
    ...rows,
  ]);
}

function retryButton(submission) {
  const path = `/api/connections/${encodeURIComponent(submission.connection_id)}/submissions/${encodeURIComponent(submission.submission_id)}/retry`;
  return el("button", {
    className: "secondary",
    text: "Retry",
    onclick: () => api("POST", path).then(load),
  });
}

async function openEditor(connection, host) {
  if (!connection.fields.length) {
    host.textContent =
      "No submission yet. Send one test submission through your Tally form, then reload this page.";
    return;
  }
  host.textContent = "Loading your Kit tags and fields...";
  if (!kitResources) {
    const res = await api("GET", "/api/kit/resources");
    if (res.status !== 200) {
      host.textContent = "Could not reach Kit. Try again in a minute.";
      return;
    }
    kitResources = res.body;
  }
  host.replaceChildren(mappingEditor(connection, kitResources));
}

function mappingEditor(connection, kit) {
  const mapping = connection.mapping ?? {};
  const fields = connection.fields;
  const tags = kit.tags.map((t) => [t.id, t.name]);
  const inputs = {
    ...personInputs(fields, mapping),
    fields: customFieldInputs(fields, mapping, kit),
    optionTags: optionTagInputs(fields, mapping, tags),
    hiddenRules: hiddenRuleInputs(fields, mapping, tags),
    ...kitTargetInputs(mapping, kit, tags),
  };
  const message = el("p", { className: "muted" });
  const save = () => saveMapping(connection, inputs, message);
  return el("div", {}, [
    ...Object.values(inputs).flatMap((input) => input.rows),
    el("div", { className: "row" }, [
      el("button", { text: "Save mapping", onclick: save }),
      message,
    ]),
  ]);
}

/** Each input builder returns { rows: [elements], value: () => mapping part }. */
function personInputs(fields, mapping) {
  const choices = fields.map((f) => [f.key, `${f.label} (${f.type})`]);
  const email = select(
    choices,
    mapping.emailFieldKey,
    "(pick the email field)",
  );
  const firstName = select(choices, mapping.firstNameFieldKey);
  const consent = select(choices, mapping.consentFieldKey);
  return {
    emailFieldKey: {
      rows: [row("Email (required)", email)],
      value: () => email.value,
    },
    firstNameFieldKey: {
      rows: [row("First name", firstName)],
      value: () => firstName.value || null,
    },
    consentFieldKey: {
      rows: [row("Only subscribe when ticked", consent)],
      value: () => consent.value || null,
    },
  };
}

function customFieldInputs(fields, mapping, kit) {
  const choices = kit.customFields.map((f) => [f.key, f.label]);
  const pairs = fields.map((f) => {
    const current = mapping.fields?.find((r) => r.sourceKey === f.key);
    return [f.key, select(choices, current?.kitFieldKey), f.label];
  });
  return {
    rows: [
      el("h3", { text: "Answers to Kit custom fields" }),
      ...pairs.map(([, input, label]) => row(label, input)),
    ],
    value: () =>
      pairs
        .filter(([, input]) => input.value)
        .map(([sourceKey, input]) => ({ sourceKey, kitFieldKey: input.value })),
  };
}

function optionTagInputs(fields, mapping, tags) {
  const pairs = fields.flatMap((f) =>
    (f.options ?? []).map((o) => {
      const current = mapping.optionTags?.find(
        (r) => r.sourceKey === f.key && r.optionId === o.id,
      );
      return [
        f.key,
        o.id,
        select(tags, current?.tagId),
        `${f.label}: ${o.text}`,
      ];
    }),
  );
  return {
    rows: [
      el("h3", { text: "Choices to Kit tags" }),
      ...pairs.map(([, , input, label]) => row(label, input)),
    ],
    value: () =>
      pairs
        .filter(([, , input]) => input.value)
        .map(([sourceKey, optionId, input]) => ({
          sourceKey,
          optionId,
          tagId: Number(input.value),
        })),
  };
}

function hiddenRuleInputs(fields, mapping, tags) {
  const rules = fields
    .filter((f) => f.type === "HIDDEN_FIELDS")
    .map((f) => {
      const current = mapping.hiddenRules?.find((r) => r.sourceKey === f.key);
      const equals = el("input", {
        type: "text",
        value: current?.equals ?? "",
      });
      return {
        key: f.key,
        label: f.label,
        equals,
        tag: select(tags, current?.tagId),
      };
    });
  return {
    rows: rules.map((r) => row(`If ${r.label} equals`, r.equals, r.tag)),
    value: () =>
      rules
        .filter((r) => r.equals.value && r.tag.value)
        .map((r) => ({
          sourceKey: r.key,
          equals: r.equals.value,
          tagId: Number(r.tag.value),
        })),
  };
}

function kitTargetInputs(mapping, kit, tags) {
  const always = select(tags, mapping.alwaysTagIds?.[0], "(no tag)");
  const sequence = select(
    kit.sequences.map((s) => [s.id, s.name]),
    mapping.sequenceId,
  );
  const form = select(
    kit.forms.filter((f) => !f.archived).map((f) => [f.id, f.name]),
    mapping.formId,
  );
  const id = (input) => (input.value ? Number(input.value) : null);
  return {
    alwaysTagIds: {
      rows: [row("Always add tag", always)],
      value: () => (always.value ? [Number(always.value)] : []),
    },
    sequenceId: {
      rows: [row("Add to sequence", sequence)],
      value: () => id(sequence),
    },
    formId: { rows: [row("Add to Kit form", form)], value: () => id(form) },
  };
}

async function saveMapping(connection, inputs, message) {
  const mapping = Object.fromEntries(
    Object.entries(inputs).map(([name, input]) => [name, input.value()]),
  );
  message.textContent = "Saving...";
  const res = await api(
    "PUT",
    `/api/connections/${connection.id}/mapping`,
    mapping,
  );
  if (res.status !== 200) {
    message.textContent = `Not saved: ${res.body.error ?? res.status}`;
    return;
  }
  message.textContent = `Saved. ${res.body.retried} waiting submissions sent again.`;
  setTimeout(load, 800);
}

load();
