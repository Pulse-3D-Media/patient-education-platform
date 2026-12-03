import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { SideRail } from "./SideRail";

/**
 * The side rail as the server first draws it (closed, the narrow strip),
 * inside the shell the library and the admin pages share. Clerk's user
 * button and the address are stand-ins; the clinic is made up.
 */

let path = "/library";
vi.mock("@clerk/nextjs", () => ({ UserButton: Object.assign(() => <span data-avatar />, { MenuItems: () => null, Link: () => null }) }));
vi.mock("next/navigation", () => ({ usePathname: () => path, useSearchParams: () => new URLSearchParams() }));

const brand = { style: {}, fontClass: "", theme: "light" as const, clinicName: "Example Clinic", logoUrl: null };
const categories = [{ value: "SPINE" as never, label: "Orthopedic Spine", slug: "spine" }];

function draw(props: Partial<Parameters<typeof AppShell>[0]> = {}) {
  return renderToStaticMarkup(
    <AppShell brand={brand} categories={categories} {...props}>
      <main>page</main>
    </AppShell>,
  );
}

describe("the side rail at rest", () => {
  it("is one closed strip with the three lines, Home and Library, and no Admin for a member", () => {
    const html = draw();
    expect(html.match(/<nav [^>]*aria-label="Menu"/g)).toHaveLength(1);
    expect(html).toContain('data-rail="closed"');
    expect(html).toContain('aria-label="Open the menu"');
    expect(html).toMatch(/>Home</);
    expect(html).toMatch(/>Library</);
    expect(html).not.toMatch(/>Admin</);
    expect(html).not.toContain('href="/admin"');
  });

  it("shows Admin to an office admin, leading to the admin overview", () => {
    const html = draw({ showAdmin: true });
    expect(html).toMatch(/>Admin</);
    expect(html).toContain('href="/admin"');
  });

  it("leaves the categories, the admin pages, the logo beside the three lines and Powered by for the open menu", () => {
    const html = draw({ showAdmin: true });
    expect(html).not.toContain('href="/library/spine"');
    expect(html).not.toContain("Orthopedic Surgery");
    expect(html).not.toContain('href="/admin/billing"');
    expect(html).not.toContain("Powered by");
  });

  it("marks Home as the current page on the library home", () => {
    path = "/library";
    expect(draw()).toMatch(/aria-current="page"[^>]*href="\/library"|href="\/library"[^>]*aria-current="page"/);
  });

  it("has no Library button at the foot any more: Library is one of the three headings, and the person's picture is at the foot", () => {
    const html = draw({ showAdmin: true });
    expect(html.match(/>Library</g)).toHaveLength(1);
    expect(html).toContain("data-avatar");
  });

  it("keeps a 64px margin for the strip from a tablet up, so opening it over the page moves nothing", () => {
    const html = draw();
    expect(html).toMatch(/class="min-w-0 flex-1 md:pl-16"><main>page<\/main>/);
    expect(html).toMatch(/<nav [^>]*class="[^"]*fixed inset-y-0 left-0/);
  });

  it("carries the setup clock for an admin whose setup is under way", () => {
    const html = draw({ showAdmin: true, setup: { title: "Finish setup", href: "/onboarding/setup/branding", doneCount: 1, total: 4 } });
    expect(html).toContain('aria-label="Finish setup, 1 of 4 done"');
    expect(html).toContain('href="/onboarding/setup/branding"');
  });

  it("draws the page's row (the admin pills) at the top of the page, at every width, only when it is handed one", () => {
    expect(draw()).not.toContain("data-page-row");
    const html = draw({ pageNav: <span data-page-row /> });
    expect(html).toContain('class="min-w-0 flex-1 md:pl-16"><span data-page-row="true"></span><main>');
  });

  it("gives an admin exactly one Admin link on the closed strip, to the overview (the admin pages are listed only when it opens)", () => {
    path = "/admin/people";
    const html = draw({ showAdmin: true });
    expect(html.match(/href="\/admin[^"]*"/g)).toEqual(['href="/admin"']);
    // The tour's admin stop points at this link on the closed rail.
    expect(html).toMatch(/data-tour="admin-link"[^>]*href="\/admin"|href="\/admin"[^>]*data-tour="admin-link"/);
    path = "/library";
  });

  it("marks the Admin link as the current page on the overview", () => {
    path = "/admin";
    expect(draw({ showAdmin: true })).toMatch(/aria-current="page"[^>]*href="\/admin"/);
    path = "/library";
  });
});

/** The rail drawn open (as if the three lines had been pressed), straight from SideRail. */
function drawOpen(pathname: string, showAdmin: boolean) {
  return renderToStaticMarkup(
    <SideRail
      rail={{ mode: "pinned", send: () => {} }}
      pathname={pathname}
      logo={null}
      categories={categories}
      showAdmin={showAdmin}
      setup={null}
      poweredBy={false}
      phoneMenuButton={{ current: null }}
    />,
  );
}

/** The links in a piece of HTML, in order: their address, whether they are the current page, and their words. */
function links(html: string) {
  return [...html.matchAll(/<a ([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({
    href: /href="([^"]*)"/.exec(attrs)?.[1] ?? "",
    current: attrs.includes('aria-current="page"'),
    text: inner.replace(/<[^>]*>/g, "").trim(),
  }));
}
const adminLinks = (html: string) => links(html).map((link) => link.href).filter((href) => href.startsWith("/admin"));
const linkText = (html: string, href: string) => links(html).find((link) => link.href === href)?.text;
const currentLink = (html: string) => links(html).find((link) => link.current)?.href;

describe("the side rail open", () => {
  it("lists the admin pages under Admin, in the pills' order and names, with Admin itself the link to the overview and no Overview line", () => {
    const html = drawOpen("/library", true);
    expect(adminLinks(html)).toEqual(["/admin", "/admin/links", "/admin/people", "/admin/branding", "/admin/billing"]);
    expect(linkText(html, "/admin")).toBe("Admin");
    for (const label of ["Shared links", "People", "Clinic branding", "Billing"]) expect(html).toContain(`>${label}</span>`);
    expect(html).not.toContain("Overview");
    expect(html).not.toContain("/admin/reports");
  });

  it("lists no admin pages, and no Admin, for a member", () => {
    const html = drawOpen("/library", false);
    expect(html).not.toContain('href="/admin');
    expect(html).not.toMatch(/>Admin</);
  });

  it("marks the current admin page in the list, and Admin only on the overview", () => {
    const people = drawOpen("/admin/people", true);
    expect(people.match(/aria-current="page"/g)).toHaveLength(1);
    expect(currentLink(people)).toBe("/admin/people");
    const overview = drawOpen("/admin", true);
    expect(overview.match(/aria-current="page"/g)).toHaveLength(1);
    expect(currentLink(overview)).toBe("/admin");
    // The QR and print pages belong to Shared links, as in the pills.
    expect(currentLink(drawOpen("/admin/qr/x", true))).toBe("/admin/links");
  });
});
