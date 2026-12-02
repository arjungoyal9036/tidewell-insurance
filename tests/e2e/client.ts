/** A browser-like HTTP client: cookie jar, manual redirects, CSRF header on mutations. */
export class BrowserClient {
  private readonly jar = new Map<string, string>();
  csrf = "";
  readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  private store(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      if (value === "" || /Max-Age=0/i.test(c)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async raw(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (this.csrf && init.method && init.method !== "GET") headers.set("x-csrf-token", this.csrf);
    const res = await fetch(this.base + path, { ...init, headers, redirect: "manual" });
    this.store(res);
    return res;
  }

  async json<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<{ status: number; body: T; headers: Headers }> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (json !== undefined) headers.set("content-type", "application/json");
    const res = await this.raw(path, { ...rest, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
  }

  /** Full OIDC authorization-code + PKCE sign-in through the gateway, exactly as a browser would do it. */
  async login(email: string, password: string): Promise<{ id: string; role: string }> {
    const start = await this.raw("/auth/login");
    const authorize = new URL(start.headers.get("location")!, this.base);
    const page = await this.raw(authorize.pathname + authorize.search);
    const html = await page.text();
    const fields: Record<string, string> = {};
    for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
      fields[m[1]!] = m[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    }
    const submit = await this.raw(authorize.pathname, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, email, password }).toString(),
    });
    if (submit.status !== 302) throw new Error(`login failed with ${submit.status}`);
    const callback = new URL(submit.headers.get("location")!);
    const done = await this.raw(callback.pathname + callback.search);
    if (done.status !== 302) throw new Error(`callback failed with ${done.status}: ${await done.text()}`);
    const session = await this.json("/auth/session");
    this.csrf = session.body.csrfToken;
    return session.body.user;
  }
}
