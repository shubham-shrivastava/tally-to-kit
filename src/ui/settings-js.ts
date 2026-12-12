/**
 * The settings page script, served from /settings.js (CSP: script-src 'self').
 * Plain DOM, no framework; every piece of data goes in through textContent.
 */
export const SETTINGS_JS = String.raw`
"use strict";
(function () {
  var app = document.getElementById("app");
  var state = { me: null, resources: null, fields: {} };

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else if (k.indexOf("on") === 0) n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) n.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }

  function api(method, path, body) {
    return fetch(path, {
      method: method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin"
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; });
    });
  }

  function select(options, value, placeholder) {
    var s = el("select");
    s.appendChild(el("option", { value: "", text: placeholder || "(none)" }));
    options.forEach(function (o) {
      var opt = el("option", { value: String(o.value), text: o.label });
      if (String(o.value) === String(value == null ? "" : value)) opt.selected = true;
      s.appendChild(opt);
    });
    return s;
  }

  function load() {
    return api("GET", "/api/me").then(function (r) {
      if (r.status === 401) { window.location.href = "/login"; return; }
      state.me = r.body;
      render();
    });
  }

  function render() {
    var me = state.me;
    app.textContent = "";
    var a = me.account;
    var acct = el("div", { class: "card" }, [
      el("h2", { text: "Kit account" }),
      el("div", { text: (a.name || "Kit account") + " (id " + a.id + ")" }),
      el("div", { class: "muted", text: "Plan: " + (a.plan_type || "unknown") + (a.on_trial ? ", on trial until " + (a.trial_lapse_date || "?") : "") }),
      el("div", { class: "muted", text: "Kit webhooks for deleted tags, fields and sequences: " + (a.kit_webhooks ? "on" : "off (checked when you save a mapping)") })
    ]);
    if (a.status !== "active") acct.appendChild(el("p", { class: "banner-bad", text: "Status: " + a.status + ". Submissions are kept and will be delivered after you " + (a.status === "plan_lapsed" ? "restore a Kit plan that includes apps." : "sign in with Kit again.") }));
    acct.appendChild(el("p", {}, [el("button", { class: "danger", text: "Disconnect from Kit", onclick: disconnect })]));
    app.appendChild(acct);

    app.appendChild(el("h2", { text: "Tally forms" }));
    me.connections.forEach(function (c) { app.appendChild(renderConnection(c)); });
    var name = el("input", { type: "text", placeholder: "Form name, e.g. Newsletter signup" });
    app.appendChild(el("div", { class: "card" }, [
      el("h3", { text: "Add a Tally form" }),
      el("div", { class: "row" }, [name, el("button", { text: "Create webhook", onclick: function () { createConnection(name.value); } })])
    ]));

    app.appendChild(el("h2", { text: "Recent submissions" }));
    var table = el("table", {}, [el("tr", {}, ["Received", "Form", "Status", "Detail", ""].map(function (h) { return el("th", { text: h }); }))]);
    me.recent.forEach(function (r) {
      var conn = me.connections.filter(function (c) { return c.id === r.connection_id; })[0];
      var retry = (r.status === "parked" || r.status === "failed") ? el("button", { class: "secondary", text: "Retry", onclick: function () { retryRow(r.connection_id, r.submission_id); } }) : null;
      table.appendChild(el("tr", {}, [
        el("td", { text: new Date(r.received_at).toLocaleString() }),
        el("td", { text: conn ? conn.name : "(deleted form)" }),
        el("td", { class: "status-" + r.status, text: r.status }),
        el("td", { class: "mono", text: r.park_reason || r.outcome || (r.attempts ? r.attempts + " attempts" : "") }),
        el("td", {}, [retry])
      ]));
    });
    if (!me.recent.length) table.appendChild(el("tr", {}, [el("td", { colspan: "5", class: "muted", text: "No submissions yet." })]));
    app.appendChild(table);
  }

  function renderConnection(c) {
    var card = el("div", { class: "card" });
    card.appendChild(el("h3", { text: c.name }));
    if (c.status === "mapping_broken") card.appendChild(el("p", { class: "banner-bad", text: "Mapping broken: " + (c.status_reason || "a mapped Kit resource is gone") + ". Fix the mapping and save; parked submissions are retried." }));
    card.appendChild(el("div", {}, [el("span", { class: "muted", text: "Webhook URL (Tally > Integrations > Webhooks): " }), el("code", { text: c.webhook_url })]));
    var secretBox = el("code", { text: "hidden" });
    card.appendChild(el("div", { class: "row" }, [
      el("span", { class: "muted", text: "Signing secret:" }), secretBox,
      el("button", { class: "secondary", text: "Show", onclick: function () { api("GET", "/api/connections/" + c.id + "/secret").then(function (r) { secretBox.textContent = r.body.signing_secret || "?"; }); } })
    ]));
    var editorHost = el("div");
    card.appendChild(el("div", { class: "row" }, [
      el("button", { text: c.mapping ? "Edit mapping (v" + c.mapping.version + ")" : "Set up mapping", onclick: function () { openEditor(c, editorHost); } }),
      el("button", { class: "secondary", text: "Remove form", onclick: function () { if (confirm("Stop accepting submissions for this form?")) api("DELETE", "/api/connections/" + c.id).then(load); } })
    ]));
    card.appendChild(editorHost);
    return card;
  }

  function openEditor(c, host) {
    host.textContent = "Loading fields and Kit resources...";
    Promise.all([api("GET", "/api/connections/" + c.id + "/fields"), state.resources ? Promise.resolve({ status: 200, body: state.resources }) : api("GET", "/api/kit/resources")]).then(function (rs) {
      if (rs[1].status !== 200) { host.textContent = "Could not load your Kit tags and fields. Try again in a minute."; return; }
      state.resources = rs[1].body;
      var fields = rs[0].body.fields || [];
      if (!fields.length) { host.textContent = "No submission yet. Send one test submission through your Tally form, then reload this page to map its fields."; return; }
      host.textContent = "";
      host.appendChild(buildEditor(c, fields, state.resources));
    });
  }

  function buildEditor(c, fields, res) {
    var m = c.mapping || { emailFieldKey: "", firstNameFieldKey: null, fields: [], optionTags: [], hiddenRules: [], alwaysTagIds: [], sequenceId: null, formId: null, consentFieldKey: null, optIn: "active" };
    var form = el("div");
    var fieldOpts = fields.filter(function (f) { return f.supported; }).map(function (f) { return { value: f.key, label: f.label + " (" + f.type + ")" }; });
    var tagOpts = res.tags.map(function (t) { return { value: t.id, label: t.name }; });
    var cfOpts = res.customFields.map(function (f) { return { value: f.key, label: f.label + " (" + f.key + ")" }; });

    var emailSel = select(fieldOpts, m.emailFieldKey, "(pick the email field)");
    var nameSel = select(fieldOpts, m.firstNameFieldKey);
    var consentSel = select(fieldOpts, m.consentFieldKey);
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Email (required)" }), emailSel]));
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "First name" }), nameSel]));
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Only subscribe when ticked" }), consentSel]));

    form.appendChild(el("h3", { text: "Answers to Kit custom fields" }));
    var fieldSels = [];
    fields.forEach(function (f) {
      if (!f.supported) { form.appendChild(el("div", { class: "row muted", text: f.label + " (" + f.type + "): not supported yet" })); return; }
      var cur = m.fields.filter(function (r) { return r.sourceKey === f.key; })[0];
      var s = select(cfOpts, cur ? cur.kitFieldKey : "");
      fieldSels.push({ key: f.key, sel: s });
      form.appendChild(el("div", { class: "row" }, [el("label", { text: f.label }), s]));
    });

    form.appendChild(el("h3", { text: "Choices to Kit tags" }));
    var optSels = [];
    fields.filter(function (f) { return f.choice && f.options; }).forEach(function (f) {
      f.options.forEach(function (o) {
        var cur = m.optionTags.filter(function (r) { return r.sourceKey === f.key && r.optionId === o.id; })[0];
        var s = select(tagOpts, cur ? cur.tagId : "");
        optSels.push({ key: f.key, optionId: o.id, sel: s });
        form.appendChild(el("div", { class: "row" }, [el("label", { text: f.label + ": " + o.text }), s]));
      });
    });

    var hiddenRows = [];
    var hidden = fields.filter(function (f) { return f.type === "HIDDEN_FIELDS"; });
    if (hidden.length) form.appendChild(el("h3", { text: "Hidden field rules" }));
    hidden.forEach(function (f) {
      var cur = m.hiddenRules.filter(function (r) { return r.sourceKey === f.key; })[0];
      var val = el("input", { type: "text", value: cur ? cur.equals : "", placeholder: "value" });
      var s = select(tagOpts, cur ? cur.tagId : "");
      hiddenRows.push({ key: f.key, val: val, sel: s });
      form.appendChild(el("div", { class: "row" }, [el("label", { text: "If " + f.label + " equals" }), val, el("span", { text: "add tag" }), s]));
    });

    form.appendChild(el("h3", { text: "Always" }));
    var alwaysSel = select(tagOpts, m.alwaysTagIds[0], "(no tag)");
    var seqSel = select(res.sequences.map(function (s) { return { value: s.id, label: s.name + (s.active === false ? " (inactive)" : "") }; }), m.sequenceId);
    var formSel = select(res.forms.filter(function (f) { return !f.archived; }).map(function (f) { return { value: f.id, label: f.name }; }), m.formId);
    var optInSel = select([{ value: "active", label: "Add as active subscribers" }, { value: "double_opt_in_form", label: "Double opt-in through the Kit form" }], m.optIn, "(choose)");
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Always add tag" }), alwaysSel]));
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Add to sequence" }), seqSel]));
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Add to Kit form" }), formSel]));
    form.appendChild(el("div", { class: "row" }, [el("label", { text: "Opt-in" }), optInSel]));

    var msg = el("p", { class: "muted" });
    form.appendChild(el("div", { class: "row" }, [el("button", { text: "Save mapping", onclick: save }), msg]));
    return form;

    function num(v) { return v ? Number(v) : null; }
    function save() {
      var body = {
        emailFieldKey: emailSel.value,
        firstNameFieldKey: nameSel.value || null,
        consentFieldKey: consentSel.value || null,
        fields: fieldSels.filter(function (x) { return x.sel.value; }).map(function (x) { return { sourceKey: x.key, kitFieldKey: x.sel.value }; }),
        optionTags: optSels.filter(function (x) { return x.sel.value; }).map(function (x) { return { sourceKey: x.key, optionId: x.optionId, tagId: Number(x.sel.value) }; }),
        hiddenRules: hiddenRows.filter(function (x) { return x.sel.value && x.val.value; }).map(function (x) { return { sourceKey: x.key, equals: x.val.value, tagId: Number(x.sel.value) }; }),
        alwaysTagIds: alwaysSel.value ? [Number(alwaysSel.value)] : [],
        sequenceId: num(seqSel.value),
        formId: num(formSel.value),
        optIn: optInSel.value || "active"
      };
      msg.textContent = "Checking against your Kit account...";
      api("PUT", "/api/connections/" + c.id + "/mapping", body).then(function (r) {
        if (r.status === 200) { msg.textContent = "Saved (v" + r.body.version + ")" + (r.body.unparked ? ", retrying " + r.body.unparked + " parked submissions" : ""); setTimeout(load, 800); }
        else msg.textContent = "Not saved: " + (r.body.detail || (r.body.missing ? "missing in Kit: " + r.body.missing.join(", ") : r.body.error || r.status));
      });
    }
  }

  function createConnection(name) {
    api("POST", "/api/connections", { name: name }).then(function (r) {
      if (r.status !== 201) { alert("Could not create the webhook"); return; }
      alert("Paste into Tally > Integrations > Webhooks:\n\nEndpoint URL:\n" + r.body.webhook_url + "\n\nSigning secret:\n" + r.body.signing_secret);
      load();
    });
  }

  function retryRow(connectionId, submissionId) {
    api("POST", "/api/inbox/" + encodeURIComponent(connectionId) + "/" + encodeURIComponent(submissionId) + "/retry").then(load);
  }

  function disconnect() {
    if (!confirm("Disconnect from Kit? New submissions are kept but not delivered until you sign in again.")) return;
    api("POST", "/disconnect").then(function () { window.location.href = "/settings"; });
  }

  load();
})();
`;
