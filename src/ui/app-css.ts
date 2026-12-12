export const APP_CSS = `
:root { --ink: #1d1d1f; --muted: #6b6b70; --line: #e3e3e6; --bg: #fafafa; --accent: #1f6feb; --bad: #b42318; --ok: #067647; --warn: #b54708; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: var(--ink); background: var(--bg); }
header { padding: 12px 24px; border-bottom: 1px solid var(--line); background: #fff; }
.brand { font-weight: 600; color: var(--ink); text-decoration: none; }
main { max-width: 960px; margin: 0 auto; padding: 24px; }
h1 { font-size: 22px; margin: 0 0 16px; }
h2 { font-size: 17px; margin: 24px 0 8px; }
h3 { font-size: 15px; margin: 16px 0 6px; }
.card { background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin: 12px 0; }
.muted { color: var(--muted); }
.notice { background: #eef4ff; border: 1px solid #c7d7fe; padding: 8px 12px; border-radius: 6px; }
.banner-bad { background: #fef3f2; border: 1px solid #fecdca; color: var(--bad); padding: 8px 12px; border-radius: 6px; }
.button, button { display: inline-block; background: var(--accent); color: #fff; border: 0; border-radius: 6px; padding: 7px 14px; font: inherit; cursor: pointer; text-decoration: none; }
button.secondary { background: #fff; color: var(--ink); border: 1px solid var(--line); }
button.danger { background: var(--bad); }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; word-break: break-all; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
select, input[type=text] { font: inherit; padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; max-width: 100%; }
.row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
.row label { min-width: 220px; }
.status-done { color: var(--ok); } .status-parked, .status-failed { color: var(--bad); } .status-pending, .status-leased { color: var(--warn); }
.hidden { display: none; }
`;
