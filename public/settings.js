// The settings page: plain DOM, no framework. Every value from the API goes
// in through textContent, never as HTML.

const app = document.getElementById("app");
/** The Kit lists request, shared by every mapping editor until Refresh. */
let kitLists = null;
/** Signing secrets already fetched, by form id. */
const secrets = new Map();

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

const button = (text, onclick, className = "secondary") =>
  el("button", { type: "button", className, text, onclick });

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
    section("Kit account", [accountCard(me.account)]),
    section("Tally forms", [
      ...me.connections.map(connectionCard),
      newConnectionCard(),
    ]),
    section("Recent submissions", [submissionsTable(me)]),
  );
}

const section = (title, children) =>
  el("section", { className: "section" }, [
    el("h2", { text: title }),
    ...children,
  ]);

function accountCard(account) {
  const help = {
    needs_reauth: "Kit refused our access. Sign in with Kit again.",
    no_access:
      "Kit refused access, often because the plan lapsed. Restore it, then sign in with Kit again.",
  }[account.status];
  return el("div", { className: "card" }, [
    el("p", { className: "account-name", text: account.name || "Kit account" }),
    help &&
      el("p", {
        className: "banner-bad",
        text: `${help} Waiting submissions are sent once you do.`,
      }),
    help && el("a", { className: "button", href: "/login", text: "Sign in" }),
  ]);
}

// ----------------------------------------------------------------- adding a form

function newConnectionCard() {
  const name = el("input", {
    type: "text",
    className: "grow",
    placeholder: "Form name, e.g. Newsletter signup",
    maxLength: 80,
  });
  const message = el("span", { className: "muted" });
  const create = async () => {
    const res = await api("POST", "/api/connections", { name: name.value });
    if (res.status !== 201) {
      message.textContent = "Could not add the form. Try again.";
      return;
    }
    secrets.set(res.body.id, res.body.signing_secret);
    await load();
    document.getElementById(`form-${res.body.id}`)?.scrollIntoView();
  };
  return el("div", { className: "card" }, [
    el("h3", { text: "Add a Tally form" }),
    el("p", {
      className: "muted",
      text: "Give it a name you will recognise. You get a webhook URL and a signing secret to paste into Tally.",
    }),
    el("div", { className: "row" }, [
      name,
      button("Add form", create, ""),
      message,
    ]),
  ]);
}

// ----------------------------------------------------------------- one form

function connectionCard(connection) {
  return el("div", { className: "card", id: `form-${connection.id}` }, [
    nameHeading(connection),
    webhookBlock(connection),
    mappingBlock(connection),
  ]);
}

/** The form's name, with a Rename control. */
function nameHeading(connection) {
  const heading = el("div", { className: "row card-title" });
  const show = () =>
    heading.replaceChildren(
      el("h3", { text: connection.name }),
      button("Rename", edit),
    );
  const edit = () => {
    const input = el("input", {
      type: "text",
      className: "grow",
      value: connection.name,
      maxLength: 80,
    });
    const message = el("span", { className: "muted" });
    const save = async () => {
      const res = await api("PATCH", `/api/connections/${connection.id}`, {
        name: input.value,
      });
      if (res.status === 200) {
        connection.name = res.body.name;
        return show();
      }
      message.textContent =
        res.status === 400
          ? "Not saved. Enter a name."
          : "Not saved. Try again.";
    };
    heading.replaceChildren(
      input,
      button("Save", save, ""),
      button("Cancel", show),
      message,
    );
    input.focus();
  };
  show();
  return heading;
}

/** Step 1: the webhook URL and signing secret to paste into Tally. */
function webhookBlock(connection) {
  const url = connection.webhook_url;
  return el("div", { className: "block" }, [
    el("h4", { text: "1. Connect Tally" }),
    el("p", {
      className: "muted",
      text: "Paste both into Tally > Integrations > Webhooks.",
    }),
    row(
      "Webhook URL",
      el("code", { text: url }),
      copyButton(() => url),
    ),
    secretRow(connection.id),
  ]);
}

function secretRow(id) {
  const masked = "••••••••••••••••";
  const shown = el("code", { text: masked });
  const secret = async () => {
    if (!secrets.has(id)) {
      const res = await api("GET", `/api/connections/${id}/secret`);
      if (!res.body.signing_secret) throw new Error("no secret");
      secrets.set(id, res.body.signing_secret);
    }
    return secrets.get(id);
  };
  const toggle = button("Show", async () => {
    const hide = toggle.textContent === "Hide";
    shown.textContent = hide ? masked : await secret().catch(() => "?");
    toggle.textContent = hide ? "Show" : "Hide";
  });
  return row("Signing secret", shown, toggle, copyButton(secret));
}

