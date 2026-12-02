import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Claims } from "../src/pages/insurance.tsx";

const page = (items: unknown[]) => ({ items, page: { limit: 100, offset: 0, total: items.length } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Claims page", () => {
  it("renders for a client with no claims and no policies", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(page([])), { status: 200 })));
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((e) => errors.push(e));
    const { container } = render(
      <MemoryRouter>
        <Claims user={{ id: "u1", role: "client", email: "c@x", name: "Casey Client" }} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain("Claims assistant"));
    expect(container.textContent).toContain("Submit a claim");
    spy.mockRestore();
    expect(errors).toEqual([]);
  });

  it("renders a client's existing claims and active policies", async () => {
    const claim = { id: "c1", claimNumber: "CLM-2026-000001", type: "damage", amountClaimed: 4_500_000, createdAt: "2026-11-20T10:00:00.000Z", status: "under_review", clientId: "u1" };
    const policy = { id: "p1", policyNumber: "POL-2026-000001", productName: "Home Standard", clientId: "u1", status: "active", coverages: [{ code: "BUILDINGS", name: "Buildings" }], sumInsured: 500_000_000, premium: 350_000, endDate: "2027-11-20" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes("/claims") ? page([claim]) : page([policy])), { status: 200 })));
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((e) => errors.push(e));
    const { container } = render(
      <MemoryRouter>
        <Claims user={{ id: "u1", role: "client", email: "c@x", name: "Casey Client" }} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.textContent).toContain("CLM-2026-000001"));
    expect(container.textContent).toContain("POL-2026-000001");
    spy.mockRestore();
    expect(errors).toEqual([]);
  });
});
