import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The admin frame drawn once by the layout (AdminChrome): which addresses get
 * it, which get the pills, where the failed-payment line goes, and that the
 * active pill follows the address. Rendered with the address replaced; the
 * real moves between pages (and that the logo element stays the same) were
 * checked in a browser, which these cannot do.
 */

let currentPath = "/admin";
vi.mock("next/navigation", () => ({ usePathname: () => currentPath }));
vi.mock("@clerk/nextjs", () => ({ UserButton: () => <span data-testid="user-button" /> }));

const { AdminChrome } = await import("./AdminChrome");

const shell = {
  showAdmin: true,
  categories: [],
  setup: null,
  brand: { style: {}, fontClass: "", theme: "light" as const, clinicName: "Made-up Clinic", logoUrl: null },
};
const notice = <p data-zz-notice>payment line</p>;

function draw(path: string, { isAdmin = true, withShell = true, withNotice = true } = {}) {
  currentPath = path;
  return renderToStaticMarkup(
    <AdminChrome shell={withShell ? { ...shell, showAdmin: isAdmin } : null} isAdmin={isAdmin} paymentNotice={withNotice ? notice : null}>
      <main data-zz-page>page</main>
    </AdminChrome>,
  );
}

describe("the admin frame", () => {
  it("wraps every admin page in the top bar, rail and pills, with the right pill lit", () => {
    for (const [path, label] of [
      ["/admin", "Overview"],
      ["/admin/links", "Shared links"],
      ["/admin/people", "People"],
      ["/admin/branding", "Clinic branding"],
      ["/admin/billing", "Billing"],
      ["/admin/billing/return", "Billing"],
      ["/admin/reactivate/abc", "Overview"],
    ]) {
      const html = draw(path);
      expect(html, path).toContain("<header");
      expect(html, path).toContain('aria-label="Clinic admin"');
      expect(html, path).toMatch(new RegExp(`aria-current="page"[^>]*>${label}<`));
      expect(html.match(/aria-current="page"[^>]*>(Overview|Shared links|People|Clinic branding|Billing)</g), path).toHaveLength(1);
      expect(html, path).toContain("data-zz-page");
    }
  });

  it("puts the failed-payment line under the pills on every page but Billing", () => {
    expect(draw("/admin")).toContain("data-zz-notice");
    expect(draw("/admin/people")).toContain("data-zz-notice");
    expect(draw("/admin/billing")).not.toContain("data-zz-notice");
    expect(draw("/admin/billing/return")).not.toContain("data-zz-notice");
    expect(draw("/admin", { withNotice: false })).not.toContain("data-zz-notice");
  });

  it("gives a member the frame with no pills and no payment line", () => {
    const html = draw("/admin/links", { isAdmin: false });
    expect(html).toContain("<header");
    expect(html).not.toContain('aria-label="Clinic admin"');
    expect(html).not.toContain("data-zz-notice");
  });

  it("leaves the printable pages and the QR picture without any frame", () => {
    for (const path of ["/admin/print/abc", "/admin/qr-codes/abc"]) {
      const html = draw(path);
      expect(html, path).toBe('<main data-zz-page="true">page</main>');
    }
  });

  it("draws no frame when the clinic could not be read, so the page's own error shows alone", () => {
    expect(draw("/admin", { withShell: false })).toBe('<main data-zz-page="true">page</main>');
  });
});
