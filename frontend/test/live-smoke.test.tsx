/**
 * Optional smoke test against a running app (`npm run dev`): renders the real App, signed in, on each page and fails on any
 * render error. Skipped unless LIVE_URL is set, e.g. LIVE_URL=http://localhost:5173 LIVE_EMAIL=... LIVE_PASSWORD=...
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { App } from "../src/App.tsx";

const LIVE = process.env.LIVE_URL;
const jar = new Map<string, string>();
const nativeFetch = globalThis.fetch;

async function raw(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
  const res = await nativeFetch(LIVE + path, { ...init, headers, redirect: "manual" });
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair!.indexOf("=");
    jar.set(pair!.slice(0, i), pair!.slice(i + 1));
  }
  return res;
}

async function login(email: string, password: string) {
  const start = await raw("/auth/login");
  const authorize = new URL(start.headers.get("location")!, LIVE);
  const html = await (await raw(authorize.pathname + authorize.search)).text();
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) fields[m[1]!] = m[2]!.replace(/&amp;/g, "&");
  const submit = await raw(authorize.pathname, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, email, password }).toString() });
  const cb = new URL(submit.headers.get("location")!);
  await raw(cb.pathname + cb.search);
}

describe.skipIf(!LIVE)("live app smoke", () => {
  const realFetch = globalThis.fetch;
  beforeAll(async () => {
    await login(process.env.LIVE_EMAIL ?? "casey.client@insurance.local", process.env.LIVE_PASSWORD ?? "Insurance-Demo-2026");
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => raw(String(input), init));
    Element.prototype.scrollIntoView ??= () => undefined;
  });
  afterAll(() => {
    vi.stubGlobal("fetch", realFetch);
  });

  for (const path of ["/", "/claims", "/policies", "/quotes", "/billing", "/notifications", "/profile"]) {
    it(`renders ${path} without errors`, { timeout: 20000 }, async () => {
      const errors: string[] = [];
      const spy = vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a.map(String).join(" ")));
      window.history.pushState({}, "", path);
      const { container } = render(<App />);
      await waitFor(() => expect(container.querySelector(".app-main")).not.toBeNull(), { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 1500));
      spy.mockRestore();
      expect(errors.filter((e) => !/not wrapped in act/.test(e))).toEqual([]);
      expect(container.querySelector(".app-main")!.textContent!.length).toBeGreaterThan(20);
      cleanup();
    });
  }
});
