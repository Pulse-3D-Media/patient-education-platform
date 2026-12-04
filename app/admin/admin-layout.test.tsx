import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The admin layout's wrapper, which is all the admin error and not-found
 * pages have around them (they draw no shell of their own). It must carry
 * the clinic's light or dark mode, light when the clinic is not known, so
 * those pages are not drawn in the dark values for every clinic.
 */

vi.mock("@/components/ui/StaffClerkProvider", () => ({ StaffClerkProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/lib/clinic", () => ({ getClinicForShell: vi.fn() }));
// A printable address, which the frame leaves out (AdminChrome), so these checks are about the wrapper alone.
vi.mock("next/navigation", () => ({ usePathname: () => "/admin/print/made-up" }));

const { getClinicForShell } = await import("@/lib/clinic");
const { default: AdminLayout } = await import("./layout");
const { default: AdminNotFound } = await import("./not-found");

const draw = async () => renderToStaticMarkup(await AdminLayout({ children: <AdminNotFound />, params: Promise.resolve({}) } as never));
const shell = (theme: "light" | "dark") =>
  ({ name: "Made-up Clinic", status: "ACTIVE", isAdmin: true, logoUrl: null, phone: null, planCategories: [], setup: { step: 0, done: [] }, branding: { theme, font: "inter", color: null } }) as never;

describe("the admin layout's wrapper", () => {
  it("is light when the clinic cannot be read (the default), so the error and not-found pages are too", async () => {
    vi.mocked(getClinicForShell).mockResolvedValue(null);
    expect(await draw()).toMatch(/^<div data-theme="light"/);
  });

  it("carries the clinic's own mode", async () => {
    vi.mocked(getClinicForShell).mockResolvedValue(shell("dark"));
    expect(await draw()).toMatch(/^<div data-theme="dark"/);
    vi.mocked(getClinicForShell).mockResolvedValue(shell("light"));
    expect(await draw()).toMatch(/^<div data-theme="light"/);
  });

  it("the not-found page has the staff heading font, like the pages around it", async () => {
    vi.mocked(getClinicForShell).mockResolvedValue(null);
    expect(await draw()).toContain('class="staff-headings contents"');
  });
});
