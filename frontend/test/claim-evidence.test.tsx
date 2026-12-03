import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Claims } from "../src/pages/insurance.tsx";
import { AIReviewPanel } from "../src/pages/claims-ai.tsx";

const page = (items: unknown[]) => ({ items, page: { limit: 100, offset: 0, total: items.length } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const policy = { id: "p1", policyNumber: "POL-2026-000001", productName: "Term Life", clientId: "u1", status: "active" };
const client = { id: "u1", role: "client" as const, email: "c@x", name: "Casey Client" };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Renders the claim form, fills it in and attaches two files; returns the fetch mock. */
async function fillClaimForm(user: typeof client | { id: string; role: "agent"; email: string; name: string } = client) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/notifications/v1/documents")) return json({ id: `doc-${fetchMock.mock.calls.length}` }, 201);
    if (init?.method === "POST") return json({ id: "c1" }, 201);
    return json(String(url).includes("/policies") ? page([policy]) : page([]));
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <MemoryRouter>
      <Claims user={user} />
    </MemoryRouter>,
  );
  await waitFor(() => expect(view.container.textContent).toContain("POL-2026-000001"));
  const form = view.container.querySelector("form.form:not(.inline)") as HTMLFormElement;
  fireEvent.change(form.querySelector("select")!, { target: { value: "p1" } });
  fireEvent.change(form.querySelector('input[type="date"]')!, { target: { value: "2026-11-01" } });
  fireEvent.change(form.querySelector('input[type="number"]')!, { target: { value: "8000" } });
  fireEvent.change(form.querySelector("textarea")!, { target: { value: "Admitted to hospital after a heart attack." } });
  const files = [new File(["%PDF-1.4"], "bill.pdf", { type: "application/pdf" }), new File(["x"], "report.png", { type: "image/png" })];
  fireEvent.change(form.querySelector('input[type="file"]')!, { target: { files } });
  return { view, form, fetchMock };
}

const uploads = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes("/notifications/v1/documents")).map(([, init]) => [...((init as RequestInit).body as FormData).keys()]);

describe("[AC-AI-08] claim evidence and consent to AI reading", () => {
  it("the consent box is unticked by default, so files are uploaded without aiConsent", async () => {
    const { view, form, fetchMock } = await fillClaimForm();
    const consent = view.getByLabelText(/Allow AI to read these documents/) as HTMLInputElement;
    expect(consent.checked).toBe(false);
    fireEvent.submit(form);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/claims/v1/claims") && (init as RequestInit)?.method === "POST")).toBe(true));
    expect(uploads(fetchMock)).toEqual([["clientId", "file"], ["clientId", "file"]]);
    const claimCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith("/claims/v1/claims") && (init as RequestInit)?.method === "POST")!;
    expect(JSON.parse((claimCall[1] as RequestInit).body as string)).toMatchObject({ amountClaimed: 8_000_00, documentIds: [expect.stringMatching(/^doc-/), expect.stringMatching(/^doc-/)] });
  });

  it("when ticked, every file is sent with aiConsent before the file", async () => {
    const { view, form, fetchMock } = await fillClaimForm();
    fireEvent.click(view.getByLabelText(/Allow AI to read these documents/));
    fireEvent.submit(form);
    await waitFor(() => expect(uploads(fetchMock)).toHaveLength(2));
    expect(uploads(fetchMock)).toEqual([["clientId", "aiConsent", "file"], ["clientId", "aiConsent", "file"]]);
  });

  it("an agent confirms the client's agreement instead", async () => {
    const { view } = await fillClaimForm({ id: "a1", role: "agent", email: "a@x", name: "Alex Agent" });
    expect(view.getByLabelText(/The client has agreed that AI may read these documents/)).toBeTruthy();
  });
});

describe("[AC-AI-09][AC-CLM-05] AI review panel shows what was checked", () => {
  const review = {
    source: "azure-openai",
    model: "gpt-5-nano",
    trigger: "auto",
    summary: "Medical claim with a hospital bill.",
    recommendation: "request_info",
    suggestedApprovedAmount: null,
    missingInformation: [],
    riskFlags: [],
    rationale: "r",
    citations: [],
    createdAt: "2026-12-03T10:00:00.000Z",
    evidence: {
      claimant: { name: "Casey Client", age: 36, city: "Pune", profileComplete: true },
      documents: [
        { documentId: "d1", status: "analysed", reason: null, documentType: "hospital_bill", summary: "Bill for cardiac care.", concerns: ["Total looks edited"], totalAmount: 8_000_00, checks: { consented: true, analysed: true, nameMatchesClaimant: true, dobMatchesClaimant: false, incidentDateMatchesClaim: null, datedWithinPolicyPeriod: true } },
        { documentId: "d2", status: "not_analysed", reason: "no_consent", documentType: null, summary: null, concerns: [], totalAmount: null, checks: { consented: false, analysed: false, nameMatchesClaimant: null, dobMatchesClaimant: null, incidentDateMatchesClaim: null, datedWithinPolicyPeriod: null } },
      ],
      otherClaims: 2,
      sameIncidentDate: true,
    },
    autoApproval: { approved: false, reasons: ["Document 1 failed: date of birth matches claimant", "Missing: Document 2 was not read (no consent)"] },
  };

  it("lists the claimant, each document's checks, history and why it was not auto-approved", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(review)));
    const { container } = render(<AIReviewPanel claimId="c1" />);
    await waitFor(() => expect(container.textContent).toContain("Documents checked"));
    const text = container.textContent!;
    expect(text).toContain("Casey Client, age 36, Pune");
    expect(text).toContain("hospital bill");
    expect(text).toContain("✓ name matches claimant");
    expect(text).toContain("✗ date of birth matches");
    expect(text).not.toContain("incident date matches"); // unknown checks are not shown
    expect(text).toContain("Concerns: Total looks edited");
    expect(text).toContain("not read: no consent to AI reading");
    expect(text).toContain("2 other claim(s) by this client");
    expect(text).toContain("Not approved automatically");
    expect(text).toContain("Missing: Document 2 was not read (no consent)");
    expect(text).toContain("Run automatically when the claim was submitted");
  });

  it("says when the system approved the claim", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...review, recommendation: "approve", autoApproval: { approved: true, reasons: [] } })));
    const { container } = render(<AIReviewPanel claimId="c1" />);
    await waitFor(() => expect(container.textContent).toContain("Approved automatically"));
    expect(container.textContent).toContain("Payment still needs an admin");
  });
});
