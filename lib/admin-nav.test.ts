import { describe, expect, it } from "vitest";
import { ADMIN_SECTIONS, activeAdminSection, adminPathHasFrame, adminPathShowsPaymentNotice } from "./admin-nav";

/** The rule that marks the current section in the admin navigation. Pure, no database. */
describe("activeAdminSection", () => {
  it("matches the overview on its exact address only", () => {
    expect(activeAdminSection("/admin")).toBe("/admin");
    expect(activeAdminSection("/admin/")).toBeNull();
  });

  it("matches a section on its address and everything under it", () => {
    expect(activeAdminSection("/admin/links")).toBe("/admin/links");
    expect(activeAdminSection("/admin/people")).toBe("/admin/people");
    expect(activeAdminSection("/admin/people/anything")).toBe("/admin/people");
    expect(activeAdminSection("/admin/branding")).toBe("/admin/branding");
    expect(activeAdminSection("/admin/billing")).toBe("/admin/billing");
  });

  it("has no Reports section: clinics get no reports, and /admin/reports only redirects", () => {
    expect(activeAdminSection("/admin/reports")).toBeNull();
    expect(ADMIN_SECTIONS.some((section) => section.href.startsWith("/admin/reports"))).toBe(false);
    expect(ADMIN_SECTIONS.some((section) => /report/i.test(section.label) || /report/i.test(section.blurb))).toBe(false);
  });

  it("counts the QR picture and the pamphlet as Shared links", () => {
    expect(activeAdminSection("/admin/print/k7m2xq")).toBe("/admin/links");
    expect(activeAdminSection("/admin/qr/k7m2xq")).toBe("/admin/links");
  });

  it("counts the page that turns a paused link back on as the overview, where its list lives", () => {
    expect(activeAdminSection("/admin/reactivate/k7m2xq")).toBe("/admin");
    expect(activeAdminSection("/admin/reactivate")).toBe("/admin");
  });

  it("does not confuse a longer name for a section", () => {
    expect(activeAdminSection("/admin/peoples")).toBeNull();
    expect(activeAdminSection("/library")).toBeNull();
  });

  it("has Branding between People and Billing, and nothing after Billing", () => {
    const labels = ADMIN_SECTIONS.map((section) => section.label);
    expect(labels).toEqual(["Overview", "Shared links", "People", "Clinic branding", "Billing"]);
  });

  it("lists every section with an address under /admin", () => {
    for (const section of ADMIN_SECTIONS) {
      expect(section.href.startsWith("/admin")).toBe(true);
      expect(activeAdminSection(section.href)).toBe(section.href);
    }
  });
});

describe("adminPathHasFrame", () => {
  it("draws the frame on every admin page", () => {
    for (const path of ["/admin", "/admin/links", "/admin/people", "/admin/branding", "/admin/billing", "/admin/billing/return", "/admin/reactivate/abc", "/admin/reports"]) {
      expect(adminPathHasFrame(path), path).toBe(true);
    }
  });
  it("leaves out the printable pages and the QR picture", () => {
    for (const path of ["/admin/print/abc", "/admin/qr-codes/abc", "/admin/qr/abc"]) {
      expect(adminPathHasFrame(path), path).toBe(false);
    }
  });
  it("does not mistake a page that only starts with the same letters", () => {
    expect(adminPathHasFrame("/admin/printers")).toBe(true);
  });
});

describe("adminPathShowsPaymentNotice", () => {
  it("is on every admin page but Billing and its return page", () => {
    expect(adminPathShowsPaymentNotice("/admin")).toBe(true);
    expect(adminPathShowsPaymentNotice("/admin/links")).toBe(true);
    expect(adminPathShowsPaymentNotice("/admin/people")).toBe(true);
    expect(adminPathShowsPaymentNotice("/admin/branding")).toBe(true);
    expect(adminPathShowsPaymentNotice("/admin/billing")).toBe(false);
    expect(adminPathShowsPaymentNotice("/admin/billing/return")).toBe(false);
  });
});
