import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AdminPills } from "./AdminPills";

/** The row of admin pills at the top of every admin page (Evan, 2026-12-03). The address is a stand-in. */

let path = "/admin";
vi.mock("next/navigation", () => ({ usePathname: () => path }));

const PAGES = ["/admin", "/admin/links", "/admin/people", "/admin/branding", "/admin/billing"];

describe("the admin pills", () => {
  it("are one labelled nav of five links, in order, with no width rule hiding them", () => {
    const html = renderToStaticMarkup(<AdminPills />);
    expect(html).toMatch(/^<nav aria-label="Clinic admin"/);
    expect(html).not.toContain("md:hidden");
    expect(html.match(/href="[^"]*"/g)).toEqual(PAGES.map((href) => `href="${href}"`));
    expect(html).toContain("focus-visible:outline-2");
  });

  it("mark the current page, and only that one, on each admin page", () => {
    for (const href of PAGES) {
      path = href;
      const html = renderToStaticMarkup(<AdminPills />);
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).toMatch(new RegExp(`aria-current="page"[^>]*href="${href}"`));
    }
  });

  it("mark Shared links on its QR and print pages", () => {
    path = "/admin/qr/abc";
    expect(renderToStaticMarkup(<AdminPills />)).toMatch(/aria-current="page"[^>]*href="\/admin\/links"/);
  });
});
