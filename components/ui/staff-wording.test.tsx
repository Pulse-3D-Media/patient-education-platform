import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The names the clinic side uses (2026-12-07): "shared links", as the admin
 * page is called, and "your office admin" for the person a member asks.
 * Plus the keyboard pieces that can be checked without a browser.
 */

vi.mock("@clerk/nextjs", () => ({ SignOutButton: ({ children }: { children: React.ReactNode }) => children }));

const { AdminsOnly } = await import("./AdminsOnly");
const { ClinicClosed } = await import("./ClinicClosed");
const { SkipToContent } = await import("./SkipToContent");

describe("the words a clinic member reads", () => {
  it("says shared links and your office admin on the admins-only page", () => {
    const html = renderToStaticMarkup(<AdminsOnly />);
    expect(html).toContain("Shared links, QR codes and people are handled by your office admin.");
    expect(html).not.toMatch(/share links|managed by an admin/i);
  });

  it("says shared links on the closed-clinic page", () => {
    for (const status of ["PAUSED", "PAST_DUE"] as const) {
      const html = renderToStaticMarkup(<ClinicClosed status={status} clinicName="Test Clinic" />);
      expect(html).toContain("shared links are off");
      expect(html).not.toMatch(/share links/i);
    }
  });
});

describe("Skip to content", () => {
  it("is a link, hidden until it has the keyboard's focus", () => {
    const html = renderToStaticMarkup(<SkipToContent />);
    expect(html).toContain(">Skip to content</a>");
    expect(html).toContain("sr-only");
    expect(html).toContain("focus:not-sr-only");
  });

  it("is the first thing in each staff frame, and in no patient page", () => {
    const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    for (const file of ["components/ui/AppShell.tsx", "components/ui/ConsoleShell.tsx", "app/onboarding/setup/SetupFrame.tsx"]) {
      expect(read(file), file).toContain("<SkipToContent />");
    }
    for (const file of ["app/watch/PatientPage.tsx", "app/watch/[code]/WatchPlayer.tsx", "components/ui/CalmError.tsx"]) {
      expect(read(file), file).not.toContain("SkipToContent");
    }
  });
});

describe("the patient page has no motion (Evan, 2026-12-07)", () => {
  it("has no transitions or press-shrink on its buttons, and the box does not fold", () => {
    const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    for (const file of ["app/watch/[code]/WatchPlayer.tsx", "app/watch/[code]/AskClinic.tsx", "app/watch/[code]/CallButton.tsx", "app/watch/PatientPage.tsx", "components/ui/CalmError.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/className="[^"]*\btransition\b|`[^`]*\btransition[-\s[]/);
      expect(source, file).not.toMatch(/scale-|behavior: "smooth"|still \? "auto" : "smooth"/);
    }
  });
});
