const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const OAUTH_FIELDS = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "nonce"];

const STYLE = `
  :root { color-scheme: light dark; --bg:#f5f6f8; --card:#fff; --fg:#1b1f24; --muted:#5b6470; --accent:#1f5eff; --err:#b42318; --line:#d9dde3 }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1216; --card:#181c22; --fg:#e8eaee; --muted:#9aa3ad; --accent:#6d97ff; --err:#ff8a80; --line:#2a3038 } }
  * { box-sizing: border-box } body { margin:0; font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--fg);
    min-height:100vh; display:grid; place-items:center; padding:16px }
  main { width:100%; max-width:380px; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px }
  h1 { font-size:20px; margin:0 0 4px } p.sub { margin:0 0 20px; color:var(--muted) }
  label { display:block; font-weight:600; margin:14px 0 6px } input { width:100%; padding:10px 12px; border:1px solid var(--line);
    border-radius:8px; font:inherit; background:transparent; color:inherit }
  input:focus { outline:2px solid var(--accent); outline-offset:1px } button { margin-top:20px; width:100%; padding:11px; border:0;
    border-radius:8px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer }
  .err { color:var(--err); background:color-mix(in srgb, var(--err) 10%, transparent); padding:10px 12px; border-radius:8px; margin-bottom:8px }`;

export function renderLoginPage(params: Record<string, string>, csrf: string, error?: string): string {
  const hidden = OAUTH_FIELDS.filter((f) => params[f] !== undefined)
    .map((f) => `<input type="hidden" name="${f}" value="${esc(String(params[f]))}">`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Insurance</title><style>${STYLE}</style></head><body><main>
<h1>Sign in</h1><p class="sub">Clients, agents and administrators</p>
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ""}
<form method="post" action="authorize" autocomplete="on">
${hidden}<input type="hidden" name="csrf" value="${esc(csrf)}">
<label for="email">Email</label><input id="email" name="email" type="email" required maxlength="254" autocomplete="username" autofocus>
<label for="password">Password</label><input id="password" name="password" type="password" required maxlength="128" autocomplete="current-password">
<button type="submit">Sign in</button>
</form></main></body></html>`;
}

export function renderErrorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign-in error</title><style>${STYLE}</style></head><body><main><h1>Unable to sign in</h1>
<div class="err" role="alert">${esc(message)}</div></main></body></html>`;
}