/**
 * A Copy button. `text` may be async (the secret is fetched on first use);
 * a ClipboardItem takes the pending text, so the copy stays inside the click.
 */
function copyButton(text) {
  const copy = button("Copy", async () => {
    const blob = Promise.resolve(text()).then(
      (value) => new Blob([value], { type: "text/plain" }),
    );
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": blob }),
      ]);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Could not copy";
    }
    setTimeout(() => (copy.textContent = "Copy"), 2000);
  });
  return copy;
}

// ----------------------------------------------------------------- the mapping

/** Step 2: the mapping editor, open by default until a mapping is saved. */
function mappingBlock(connection) {
  const block = el("div", { className: "block" }, [
    el("h4", { text: "2. Map Tally answers to Kit" }),
  ]);
  if (!connection.fields.length) {
    block.append(
      el("p", {
        className: "notice",
        text: "Send one test submission from Tally, then reload to map its questions.",
      }),
      button("Reload", load),
    );
    return block;
  }
  const editor = el("div");
  const status = el("p", {
    className: connection.mapping ? "muted" : "notice",
    text: connection.mapping
      ? "Mapping saved. Submissions go to Kit."
      : "No mapping yet. Submissions wait here until you save one.",
  });
  const toggle = button("Edit mapping", () => {
    const open = editor.childElementCount > 0;
    if (open) editor.replaceChildren();
    else openEditor(connection, editor, connection.mapping ?? {});
    toggle.textContent = open ? "Edit mapping" : "Hide mapping";
  });
  block.append(status, toggle, editor);
  if (!connection.mapping) toggle.click();
  return block;
}

/** Tags, custom fields, sequences and forms from Kit, fetched once per page. */
function kitResources(fresh = false) {
  if (fresh || !kitLists) {
    const request = api("GET", "/api/kit/resources").then((res) => {
      if (res.status !== 200) throw new Error("Kit unavailable");
      return res.body;
    });
    request.catch(() => kitLists === request && (kitLists = null));
    kitLists = request;
  }
  return kitLists;
}

async function openEditor(connection, host, mapping, fresh = false) {
  const loading = el("p", {
    className: "muted",
    text: "Loading your Kit tags and fields...",
  });
  host.replaceChildren(loading);
  try {
    const kit = await kitResources(fresh);
    // Closed (Hide mapping) while loading: leave it closed.
    if (host.contains(loading))
      host.replaceChildren(mappingEditor(connection, kit, mapping, host));
  } catch {
    if (!host.contains(loading)) return;
    host.replaceChildren(
      el("p", {
        className: "banner-bad",
        text: "Could not reach Kit. Try again in a minute.",
      }),
      button("Try again", () => openEditor(connection, host, mapping, true)),
    );
  }
}

function mappingEditor(connection, kit, mapping, host) {
  const fields = connection.fields;
  const tags = kit.tags.map((t) => [t.id, t.name]);
  const inputs = {
    ...personInputs(fields, mapping),
    fields: customFieldInputs(fields, mapping, kit),
    optionTags: optionTagInputs(fields, mapping, tags),
    hiddenRules: hiddenRuleInputs(fields, mapping, tags),
    ...kitTargetInputs(mapping, kit, tags),
  };
  const refresh = () =>
    openEditor(connection, host, collect(inputs, true), true);
  const message = el("span", { className: "muted" });
  const save = () => saveMapping(connection, inputs, message);
  return el("div", { className: "editor" }, [
    el("div", { className: "row" }, [
      el("span", {
        className: "muted",
        text: "Pick where each answer goes in your Kit account.",
      }),
      button("Refresh Kit lists", refresh),
    ]),
    ...emptyKitHints(kit, refresh),
    ...Object.values(inputs).flatMap((input) => input.rows),
    el("div", { className: "row" }, [
      button("Save mapping", save, ""),
      message,
    ]),
  ]);
}

/** Kit tags and custom fields must exist in Kit before they can be picked. */
function emptyKitHints(kit, refresh) {
  const hint = (text) =>
    el("p", { className: "notice row" }, [
      el("span", { text }),
      button("Refresh", refresh),
    ]);
  return [
    !kit.tags.length &&
      hint(
        "Your Kit account has no tags yet. Create them in Kit under Subscribers > All Tags > +, then press Refresh.",
      ),
    !kit.customFields.length &&
      hint(
        "Your Kit account has no custom fields yet. In Kit, open any subscriber > Custom Fields > Add Custom Field, then press Refresh.",
      ),
  ].filter(Boolean);
}

