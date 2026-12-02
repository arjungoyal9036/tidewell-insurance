import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { DataView, FormError } from "../src/ui.tsx";
import { Guard } from "../src/App.tsx";
import { ClaimProgress } from "../src/pages/dashboard.tsx";

const page = (n: number) => ({ items: Array.from({ length: n }, (_, i) => i), page: { limit: 20, offset: 0, total: n } });
const isEmpty = (p: { items: unknown[] }) => p.items.length === 0;

describe("UI states [AC-UI-01]", () => {
  it("shows loading, empty, error, permission-denied and content", () => {
    const view = (q: Parameters<typeof DataView<ReturnType<typeof page>>>[0]["q"]) =>
      render(<DataView q={q} empty={isEmpty}>{(d) => <span>{d.items.length} rows</span>}</DataView>).container.textContent;
    expect(view({ loading: true })).toContain("Loading");
    expect(view({ loading: false, data: page(0) })).toContain("Nothing here yet");
    expect(view({ loading: false, error: { status: 500, code: "INTERNAL", detail: "Boom", correlationId: "abc" } })).toContain("Reference: abc");
    expect(view({ loading: false, error: { status: 403, code: "FORBIDDEN", detail: "no" } })).toContain("Permission denied");
    expect(view({ loading: false, data: page(3) })).toContain("3 rows");
  });

  it("shows field-level validation errors", () => {
    const { container } = render(<FormError error={{ status: 422, code: "VALIDATION_FAILED", detail: "Invalid", errors: [{ path: "/sumInsured", message: "too small" }] }} />);
    expect(container.textContent).toContain("/sumInsured too small");
  });
});

describe("route guard [AC-UI-02]", () => {
  const user = (role: "client" | "agent" | "admin") => ({ id: "u", role, email: "e", name: "n" });
  it("denies other roles' pages", () => {
    expect(render(<Guard user={user("client")} roles={["admin"]}><span>secret</span></Guard>).container.textContent).toContain("Permission denied");
    expect(render(<Guard user={user("admin")} roles={["admin"]}><span>secret</span></Guard>).container.textContent).toBe("secret");
  });
});


describe("claim progress tracker", () => {
  it("marks completed, current and declined stages", () => {
    const review = render(<ClaimProgress status="under_review" />).container;
    expect(review.querySelectorAll("li.done")).toHaveLength(1);
    expect(review.querySelector("li.current")?.textContent).toBe("In review");
    const rejected = render(<ClaimProgress status="rejected" />).container;
    expect(rejected.querySelector("li.current")?.textContent).toBe("Declined");
    expect(rejected.querySelector("ol")?.className).toContain("rejected");
  });
});
