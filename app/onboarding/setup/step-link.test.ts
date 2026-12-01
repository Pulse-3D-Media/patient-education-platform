import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * The setup steps' "What you typed on this step is not saved" question
 * (StepLink.tsx). The question itself is the browser's own; this checks the
 * flag behind it: a save that went through on the same page (the team step
 * sends its invitations and stays when an address was refused) clears it.
 */

vi.mock("next/navigation", () => ({ usePathname: () => "/onboarding/setup/team" }));

const { hasUnsavedTyping, markStepSaved } = await import("./StepLink");

describe("the unsaved-typing question on the setup steps", () => {
  it("a save that went through clears it", () => {
    markStepSaved();
    expect(hasUnsavedTyping()).toBe(false);
  });

  it("the team step clears it once invitations went out and it stays on the page", () => {
    const form = readFileSync(path.join(process.cwd(), "app", "onboarding", "setup", "team", "TeamStepForm.tsx"), "utf8");
    const afterSend = form.slice(form.indexOf("if (outcome.sent.length > 0) {"), form.indexOf("router.refresh();", form.indexOf("if (outcome.sent.length > 0) {")));
    expect(afterSend).toContain("markStepSaved();");
  });
});
