import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The join screen (app/onboarding/join): who sees the name and credential
 * form and who is sent straight on to the library, with Clerk, the database
 * and the seat check replaced. The form itself is the shared SenderNameForm,
 * tested on its own; the save is the Send panel's action, tested in the
 * library's tests.
 */

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(async () => ({ userId: "user_vitestmarcus" })) }));
vi.mock("@clerk/nextjs", () => ({ SignOutButton: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/lib/clinic", () => ({ requireClinicPage: vi.fn() }));
vi.mock("@/lib/db/seats", () => ({ getSeatFor: vi.fn(), hasInvitationWaiting: vi.fn(async () => true) }));
vi.mock("@/lib/seat-changes", () => ({ checkSeats: vi.fn(async () => ({})) }));
vi.mock("@/lib/db/shares", () => ({ getShareTerms: vi.fn(async () => null) }));
vi.mock("@/app/library/[category]/actions", () => ({ setMyPatientNameAction: vi.fn() }));

const { requireClinicPage } = await import("@/lib/clinic");
const { getSeatFor, hasInvitationWaiting } = await import("@/lib/db/seats");
const { checkSeats } = await import("@/lib/seat-changes");
const { default: JoinPage } = await import("./page");

const clinic = (over: Record<string, unknown> = {}) =>
  ({
    id: "clinic_vitest",
    name: "Wasatch Orthopedics",
    logoUrl: null,
    phone: null,
    isOwner: false,
    isAdmin: false,
    status: "ACTIVE",
    graceEndsAt: null,
    defaultPatientName: "Marcus Lee",
    branding: { color: null, font: "inter", theme: "light" },
    ...over,
  }) as never;

async function where(): Promise<string> {
  try {
    return renderToStaticMarkup(await JoinPage());
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return error.message;
    throw error;
  }
}

/** A seat given a few minutes ago (an invitation just accepted), and one given long before the join screen existed. */
const justSeated = (displayName: string | null = null) => ({ displayName, reservedAt: new Date(Date.now() - 5 * 60 * 1000) });
const seatedLongAgo = (displayName: string | null = null) => ({ displayName, reservedAt: new Date("2026-03-01T12:00:00Z") });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hasInvitationWaiting).mockResolvedValue(true);
});

describe("the join screen", () => {
  it("shows a newly invited person holding a seat the form for their own name and credential", async () => {
    vi.mocked(requireClinicPage).mockResolvedValue(clinic());
    vi.mocked(getSeatFor).mockResolvedValue(justSeated());
    const html = await where();
    expect(html).toContain("Join Wasatch Orthopedics");
    expect(html).toContain("Join the library");
    expect(html).not.toContain("Join and open the library");
    // Evan, 2026-11-20: the three helper sentences are gone from this screen; the rules behind them stay (sender-name tests).
    expect(html).not.toContain("Only the name.");
    expect(html).not.toContain("MD, DO and DPM add");
    expect(html).not.toContain("Links already sent keep the name");
    expect(html).toContain("Sign out");
    expect(html).not.toContain(">Cancel<");
    // Never held here: a plain way on to the library without saving.
    expect(html).toMatch(/<a [^>]*href="\/library"[^>]*>Skip for now<\/a>/);
    expect(checkSeats).not.toHaveBeenCalled();
  });

  it("turns the invitation's held seat into theirs first when that has not happened yet", async () => {
    vi.mocked(requireClinicPage).mockResolvedValue(clinic());
    vi.mocked(getSeatFor).mockResolvedValueOnce(null).mockResolvedValueOnce(justSeated());
    expect(await where()).toContain("Join the library");
    expect(checkSeats).toHaveBeenCalledWith("clinic_vitest");
  });

  it("a member with no seat and no invitation out at their clinic goes to the library without a seat check (it could not give them one)", async () => {
    vi.mocked(requireClinicPage).mockResolvedValue(clinic());
    vi.mocked(getSeatFor).mockResolvedValue(null);
    vi.mocked(hasInvitationWaiting).mockResolvedValue(false);
    expect(await where()).toBe("redirect:/library");
    expect(checkSeats).not.toHaveBeenCalled();
  });

  it("an existing surgeon, seated long ago, who never typed a name, is never stopped here", async () => {
    vi.mocked(requireClinicPage).mockResolvedValue(clinic());
    vi.mocked(getSeatFor).mockResolvedValue(seatedLongAgo());
    expect(await where()).toBe("redirect:/library");
    expect(checkSeats).not.toHaveBeenCalled();
  });

  it("a member of a clinic that is not open goes straight to the library (its 'ask your office admin' note), seat or not", async () => {
    for (const status of ["PENDING", "PAUSED", "CANCELED"]) {
      vi.mocked(requireClinicPage).mockResolvedValue(clinic({ status }));
      vi.mocked(getSeatFor).mockResolvedValue(justSeated());
      expect(await where()).toBe("redirect:/library");
    }
    // Past due, after the grace period has ended, is not open either.
    vi.mocked(requireClinicPage).mockResolvedValue(clinic({ status: "PAST_DUE", graceEndsAt: new Date("2026-01-01T00:00:00Z") }));
    expect(await where()).toBe("redirect:/library");
    expect(getSeatFor).not.toHaveBeenCalled();
    expect(checkSeats).not.toHaveBeenCalled();
  });

  it("sends everyone with nothing to enter on to the library: the owner, someone with no seat, someone whose name is chosen", async () => {
    vi.mocked(requireClinicPage).mockResolvedValue(clinic({ isOwner: true, isAdmin: true }));
    expect(await where()).toBe("redirect:/library");

    // Just joined, with no seat and so no name to choose: the library home (its menu shows "Take the tour" until it is started).
    vi.mocked(requireClinicPage).mockResolvedValue(clinic());
    vi.mocked(getSeatFor).mockResolvedValue(null);
    expect(await where()).toBe("redirect:/library");

    vi.mocked(getSeatFor).mockResolvedValue(justSeated("Marcus Lee, DO"));
    expect(await where()).toBe("redirect:/library");
  });
});