/** The mapping as the inputs show it now. A draft keeps half-filled rules. */
const collect = (inputs, draft = false) =>
  Object.fromEntries(
    Object.entries(inputs).map(([name, input]) => [name, input.value(draft)]),
  );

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
      rows: [
        el("h5", { text: "Who to subscribe" }),
        row("Email (required)", email),
      ],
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
      el("h5", { text: "Answers to Kit custom fields" }),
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
      pairs.length && el("h5", { text: "Choices to Kit tags" }),
      ...pairs.map(([, , input, label]) => row(label, input)),
    ].filter(Boolean),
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
    rows: [
      rules.length && el("h5", { text: "Hidden fields to Kit tags" }),
      ...rules.map((r) => row(`If ${r.label} equals`, r.equals, r.tag)),
    ].filter(Boolean),
    value: (draft) =>
      rules
        .filter((r) => r.equals.value && (draft || r.tag.value))
        .map((r) => ({
          sourceKey: r.key,
          equals: r.equals.value,
          tagId: Number(r.tag.value),
        })),
  };
}

function kitTargetInputs(mapping, kit, tags) {
  const always = select(tags, mapping.alwaysTagId, "(no tag)");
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
    alwaysTagId: {
      rows: [
        el("h5", { text: "Every subscriber" }),
        row("Always add tag", always),
      ],
      value: () => id(always),
    },
    sequenceId: {
      rows: [row("Add to sequence", sequence)],
      value: () => id(sequence),
    },
    formId: { rows: [row("Add to Kit form", form)], value: () => id(form) },
  };
}

async function saveMapping(connection, inputs, message) {
  message.textContent = "Saving...";
  const res = await api(
    "PUT",
    `/api/connections/${connection.id}/mapping`,
    collect(inputs),
  );
  if (res.status !== 200) {
    message.textContent = `Not saved: ${res.body.error ?? res.status}`;
    return;
  }
  message.textContent = `Saved. ${res.body.retried} waiting submissions sent again.`;
  setTimeout(load, 800);
}

// ----------------------------------------------------------------- submissions

const STATUS_LABELS = {
  done: "Done",
  pending: "Sending",
  parked: "Needs you",
  failed: "Failed",
};

const REASONS = {
  no_mapping: "Waiting for a mapping",
  needs_reauth: "Waiting for you to sign in with Kit again",
  no_access: "Kit refused access. Check your Kit plan, then sign in again",
  no_consent: "Not subscribed: the consent box was not ticked",
  missing_email: "No email address in this submission",
  invalid_email: "The email address is not valid",
  unreadable: "This submission could not be read",
};

/** A readable reason. Kit's own refusals are free text and shown as they are. */
function reasonText(status, reason) {
  if (!reason) return "";
  if (REASONS[reason]) return REASONS[reason];
  return status === "parked" ? `Kit refused it: ${reason}` : reason;
}

function submissionsTable(me) {
  if (!me.recent.length)
    return el("p", { className: "muted", text: "No submissions yet." });
  const names = new Map(me.connections.map((c) => [c.id, c.name]));
  const header = ["Received", "Form", "Status", "Detail", ""];
  const rows = me.recent.map((s) =>
    el("tr", {}, [
      el("td", { text: new Date(s.received_at).toLocaleString() }),
      el("td", { text: names.get(s.connection_id) ?? "(deleted form)" }),
      el("td", {}, [
        el("span", {
          className: `status status-${s.status}`,
          text: STATUS_LABELS[s.status] ?? s.status,
        }),
      ]),
      el("td", { text: reasonText(s.status, s.reason), title: s.reason ?? "" }),
      el("td", {}, [s.status !== "done" && retryButton(s)]),
    ]),
  );
  return el("div", { className: "card table-card" }, [
    el("table", {}, [
      el(
        "tr",
        {},
        header.map((h) => el("th", { text: h })),
      ),
      ...rows,
    ]),
  ]);
}

function retryButton(submission) {
  const path = `/api/connections/${encodeURIComponent(submission.connection_id)}/submissions/${encodeURIComponent(submission.submission_id)}/retry`;
  return button("Retry", () => api("POST", path).then(load));
}

load();
