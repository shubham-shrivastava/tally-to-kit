import { SECURITY_HEADERS } from "../core/session";

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

/** Server-rendered page. `bodyHtml` must already be escaped. */
export function page(
  title: string,
  bodyHtml: string,
  status = 200,
  scripts: string[] = [],
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Tally to Kit</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<header><a href="/settings" class="brand">Tally to Kit</a></header>
<main>
<h1>${escapeHtml(title)}</h1>
${bodyHtml}
</main>
${scripts.map((s) => `<script src="${escapeHtml(s)}" defer></script>`).join("\n")}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}
