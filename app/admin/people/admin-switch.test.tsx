import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The Admin switch on People, as drawn. The server's rule (lib/seat-changes.ts,
 * tested there) is what protects the account owner; this checks only that the
 * owner's switch can be pressed to turn admin back ON when it was switched off
 * outside the page, and still cannot be pressed to turn it off.
 */

vi.mock("./actions", () => ({}));
vi.mock("@/components/ui/SenderNameForm", () => ({ SenderNameForm: () => null }));

const { AdminSwitch } = await import("./PeopleControls");

const draw = (role: "admin" | "member", isOwner: boolean) => renderToStaticMarkup(<AdminSwitch userId="user_vitestowner" name="Olive Smith" role={role} isOwner={isOwner} />);
const switchIsDisabled = (html: string) => /<input[^>]*role="switch"[^>]*disabled=""/.test(html);

describe("the Admin switch", () => {
  it("the owner's switch, while on, cannot be pressed and says why", () => {
    const html = draw("admin", true);
    expect(switchIsDisabled(html)).toBe(true);
    expect(html).toContain("The account owner always has admin.");
  });

  it("the owner's switch, when their admin was switched off outside the page, can be pressed to turn it back on", () => {
    const html = draw("member", true);
    expect(switchIsDisabled(html)).toBe(false);
    expect(html).not.toContain("The account owner always has admin.");
  });

  it("anyone else's switch can be pressed either way", () => {
    expect(switchIsDisabled(draw("admin", false))).toBe(false);
    expect(switchIsDisabled(draw("member", false))).toBe(false);
  });
});
