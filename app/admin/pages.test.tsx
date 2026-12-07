import { auth, clerkClient } from "@clerk/nextjs/server";
import type { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { createShare } from "@/lib/db/shares";
import { PERMANENT_QR_ORIGIN } from "@/lib/qr-code";
import BillingPage from "./billing/page";
import BrandingPage from "./branding/page";
import LinksPage from "./links/page";
import AdminOverviewPage from "./page";
import PeoplePage from "./people/page";
import { PAYMENT_FAILED_NOTICE } from "@/components/ui/PaymentFailedNotice";
import PrintPage from "./print/[code]/page";
import AdminLayout from "./layout";
import PrintedCodePage from "./qr-codes/[id]/page";
import ReactivatePage from "./reactivate/[id]/page";

/**
 * The admin routes rendered on the server, the way a request would render
 * them, with Clerk and the request headers replaced by stand-ins and the
 * database real. What these prove, per route:
 *
 *   - a member gets the admins-only page and none of the admin content;
 *   - an admin of a PENDING clinic reaches Billing and sees their plan,
 *     while the overview and Shared links show the closed-clinic page with
 *     a way to Billing, and never the links workspace;
 *   - an admin of an ACTIVE clinic gets the overview, and the links
 *     workspace on /admin/links;
 *   - plan and price words appear only on /admin/billing.
 *
 * Clicking (creating a link, the navigation) needs a signed-in browser and
 * is checked on the preview.
 */

vi.mock("@clerk/nextjs/server", () => ({
  auth: Object.assign(vi.fn(), { protect: vi.fn() }),
  clerkClient: vi.fn(),
}));

// The client pieces from Clerk, which need a browser and a real session.
vi.mock("@clerk/nextjs", () => ({
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  UserButton: () => <span data-testid="user-button" />,
  SignOutButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  // If anything drew Clerk's organization panel again, this mark would show in the page.
  OrganizationProfile: Object.assign(() => <span data-clerk-panel />, { Page: () => null }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => currentPath,
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

let currentHost = "localhost:3000";
vi.mock("next/headers", () => ({
  headers: async () => new Map([["host", currentHost]]),
}));

// The real form, with what the page handed it kept for the test to read: the address only shows in the browser, once a link is made.
let linkFormProps: { baseUrl: string; blocked: string | null } | null = null;
vi.mock("./links/LinkForms", async (importOriginal) => {
  const real = await importOriginal<typeof import("./links/LinkForms")>();
  return {
    ...real,
    NewLinkForm: (props: Parameters<typeof real.NewLinkForm>[0]) => {
      linkFormProps = props;
      return real.NewLinkForm(props);
    },
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The check on return draws nothing; this records where it was mounted, and whether it asks Stripe.
const returnChecks: { withStripe: boolean }[] = [];
vi.mock("@/components/ui/PastDueReturnCheck", () => ({
  PastDueReturnCheck: ({ check }: { check?: unknown }) => {
    returnChecks.push({ withStripe: typeof check === "function" });
    return null;
  },
}));

let currentPath = "/admin";

/** Someone else in the signed-in person's organization: a doctor to send links from, or an owner without a seat. */
type OtherMember = { userId: string; firstName: string; lastName: string };

/**
 * Pretend Clerk says this person (user_vitest, "Vi Test") is in this
 * organization, as an admin or a member, along with `others`. The member
 * list is paged the way Clerk pages it, with a total count.
 */
function signInAs(orgId: string, role: "admin" | "member", orgName: string, others: OtherMember[] = []) {
  vi.mocked(auth).mockResolvedValue({
    userId: "user_vitest",
    orgId,
    has: ({ role: wanted }: { role: string }) => role === "admin" && wanted === "org:admin",
  } as never);
  vi.mocked(auth.protect).mockResolvedValue(undefined as never);
  const organization = { name: orgName, hasImage: false, imageUrl: "" };
  const membership = (person: OtherMember, memberRole: string) => ({
    organization,
    publicMetadata: {},
    role: memberRole,
    createdAt: 1,
    publicUserData: { userId: person.userId, firstName: person.firstName, lastName: person.lastName, identifier: `${person.userId}@example.test`, imageUrl: "" },
  });
  const everyone = [
    membership({ userId: "user_vitest", firstName: "Vi", lastName: "Test" }, role === "admin" ? "org:admin" : "org:member"),
    ...others.map((person) => membership(person, "org:member")),
  ];
  vi.mocked(clerkClient).mockResolvedValue({
    organizations: {
      getOrganizationMembershipList: async (params: { userId?: string[] }) => {
        const data = params.userId ? everyone.filter((entry) => params.userId!.includes(entry.publicUserData.userId)) : everyone;
        return { data, totalCount: data.length };
      },
    },
  } as never);
}

/** Two more people in the Hip clinic: a surgeon holding a seat, and the owner, who holds none. */
const HIP_SURGEON: OtherMember = { userId: "user_vitesthipsurgeon", firstName: "Jane", lastName: "Smith" };
const HIP_OWNER: OtherMember = { userId: "user_vitesthipowner", firstName: "Olive", lastName: "Owner" };

function fakeOrgId() {
  return `org_test_${randomBytes(8).toString("hex")}`;
}

const createdClinicIds: string[] = [];
const createdVideoIds: string[] = [];
const orgActive = fakeOrgId();
const orgPending = fakeOrgId();
const orgManaged = fakeOrgId();
const orgHip = fakeOrgId();
const orgGrace = fakeOrgId();
const orgGraceOver = fakeOrgId();
const orgHospital = fakeOrgId();
const DAY_MS = 86_400_000;
/** A published Hip video made here, so the procedure picker has one thing whose category is known. */
const hipVideoTitle = `Vitest pages hip video ${randomBytes(4).toString("hex")}`;

beforeAll(async () => {
  const clinics: Prisma.ClinicCreateInput[] = [
    { name: "Vitest pages clinic (active)", clerkOrgId: orgActive, status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 2 },
    { name: "Vitest pages clinic (pending)", clerkOrgId: orgPending, status: "PENDING", categories: ["KNEE", "SHOULDER"], surgeonSeats: 1 },
    { name: "Vitest pages clinic (managed)", clerkOrgId: orgManaged, status: "ACTIVE", categories: ["SPINE"], surgeonSeats: 4, managedByPulse: true },
    { name: "Vitest pages clinic (hip)", clerkOrgId: orgHip, status: "ACTIVE", categories: ["HIP"], surgeonSeats: 1 },
    // A payment failed: one clinic still inside its grace period, one whose grace ran out yesterday.
    { name: "Vitest pages clinic (grace)", clerkOrgId: orgGrace, status: "PAST_DUE", graceEndsAt: new Date(Date.now() + 5 * DAY_MS), categories: ["KNEE"], surgeonSeats: 1, practiceType: "CLINIC" },
    { name: "Vitest pages clinic (grace over)", clerkOrgId: orgGraceOver, status: "PAST_DUE", graceEndsAt: new Date(Date.now() - DAY_MS), categories: ["KNEE"], surgeonSeats: 1, practiceType: "CLINIC" },
    { name: "Vitest pages clinic (hospital)", clerkOrgId: orgHospital, status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 2, practiceType: "HOSPITAL" },
  ];
  for (const data of clinics) {
    const clinic = await prisma.clinic.create({ data, select: { id: true } });
    createdClinicIds.push(clinic.id);
  }

  const video = await prisma.video.create({
    data: { title: hipVideoTitle, category: "HIP", videoUrl: "https://example.com/vitest.mp4", isPublished: true, isPlaceholder: true },
    select: { id: true },
  });
  createdVideoIds.push(video.id);

  // Two links for the Hip clinic: one written the way every link was before the
  // first-play rule (no policy, so the database makes it FIXED), played twice,
  // and one made now, not yet played. The links page has to describe each by
  // the rule it was made under.
  const hipClinic = createdClinicIds[3];
  // The Hip clinic's seats: the signed-in admin and one surgeon. Its owner holds none.
  await prisma.clinic.update({
    where: { id: hipClinic },
    data: {
      surgeonSeats: 3,
      ownerClerkUserId: HIP_OWNER.userId,
      seatAllocations: {
        create: [
          { clerkUserId: "user_vitest", syncState: "SYNCED" },
          { clerkUserId: HIP_SURGEON.userId, syncState: "SYNCED", displayName: "Jane Smith, PA-C" },
        ],
      },
    },
  });
  await prisma.share.create({
    data: { code: `p${randomBytes(5).toString("hex").slice(0, 9)}`, clinicId: hipClinic, videoId: video.id, expiresAt: new Date(Date.now() + 60 * 86_400_000), viewCount: 2 },
  });
  await createShare(hipClinic, video.id);
});

beforeEach(() => {
  vi.resetAllMocks();
});

afterAll(async () => {
  await prisma.share.deleteMany({ where: { OR: [{ clinicId: { in: createdClinicIds } }, { videoId: { in: createdVideoIds } }] } });
  await prisma.qrCode.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.video.deleteMany({ where: { id: { in: createdVideoIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

/**
 * Put a page inside the admin layout, as a real request does: since
 * 2026-12-04 the frame (rail, top bar, pills, the failed-payment line) is
 * drawn by the layout (AdminChrome), not by the page.
 */
async function inLayout(page: React.ReactElement) {
  return renderToStaticMarkup(await AdminLayout({ children: page, params: Promise.resolve({}) } as never));
}

/** Render one route the way the server does, and return its HTML. */
async function render(page: () => Promise<React.ReactElement>, path: string) {
  currentPath = path;
  return inLayout(await page());
}

/** Render a list page opened on one item, the way an address like /admin/people?person=... does. */
async function renderWith(page: (props: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactElement>, path: string, params: Record<string, string>) {
  currentPath = path;
  return inLayout(await page({ searchParams: Promise.resolve(params) }));
}

/** A page's HTML after the shell's top bar (which holds the library search box), so a check about the page's own forms is about the page. */
function afterTopBar(html: string): string {
  const end = html.indexOf("</header>");
  expect(end).toBeGreaterThan(-1);
  return html.slice(end);
}

/** The words that only belong on /admin/billing (the headings of its plan and estimate cards). */
const PLAN_WORDS = ["Your plan", "Seats", "per seat"];

/** True when the page shows a dollar amount. "$" alone is not enough: React's own form script contains "$$". */
function showsAnAmount(html: string) {
  return /\$\d/.test(html);
}

describe("an admin or owner holding no seat (2026-12-02: shut out of the library only)", () => {
  it("still opens every admin page, Billing and People included, as an admin and as the account owner", async () => {
    const activeClinic = createdClinicIds[0];
    // The Active clinic gives user_vitest no seat.
    expect(await prisma.seatAllocation.count({ where: { clinicId: activeClinic, clerkUserId: "user_vitest" } })).toBe(0);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {}); // the stand-in has no invitation list; People says so
    try {
      for (const owner of [null, "user_vitest"]) {
        await prisma.clinic.update({ where: { id: activeClinic }, data: { ownerClerkUserId: owner } });
        await prisma.seatAllocation.deleteMany({ where: { clinicId: activeClinic } });
        for (const [page, path, mark] of [
          [AdminOverviewPage, "/admin", 'aria-label="Clinic admin"'],
          [LinksPage, "/admin/links", ">Create link<"],
          [BillingPage, "/admin/billing", "Billing"],
          [BrandingPage, "/admin/branding", "Clinic branding</h1>"],
          [PeoplePage, "/admin/people", "Seats"],
        ] as const) {
          signInAs(orgActive, "admin", "Vitest pages clinic (active)");
          const html = await render(page as () => Promise<React.ReactElement>, path);
          expect(html, `${path} as ${owner ? "the owner" : "an admin"}`).toContain(mark);
          expect(html).not.toContain("You do not have a seat at");
          expect(html).not.toContain("This page is for your clinic");
        }
      }
    } finally {
      quiet.mockRestore();
      await prisma.clinic.update({ where: { id: activeClinic }, data: { ownerClerkUserId: null } });
      // Put the clinic back as it was.
      await prisma.seatAllocation.deleteMany({ where: { clinicId: activeClinic } });
      await prisma.clinicNote.deleteMany({ where: { clinicId: activeClinic } });
    }
  });
});

describe("a member", () => {
  it("gets the admins-only page on every admin route, with no admin content and no admin navigation", async () => {
    for (const [page, path] of [
      [AdminOverviewPage, "/admin"],
      [LinksPage, "/admin/links"],
      [BillingPage, "/admin/billing"],
      [BrandingPage, "/admin/branding"],
    ] as const) {
      signInAs(orgActive, "member", "Vitest pages clinic (active)");
      const html = await render(page, path);
      expect(html).toContain("This page is for your clinic");
      expect(html).not.toContain('aria-label="Clinic admin"');
      // Nor the icon that opens the admin menu.
      expect(html).not.toContain('aria-controls="admin-menu"');
      expect(html).not.toContain(">Create link<");
      expect(html).not.toContain("Save branding");
      for (const word of PLAN_WORDS) expect(html).not.toContain(word);
      expect(showsAnAmount(html)).toBe(false);
    }
  });
});

describe("an admin of a PENDING clinic", () => {
  it("reaches Billing and sees the plan there, with the status explained", async () => {
    signInAs(orgPending, "admin", "Vitest pages clinic (pending)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).toContain("Vitest pages clinic (pending)");
    expect(html).toContain("Pending");
    expect(html).toContain("Your plan");
    expect(html).toContain("Knee");
    expect(html).toContain("Shoulder");
    expect(html).toMatch(/0 of 1 in use|1 seat/);
    // "Total" since 2026-11-30, and no "estimate, not an invoice" sentence.
    expect(html).toContain(">Total<");
    expect(html).not.toContain("not an invoice");
    expect(html).not.toContain("nothing has been charged");
    // The navigation is there, and Billing is marked as the current page.
    expect(html).toContain('aria-label="Clinic admin"');
    // React writes attributes in prop order, and Link puts href last, so the mark comes before the address.
    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin\/billing"/);
  });

  it("gets 'Choose a plan first' on People, with a way to Billing and no way to invite anyone", async () => {
    signInAs(orgPending, "admin", "Vitest pages clinic (pending)");
    const html = await render(PeoplePage, "/admin/people");
    expect(html).toContain("Choose a plan first");
    expect(html).toContain('href="/admin/billing"');
    expect(html).not.toContain("Send invitation");
    expect(html).not.toContain("Invite someone");
    expect(html.match(/<main\b/g)).toHaveLength(1);
  });

  it("can still remove someone from People while closed, and nothing else: no seats, admin switches, names or invitations", async () => {
    signInAs(orgPending, "admin", "Vitest pages clinic (pending)", [HIP_SURGEON]);
    const html = await render(PeoplePage, "/admin/people");
    expect(html).toContain("Choose a plan first");
    expect(html).toContain("Remove someone who has left");
    expect(html).toContain("Jane Smith");
    expect(html).toContain(">Remove from clinic<");
    // The person looking is never offered to themselves.
    expect(html).not.toContain("Vi Test");
    expect(html).not.toContain("Member with admin</option>");
    expect(html).not.toContain("Give a seat");
    expect(html).not.toContain("Invite someone");
  });

  it("shows no removal list on a closed clinic with nobody else in it", async () => {
    signInAs(orgPending, "admin", "Vitest pages clinic (pending)");
    const html = await render(PeoplePage, "/admin/people");
    expect(html).not.toContain("Remove someone who has left");
  });

  it("gets the closed-clinic page on the overview, Shared links and Branding, with a way to Billing, no links workspace, and one main landmark", async () => {
    for (const [page, path] of [
      [AdminOverviewPage, "/admin"],
      [LinksPage, "/admin/links"],
      [BrandingPage, "/admin/branding"],
    ] as const) {
      signInAs(orgPending, "admin", "Vitest pages clinic (pending)");
      const html = await render(page, path);
      expect(html).toContain("Choose a plan to start");
      expect(html).toContain('href="/admin/billing"');
      expect(html).toContain("Go to billing");
      expect(html).not.toContain(">Create link<");
      expect(html).not.toContain("Save branding");
      expect(html).not.toContain("Seats");
      // The frame is the page's main landmark; the closed-clinic message inside it must not add a second one.
      expect(html.match(/<main\b/g)).toHaveLength(1);
      // The row of admin pills is there on a closed clinic too, with Billing one tap away (Evan, 2026-12-03).
      expect(html.match(/<nav aria-label="Clinic admin"/g)).toHaveLength(1);
      expect(html).toMatch(/<nav aria-label="Clinic admin"[\s\S]*href="\/admin\/billing"/);
    }
  });
});

describe("an admin of an ACTIVE clinic", () => {
  it("gets the overview on /admin: what needs a look, never Inbox, no counts of links, no links workspace and no plan words", async () => {
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(AdminOverviewPage, "/admin");
    expect(html).toContain("Overview");
    expect(html).not.toContain("Inbox");
    // Nothing waits at this clinic, and the page says so and where links are made.
    expect(html).toContain("Nothing needs a look right now.");
    // No usage numbers for clinics (2026-10-08, and the play starts taken off on 2026-11-16), and no word of cancelling a link, which clinics cannot do.
    expect(html).not.toContain("Play starts");
    expect(html).not.toContain("play start");
    expect(html).not.toContain("cancelled");
    // The counts of links and the newest links came off with the new design: no list of past links, and no numbers.
    expect(html).not.toContain("Working right now");
    expect(html).not.toContain("Made in the last 30 days");
    expect(html).not.toContain("Newest links");
    expect(html).not.toContain("all links");
    for (const href of ["/admin/links", "/admin/people", "/admin/billing"]) expect(html).toContain(`href="${href}"`);
    // No Reports section, in the navigation or the cards: clinics get no reports (Van, 2026-10-08).
    expect(html).not.toContain('href="/admin/reports"');
    expect(html).not.toContain(">Reports<");
    expect(html).not.toContain(">Coming<");
    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin"/);
    expect(html).not.toContain(">Create link<");
    for (const word of PLAN_WORDS) expect(html).not.toContain(word);
    expect(showsAnAmount(html)).toBe(false);
  });

  it("gets the links workspace on /admin/links, with no list of past links and no plan words", async () => {
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(LinksPage, "/admin/links");
    expect(html).toContain("Shared links");
    expect(html).toContain("New patient link");
    expect(html).toContain(">Procedure<");
    expect(html).toContain(">From<");
    // Two equal tabs across the top (Evan, 2026-11-20), each a real link; the patient link's tab is open first.
    expect(html).toMatch(/aria-current="page"[^>]*>Temporary patient link</);
    expect(html).toContain('href="/admin/links?tab=qr"');
    expect(html).toContain(">Permanent QR code<");
    expect(html).not.toContain("New printed code");
    expect(html).not.toContain("Existing links");
    expect(html).not.toContain("Cancel link");
    // Nothing can be made here yet (no seats, or nothing on the plan to share), and the page says why and where to fix it.
    expect(html).toMatch(/Nobody in your clinic holds a seat yet|categories on your clinic/);
    expect(html).toMatch(/href="\/admin\/(people|billing)"/);
    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin\/links"/);
    for (const word of PLAN_WORDS) expect(html).not.toContain(word);
    expect(showsAnAmount(html)).toBe(false);
  });

  it("opens the printed codes on the Permanent QR code tab, from ?tab=qr or an address naming a code, still with no patient links", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
    const cases: Record<string, string>[] = [{ tab: "qr" }, { code: "not-a-real-id" }];
    for (const params of cases) {
      const html = await renderWith(LinksPage, "/admin/links", params);
      expect(html).toMatch(/aria-current="page"[^>]*>Permanent QR code</);
      expect(html).toContain("Printed codes");
      expect(html).toContain("New code");
      // No codes yet at this clinic: the new code form is what the detail shows.
      expect(html).toContain("New printed code");
      expect(html).not.toContain(">Create link<");
      expect(html).not.toContain("/watch/");
    }
  });

  it("is offered only the procedures in the categories on its plan in the picker", async () => {
    // Knee-only clinic: the Hip video made above is not offered.
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const kneeHtml = await render(LinksPage, "/admin/links");
    expect(kneeHtml).not.toContain(hipVideoTitle);

    // Hip clinic: it is, with its placeholder mark and its Create button.
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
    const hipHtml = await render(LinksPage, "/admin/links");
    expect(hipHtml).toContain(hipVideoTitle);
    expect(hipHtml).toContain("(placeholder)");
    expect(hipHtml).toContain(">Create link<");
  });

  it("asks which doctor every link is from, with nothing picked in advance", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
    const html = await render(LinksPage, "/admin/links");
    // Both dropdowns open on their "Choose..." line, which cannot be sent: nothing is picked for the admin.
    expect(html).toMatch(/<select id="link-from"[^>]*>(<option value="" disabled="" selected="">|<option selected="" value="" disabled="">|<option value="" selected="" disabled="">)Choose a doctor/);
    expect(html).not.toMatch(/<select id="link-from"[\s\S]*?<option[^>]*selected=""[^>]*value="user_/);
    expect(html).not.toContain("Links are from");
    expect(html).toContain(">Create link<");
    // Only people holding a seat are offered: the owner, who holds none, is not.
    expect(html).not.toContain(HIP_OWNER.userId);
  });

  it("says how long a new link works, in the words createShare uses, and lists none of the links already made", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
    const html = await render(LinksPage, "/admin/links");
    expect(html).toMatch(/Stops working \d+ days? after the first play/);
    // The Hip clinic has two links (made above); the page shows neither.
    expect(html).not.toContain("2 play starts");
    expect(html).not.toContain("Not played yet");
    expect(html).not.toContain("/watch/");
  });

  it("says links cannot be made when a link setting is out of range, instead of failing", async () => {
    // A number past the limit can only get there by a hand edit; the page must still draw.
    const hipClinic = createdClinicIds[3];
    await prisma.clinic.update({ where: { id: hipClinic }, data: { viewDaysOverride: 366 } });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
      const html = await render(LinksPage, "/admin/links");
      expect(html).toContain("Links cannot be made right now");
      expect(html).toContain("Ask Pulse 3D");
      expect(html).not.toContain("after the first play");
      // The rest of the page is still there: the procedure and its button, which says why when pressed (and the action refuses too).
      expect(html).toContain(hipVideoTitle);
      expect(html).toContain(">Create link<");
      expect(quiet).toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
      await prisma.clinic.update({ where: { id: hipClinic }, data: { viewDaysOverride: null } });
    }
  });

  it("lists none of the clinic's patient links on the overview, and no play numbers", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await render(AdminOverviewPage, "/admin");
    // The Hip clinic has links (made above); the overview names none of them and counts nothing about them.
    expect(html).not.toContain("Not played yet");
    expect(html).not.toContain("if never played");
    expect(html).not.toContain("play start");
    expect(html).not.toContain("/watch/");
  });

  it("sees the plan's total on Billing", async () => {
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).toContain("Active");
    expect(html).toMatch(/0 of 2 in use|2 seats/);
    expect(html).toContain(">Total<");
    expect(html).toContain("per month");
    expect(html).toContain("Test mode, no card is charged");
    expect(showsAnAmount(html)).toBe(true);
    expect(html).not.toContain("not an invoice");
    expect(html).not.toContain("managed by Pulse 3D");
  });

  it("gets the Branding page: the name and logo forms, the colour, font and phone form, and no box to type a logo address", async () => {
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(BrandingPage, "/admin/branding");

    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin\/branding"/);
    // The name and the logo are changed here, on our own forms: the clinic's name in its box, and a file box for pictures only.
    expect(html).toContain(">Clinic branding<");
    expect(html).toContain("No logo yet");
    expect(html).toMatch(/<input id="clinic-name"[^>]*value="Vitest pages clinic \(active\)"/);
    expect(html).toMatch(/<input[^>]*name="logo"[^>]*type="file"|<input[^>]*type="file"[^>]*name="logo"/);
    expect(html).toContain('accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"');
    expect(html).toContain("Upload logo");
    expect(html).not.toContain("Update profile");
    // The form: one colour (swatches and a hex box), the six fonts as one group of radio buttons (no dropdown, Evan, 2026-11-30), the phone.
    expect(html).toContain('aria-label="Brand colour as a hex code"');
    expect(html.match(/<input type="radio"[^>]*name="clinicFontChoice"[^>]*value="(inter|open-sans|source-sans|montserrat|nunito-sans|merriweather)"/g)).toHaveLength(6);
    expect(html).not.toContain('id="clinic-font"');
    // Dark or light: two choices, and a clinic that never chose opens on Light (the default since 2026-11-18).
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Light</);
    expect(html).toMatch(/role="radio" aria-checked="false"[^>]*>Dark</);
    expect(html).toContain('id="clinic-phone"');
    expect(html).toContain(">Save<");
    // The phone beside the form shows the patient page, with its "for education only" box.
    expect(html).toContain("I understand this video is for education only.");
    // Only Pulse staff can type a logo address, and the clinic never sends its own id.
    expect(html).not.toContain('name="logoUrl"');
    expect(html).not.toContain('name="clinicId"');
    // No plan or price words here either.
    for (const word of PLAN_WORDS) expect(html).not.toContain(word);
    expect(html.match(/<main\b/g)).toHaveLength(1);
  });

  it("wears its own branding on every admin page: colour and font on the shell, its name in the banner", async () => {
    await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandColor: "#7a1f2b", brandFont: "montserrat", phone: "8015550123" } });
    try {
      for (const [page, path] of [
        [AdminOverviewPage, "/admin"],
        [LinksPage, "/admin/links"],
        [BrandingPage, "/admin/branding"],
      ] as const) {
        signInAs(orgActive, "admin", "Vitest pages clinic (active)");
        const html = await render(page, path);
        // A dark red reads on the white screens as it is, so the shell carries the clinic's own colour, not the Pulse teal.
        expect(html).toContain("--brand-accent:#7a1f2b");
        expect(html).not.toContain("--brand-accent:#2a829b");
        // The clinic's own font on the console, and so no Schibsted Grotesk headings.
        expect(html).toContain("font-montserrat");
        expect(html).not.toContain("staff-headings");
        // The clinic's name is always in the banner, on every admin page: it labels the logo's link home (the library home, as in the library since 2026-11-20), and stands in as words until the logo has loaded.
        expect(html).toContain('aria-label="Vitest pages clinic (active), library home"');
        expect(html).toMatch(/<header\b[\s\S]*?Vitest pages clinic \(active\)[\s\S]*?<\/header>/);
        // The side rail (closed when the server draws it, with one Admin link), and the row of admin pills with this page marked, and the way to the library.
        expect(html.match(/<nav [^>]*aria-label="Menu"/g)).toHaveLength(1);
        expect(html.match(/<nav aria-label="Clinic admin"/g)).toHaveLength(1);
        // React writes attributes in prop order, and Link puts href last, so the mark comes before the address.
        expect(html).toMatch(new RegExp(`aria-current="page"[^>]*href="${path}"`));
        expect(html).toContain('href="/library"');
      }
      // The Branding form opens on what is saved.
      signInAs(orgActive, "admin", "Vitest pages clinic (active)");
      const branding = await render(BrandingPage, "/admin/branding");
      expect(branding).toContain('value="#7a1f2b"');
      expect(branding).toContain('value="(801) 555-0123"');
    } finally {
      await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandColor: null, brandFont: null, phone: null } });
    }
  });

  it("a clinic that chose dark gets dark screens, for its admin and its members alike, and no other clinic does", async () => {
    await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandTheme: "dark" } });
    try {
      for (const [page, path] of [
        [AdminOverviewPage, "/admin"],
        [LinksPage, "/admin/links"],
        [BillingPage, "/admin/billing"],
      ] as const) {
        signInAs(orgActive, "admin", "Vitest pages clinic (active)");
        const html = await render(page, path);
        // The mode is on the shell's outermost element, written by the server: nothing is switched after the page loads.
        expect(html).toMatch(/^<div data-theme="dark"/);
        expect(html).not.toContain('data-theme="light"');
        // The Pulse look on a dark ground is the Pulse teal, and the link shade is the pale blue, not the deep teal used on white.
        expect(html).toContain("--brand-accent:#2a829b");
        expect(html).toContain("--brand-accent-bright:#5fb8d4");
        expect(html).not.toContain("--brand-accent-bright:#1e5668");
      }

      // A member cannot change it and sees it all the same (here on the page that tells them admin is not for them).
      signInAs(orgActive, "member", "Vitest pages clinic (active)");
      expect(await render(AdminOverviewPage, "/admin")).toMatch(/^<div data-theme="dark"/);

      // The Branding form opens on Dark.
      signInAs(orgActive, "admin", "Vitest pages clinic (active)");
      const branding = await render(BrandingPage, "/admin/branding");
      expect(branding).toMatch(/role="radio" aria-checked="true"[^>]*>Dark</);
      // Two marks, both dark: the admin layout's wrapper and the frame it draws (AdminChrome). The form's preview of the patient page is light, so it adds none.
      expect(branding.match(/data-theme="dark"/g)).toHaveLength(2);

      // Another clinic, asked in the same breath, is light: it never chose, and light is the default.
      signInAs(orgManaged, "admin", "Vitest pages clinic (managed)");
      const other = await render(BillingPage, "/admin/billing");
      expect(other).toMatch(/^<div data-theme="light"/);
      expect(other).not.toContain('data-theme="dark"');
    } finally {
      await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandTheme: null } });
    }
  });

  it("falls back to light for a stored mode it does not understand, and the junk never reaches the page", async () => {
    await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandTheme: 'sepia" onload="x' } });
    try {
      signInAs(orgActive, "admin", "Vitest pages clinic (active)");
      const html = await render(AdminOverviewPage, "/admin");
      expect(html).toMatch(/^<div data-theme="light"/);
      expect(html).not.toContain("sepia");
    } finally {
      await prisma.clinic.update({ where: { id: createdClinicIds[0] }, data: { brandTheme: null } });
    }
  });

  it("with no branding set, gets the default: the Pulse colours in light, in the staff fonts with Schibsted Grotesk headings", async () => {
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(AdminOverviewPage, "/admin");
    expect(html).toMatch(/^<div data-theme="light"/);
    // The frame (drawn by the layout since 2026-12-04, inside its wrapper) carries the staff heading font.
    expect(html).toMatch(/<div data-theme="light" class="[^"]*staff-headings/);
    expect(html).toContain("--brand-accent:#1e5668");
    expect(html).toContain("--brand-accent-bright:#1e5668");
    // The dark-ground shades ride along, for the video player, which is black in both modes.
    expect(html).toContain("--brand-dark-accent-bright:#5fb8d4");
    expect(html).not.toMatch(/font-(merriweather|open-sans|source-sans|montserrat|nunito-sans)/);
  });
});

describe("a clinic whose payment failed", () => {
  it("stays open inside its grace period: the overview works, and Billing says the payment failed and until when", async () => {
    signInAs(orgGrace, "admin", "Vitest pages clinic (grace)");
    const overview = await render(AdminOverviewPage, "/admin");
    // The overview works (not the closed page), with the one line pointing to Billing (audit finding C7).
    expect(overview).not.toContain("Go to billing");
    expect(overview).toContain(PAYMENT_FAILED_NOTICE);

    const billing = await render(BillingPage, "/admin/billing");
    expect(billing).toContain("Payment failed");
    expect(billing).toContain("still open for now");
    expect(billing).toContain("They stay open until");
    expect(billing).toContain("Mountain Time");
  });

  it("is closed everywhere but Billing once the grace period is over", async () => {
    signInAs(orgGraceOver, "admin", "Vitest pages clinic (grace over)");
    const overview = await render(AdminOverviewPage, "/admin");
    expect(overview).toContain("last payment did not go through");
    expect(overview).toContain("Go to billing");

    const billing = await render(BillingPage, "/admin/billing");
    expect(billing).toContain("Past due");
    expect(billing).not.toContain("still open for now");
    expect(billing).toContain("Your plan");
  });
});

describe("the failed-payment notice (audit finding C7, 2026-12-03)", () => {
  beforeEach(() => {
    returnChecks.length = 0;
  });

  it("is on every admin page but Billing for an admin of a clinic whose payment failed, linking to Billing, with no amount or date", async () => {
    for (const [page, path] of [
      [AdminOverviewPage, "/admin"],
      [LinksPage, "/admin/links"],
      [PeoplePage, "/admin/people"],
      [BrandingPage, "/admin/branding"],
    ] as const) {
      signInAs(orgGrace, "admin", "Vitest pages clinic (grace)");
      const html = await render(page, path);
      expect(html).toContain(PAYMENT_FAILED_NOTICE);
      const line = html.slice(html.indexOf(PAYMENT_FAILED_NOTICE) - 400, html.indexOf(PAYMENT_FAILED_NOTICE) + 400);
      expect(line).toContain('href="/admin/billing"');
      expect(line).not.toMatch(/\$\d|Mountain Time|20\d\d/);
    }
    signInAs(orgGrace, "admin", "Vitest pages clinic (grace)");
    const billing = await render(BillingPage, "/admin/billing");
    expect(billing).not.toContain(PAYMENT_FAILED_NOTICE);
    // The check on return is mounted on Billing (with Check with Stripe) and on the other pages (a plain refresh).
    expect(returnChecks.map((props) => props.withStripe)).toEqual([false, false, false, false, true]);
  });

  it("is still shown, beside the closed page, once the grace period is over", async () => {
    signInAs(orgGraceOver, "admin", "Vitest pages clinic (grace over)");
    expect(await render(LinksPage, "/admin/links")).toContain(PAYMENT_FAILED_NOTICE);
  });

  it("is never shown to a member of that clinic, nor to an admin of a clinic whose payments are fine", async () => {
    signInAs(orgGrace, "member", "Vitest pages clinic (grace)");
    expect(await render(AdminOverviewPage, "/admin")).not.toContain(PAYMENT_FAILED_NOTICE);
    for (const org of [orgActive, orgPending, orgManaged]) {
      signInAs(org, "admin", "Vitest pages clinic");
      expect(await render(AdminOverviewPage, "/admin")).not.toContain(PAYMENT_FAILED_NOTICE);
      expect(await render(LinksPage, "/admin/links")).not.toContain(PAYMENT_FAILED_NOTICE);
      await render(BillingPage, "/admin/billing");
    }
    // A healthy clinic's pages, and a member's, carry no check on return at all.
    expect(returnChecks).toEqual([]);
  });
});

describe("the practice type on Billing", () => {
  it("is never asked: a clinic Pulse staff never marked is treated as a clinic, and no question, answer or practice field is on the page", async () => {
    // orgActive was made with the default practice type, UNKNOWN.
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).not.toContain("Which describes your practice?");
    expect(html).not.toContain("Your practice");
    expect(html).not.toContain("You told us");
    expect(html).not.toContain("Answer the question");
    expect(html).not.toContain('name="practiceType"');
    expect(html).not.toContain('value="HOSPITAL"');
    // Nothing about a card form is ever drawn here: the card is entered on Stripe's page.
    expect(html).not.toMatch(/card number/i);
  });

  it("a hospital is told Pulse sets it up, with no picker, no amount shown and no way to change what it is", async () => {
    signInAs(orgHospital, "admin", "Vitest pages clinic (hospital)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).toContain("Set up by Pulse 3D");
    expect(html).toContain("Hospitals and health systems");
    expect(html).toContain("Priced by agreement");
    expect(html).not.toContain("Continue to payment");
    expect(html).not.toContain('name="practiceType"');
    expect(showsAnAmount(html)).toBe(false);
  });

  it("is never shown to a member, who does not see Billing at all", async () => {
    signInAs(orgActive, "member", "Vitest pages clinic (active)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).not.toContain("Which describes your practice?");
    expect(html).not.toContain("Your plan");
  });
});

describe("an admin of a clinic managed by Pulse", () => {
  it("sees the managed message on Billing and no self-serve controls", async () => {
    signInAs(orgManaged, "admin", "Vitest pages clinic (managed)");
    const html = await render(BillingPage, "/admin/billing");
    expect(html).toContain("managed by Pulse 3D");
    expect(html).toContain("invoiced by agreement");
    // No form and no submit button anywhere in the page's own content (below the top bar, whose only form is the library search).
    const content = afterTopBar(html);
    expect(content).not.toContain("<form");
    expect(content).not.toContain('type="submit"');
  });
});

describe("who a link is from, on People and on the pamphlet", () => {
  it("People shows the name patients see for each person holding a seat, and none for the owner without one", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)", [HIP_SURGEON, HIP_OWNER]);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {}); // the stand-in has no invitation list; the page says so
    try {
      const html = await renderWith(PeoplePage, "/admin/people", { person: `person-${HIP_SURGEON.userId}` });
      expect(html).toContain("Patients see: <span");
      expect(html).toContain("Jane Smith, PA-C");
      expect(html).toContain("Change the name patients see for Jane Smith");
      // Everyone is in the list; the surgeon's detail is the one open.
      expect(html).toContain("Vi Test");
      expect(html).toContain("Olive Owner");
      expect(html).toContain("Remove from clinic");
      expect(html).toContain("Holds a seat, so can use the library and send videos to patients");
      // A seat is free and the owner waits: seats never fill themselves (2026-12-02), so the page names who is waiting.
      expect(html).toContain("1 seat is free");
      expect(html).toContain("Olive Owner");
      expect(html).toContain("Seats are never given out by themselves");
      // The owner's detail, opened, has no name for patients: the owner holds no seat, so is waiting for one.
      const owner = await renderWith(PeoplePage, "/admin/people", { person: `person-${HIP_OWNER.userId}` });
      expect(owner).toContain("Waiting for a seat. They cannot open the library until they hold one.");
      expect(owner).not.toContain("Change the name patients see for Olive Owner");
      // Clerk's organization panel is gone: its Members tab went around our seats and its General tab could delete the clinic.
      expect(html).not.toContain("Clinic name and logo");
      expect(html).not.toContain("clerk-heading");
      expect(html).not.toContain("data-clerk-panel");
      expect(html).not.toContain("Change the name patients see for Olive Owner");
    } finally {
      quiet.mockRestore();
    }
  });

  it("the pamphlet names the doctor with the clinic under it (no \"Sent by\"), carries the placeholder mark, and an older link names only the clinic", async () => {
    const hipClinic = createdClinicIds[3];
    const video = createdVideoIds[0];
    const withSender = await createShare(hipClinic, video, { sender: { clerkUserId: HIP_SURGEON.userId, fallbackName: "Dr. Jane Smith" } });
    const older = await createShare(hipClinic, video);

    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await render(() => PrintPage({ params: Promise.resolve({ code: withSender.code }) } as never), `/admin/print/${withSender.code}`);
    // Twice: the sheet carries the pamphlet once per half.
    expect(html.match(/<span class="block">Jane Smith, PA-C<\/span><span class="block">Vitest pages clinic \(hip\)<\/span>/g)).toHaveLength(2);
    expect(html).not.toContain("Sent by");
    expect(html.match(/Placeholder: plays a sample animation, not this procedure/g)).toHaveLength(2);
    // The "for education only" sentence, on each half (the patient page says it with its box instead).
    expect(html.match(/This video is for education only\. It is not medical advice\. Ask your doctor about anything you are unsure of\./g)).toHaveLength(2);

    const olderHtml = await render(() => PrintPage({ params: Promise.resolve({ code: older.code }) } as never), `/admin/print/${older.code}`);
    expect(olderHtml).toContain("From Vitest pages clinic (hip)");
    expect(olderHtml).not.toContain("Sent by");
  });

  it("the pamphlet is not found for a member, or for another clinic's link", async () => {
    const hipClinic = createdClinicIds[3];
    const share = await createShare(hipClinic, createdVideoIds[0]);
    signInAs(orgHip, "member", "Vitest pages clinic (hip)");
    await expect(render(() => PrintPage({ params: Promise.resolve({ code: share.code }) } as never), "/admin/print")).rejects.toThrow("notFound");
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    await expect(render(() => PrintPage({ params: Promise.resolve({ code: share.code }) } as never), "/admin/print")).rejects.toThrow("notFound");
  });
});

describe("the address on a link's page and its pamphlet", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    currentHost = "localhost:3000";
  });

  const printPage = (code: string) => render(() => PrintPage({ params: Promise.resolve({ code }) } as never), `/admin/print/${code}`);

  it("is the fixed address on production, whatever the Host header says, a production vercel.app address included, with no test mark", async () => {
    const { code } = await createShare(createdClinicIds[3], createdVideoIds[0]);
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_URL", "example-app-abc123-team.vercel.app");
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    for (const host of ["evil.example.com", "example-app-abc123-team.vercel.app"]) {
      currentHost = host;
      const html = await printPage(code);
      expect(html).toContain(`${PERMANENT_QR_ORIGIN}/watch/${code}`);
      expect(html).not.toContain(host);
      expect(html.toLowerCase()).not.toContain("test only");

      await render(LinksPage, "/admin/links");
      expect(linkFormProps).toMatchObject({ baseUrl: PERMANENT_QR_ORIGIN });
    }
  });

  it("is a preview's own address on a preview, whatever the Host header says, and the page and both halves of the paper say Test only", async () => {
    const { code } = await createShare(createdClinicIds[3], createdVideoIds[0]);
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_BRANCH_URL", "example-git-branch.vercel.app");
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    for (const host of ["example-git-branch.vercel.app", "evil.example.com"]) {
      currentHost = host;
      const html = await printPage(code);
      expect(html).toContain(`https://example-git-branch.vercel.app/watch/${code}`);
      expect(html).not.toContain("evil.example.com");
      expect(html.match(/Test only: not for patients/g)).toHaveLength(2);
      expect(html).toContain("Never hand it to a patient");

      await render(LinksPage, "/admin/links");
      expect(linkFormProps).toMatchObject({ baseUrl: "https://example-git-branch.vercel.app", blocked: null });
    }
  });

  it("is localhost on a developer's computer, still marked Test only", async () => {
    const { code } = await createShare(createdClinicIds[3], createdVideoIds[0]);
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await printPage(code);
    expect(html).toContain(`http://localhost:3000/watch/${code}`);
    expect(html.match(/Test only: not for patients/g)).toHaveLength(2);
  });

  it("is refused in words when the deployment does not know its own address: no code on the pamphlet, no link can be made", async () => {
    const { code } = await createShare(createdClinicIds[3], createdVideoIds[0]);
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "preview");
    currentHost = "evil.example.com";
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await printPage(code);
    expect(html).toContain("does not know its own address");
    expect(html).not.toContain(code);
    expect(html).not.toContain("evil.example.com");

    const links = await render(LinksPage, "/admin/links");
    expect(links).toContain("does not know its own address");
    expect(linkFormProps).toMatchObject({ baseUrl: "", blocked: expect.stringContaining("does not know its own address") });
  });
});

describe("a paused link a patient has asked about", () => {
  /** A first-play link of the Hip clinic, played 20 days ago with 10 days, so it paused 10 days ago, asked about an hour ago. Its row id names it on the clinic side; its code is returned so the tests can check it never appears there. */
  async function makeAskedAbout(over: Partial<Prisma.ShareUncheckedCreateInput> = {}) {
    const share = await prisma.share.create({
      data: {
        code: `r${randomBytes(5).toString("hex").slice(0, 9)}`,
        clinicId: createdClinicIds[3],
        videoId: createdVideoIds[0],
        expiryPolicy: "FIRST_PLAY",
        firstPlayedAt: new Date(Date.now() - 20 * DAY_MS),
        daysAfterFirstPlay: 10,
        expiresAt: new Date(Date.now() - 10 * DAY_MS),
        renewalRequestedAt: new Date(Date.now() - 60 * 60 * 1000),
        senderName: "Dr. Jane Smith",
        viewCount: 1,
        ...over,
      },
      select: { id: true, code: true },
    });
    return share;
  }

  const reactivate = (id: string) => () => ReactivatePage({ params: Promise.resolve({ id }) } as never);

  it("is listed on the overview under 'Links waiting to be reactivated', with a way to the page that turns it back on", async () => {
    const { id, code } = await makeAskedAbout();
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await renderWith(AdminOverviewPage, "/admin", { item: `request-${id}` });

    expect(html).toContain("A paused link asks to come back");
    expect(html).toContain(hipVideoTitle);
    expect(html).toContain("Dr. Jane Smith");
    // The Confirm form is right there, naming the link by its id, with the same Server Action as the reactivate page.
    expect(html).toContain("Confirm: turn this link back on");
    expect(html).toMatch(/<form[^>]*>[\s\S]*name="shareId"[^>]*value="/);
    expect(html).toContain(`value="${id}"`);
    // The code, which plays the video, is nowhere on the page.
    expect(html).not.toContain(code);
    // Another clinic sees none of it.
    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    const other = await render(AdminOverviewPage, "/admin");
    expect(other).toContain("Nothing needs a look right now.");
    expect(other).not.toContain(id);
  });

  it("gets its own page for the clinic's admin: the details, where it stands, and one Confirm button that is a form, nothing else", async () => {
    const { id, code } = await makeAskedAbout();
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    const html = await render(reactivate(id), `/admin/reactivate/${id}`);

    expect(html).toContain("Turn a link back on");
    expect(html).toContain("Nothing changes until you press Confirm.");
    expect(html).toContain(hipVideoTitle);
    // Labelled as the surgeon, so the name is never read as a patient's.
    expect(html).toMatch(/>Surgeon<\/dt><dd[^>]*>Dr\. Jane Smith</);
    expect(html).not.toContain("Link from");
    // No number about plays on the clinic side.
    expect(html).not.toContain("Play starts");
    expect(html).not.toContain("Not played yet");
    expect(html).toContain("Paused since");
    expect(html).toContain("Confirm: turn this link back on");
    expect(html).toMatch(/<form[^>]*>[\s\S]*name="shareId"[^>]*value="/);
    expect(html).toContain(`value="${id}"`);
    // The form and the page carry the link's id, never its code.
    expect(html).not.toContain(code);
    // The one thing in the page's own content that submits is Confirm (the top bar's only form is the library search).
    const content = afterTopBar(html);
    expect(content.match(/<button[^>]*type="submit"/g)).toHaveLength(1);
    expect(content.match(/<form/g)).toHaveLength(1);
    // The navigation marks the overview, where the waiting list lives.
    expect(html).toMatch(/aria-current="page"[^>]*href="\/admin"/);
  });

  it("offers no Confirm for a link that is working, finished, or made under the older rule, and says why", async () => {
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");

    const { id: working } = await makeAskedAbout({ expiresAt: new Date(Date.now() + 5 * DAY_MS), renewalRequestedAt: null });
    const workingHtml = await render(reactivate(working), `/admin/reactivate/${working}`);
    expect(workingHtml).toContain("Working until");
    expect(workingHtml).not.toContain("Confirm: turn this link back on");

    const { id: finished } = await makeAskedAbout({ renewalsUsed: 10 });
    const finishedHtml = await render(reactivate(finished), `/admin/reactivate/${finished}`);
    expect(finishedHtml).toContain("the maximum");
    expect(finishedHtml).toContain("Make a new link");
    expect(finishedHtml).not.toContain("Confirm: turn this link back on");

    const { id: legacy } = await makeAskedAbout({ expiryPolicy: "FIXED", firstPlayedAt: null, daysAfterFirstPlay: null, renewalRequestedAt: null });
    const legacyHtml = await render(reactivate(legacy), `/admin/reactivate/${legacy}`);
    expect(legacyHtml).toContain("older rule");
    expect(legacyHtml).not.toContain("Confirm: turn this link back on");
  });

  // Decided by Evan on 2026-10-08: a paused link the plan no longer allows is not turned back on.
  it("off the plan: marked on the overview, and its page says why with no Confirm, and offers Add to your plan when the category is for sale", async () => {
    const knee = await prisma.video.create({
      data: { title: `Vitest pages knee video ${randomBytes(4).toString("hex")}`, category: "KNEE", videoUrl: "https://example.com/vitest.mp4", isPublished: true },
      select: { id: true, title: true },
    });
    createdVideoIds.push(knee.id);
    const { id, code } = await makeAskedAbout({ videoId: knee.id }); // the Hip clinic has only Hip on its plan
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");

    const overview = await renderWith(AdminOverviewPage, "/admin", { item: `request-${id}` });
    expect(overview).toContain(knee.title);
    expect(overview).toContain("not on your plan");
    expect(overview).toContain(`href="/admin/reactivate/${id}"`);
    expect(overview).toContain("See why");
    expect(overview).not.toContain("Confirm: turn this link back on");

    const html = await render(reactivate(id), `/admin/reactivate/${id}`);
    expect(html).toContain("This video is no longer on your plan, so this link can&#x27;t be turned back on.");
    expect(html).not.toContain("Confirm: turn this link back on");
    expect(afterTopBar(html).match(/<form/g)).toBeNull();
    expect(html).not.toContain(code);
    // The shared testing database decides whether Knee is for sale; the page has to agree with it.
    const config = await prisma.categoryConfig.findUnique({ where: { category: "KNEE" } });
    if (config?.sellable === false) {
      expect(html).not.toContain("Add to your plan");
    } else {
      expect(html).toContain('href="/admin/billing?add=knee#change"');
      expect(html).toContain("Add to your plan");
    }
  });

  it("a placeholder the clinic is no longer shown: marked on the overview, and its page says why with no Confirm", async () => {
    const hipClinic = createdClinicIds[3];
    const { id } = await makeAskedAbout(); // the Hip video is a placeholder
    await prisma.clinic.update({ where: { id: hipClinic }, data: { showPlaceholders: false } });
    try {
      signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
      const overview = await renderWith(AdminOverviewPage, "/admin", { item: `request-${id}` });
      expect(overview).toContain("Placeholder videos are hidden for your clinic");
      expect(overview).not.toContain("Confirm: turn this link back on");

      const html = await render(reactivate(id), `/admin/reactivate/${id}`);
      expect(html).toContain("your clinic is set to use finished animations only, so this link can&#x27;t be turned back on.");
      expect(html).not.toContain("Confirm: turn this link back on");
      expect(html).not.toContain("Add to your plan");
    } finally {
      await prisma.clinic.update({ where: { id: hipClinic }, data: { showPlaceholders: true } });
    }
  });

  it("is not found at an address with the link's code in it, the way addresses were before (none was ever emailed)", async () => {
    const { code } = await makeAskedAbout();
    signInAs(orgHip, "admin", "Vitest pages clinic (hip)");
    await expect(render(reactivate(code), `/admin/reactivate/${code}`)).rejects.toThrow("notFound");
  });

  it("is admins-only, not found for another clinic's admin, and closed with a reason for a clinic that is not open", async () => {
    const { id } = await makeAskedAbout();

    signInAs(orgHip, "member", "Vitest pages clinic (hip)");
    const member = await render(reactivate(id), `/admin/reactivate/${id}`);
    expect(member).toContain("This page is for your clinic");
    expect(member).not.toContain("Confirm");

    signInAs(orgActive, "admin", "Vitest pages clinic (active)");
    await expect(render(reactivate(id), `/admin/reactivate/${id}`)).rejects.toThrow("notFound");

    signInAs(orgPending, "admin", "Vitest pages clinic (pending)");
    const pending = await render(reactivate(id), `/admin/reactivate/${id}`);
    expect(pending).toContain("Links cannot be turned back on while your clinic is not open");
    expect(pending).toContain("Choose a plan to start");
    expect(pending).toContain('href="/admin/billing"');
    expect(pending).not.toContain("Confirm");
  });
});

describe("a printed code's name, on the staff pages only", () => {
  const orgNamed = fakeOrgId();
  let clinicId = "";
  let namedId = "";
  let plainId = "";
  let namedVideoTitle = "";
  let plainVideoTitle = "";
  const NAME = "Front desk pamphlet";

  beforeAll(async () => {
    clinicId = (
      await prisma.clinic.create({
        data: { name: "Vitest pages clinic (named codes)", clerkOrgId: orgNamed, status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 2, seatAllocations: { create: [{ clerkUserId: "user_vitest", syncState: "SYNCED" }] } },
        select: { id: true },
      })
    ).id;
    createdClinicIds.push(clinicId);
    const makeVideo = async () => {
      const title = `Vitest pages named-code video ${randomBytes(4).toString("hex")}`;
      const made = await prisma.video.create({ data: { title, category: "KNEE", videoUrl: "https://example.com/vitest.mp4", isPublished: true }, select: { id: true } });
      createdVideoIds.push(made.id);
      return { id: made.id, title };
    };
    const [one, two] = [await makeVideo(), await makeVideo()];
    namedVideoTitle = one.title;
    plainVideoTitle = two.title;
    // Made-up codes, straight into the table: what the pages draw is the point here, not how a code is made.
    const row = (videoId: string, label: string | null) => ({
      code: randomBytes(16).toString("hex").slice(0, 25),
      clinicId,
      videoId,
      senderUserId: "user_vitest",
      senderFallbackName: "Vi Test",
      liveKey: `${clinicId}:${videoId}:user_vitest`,
      label,
    });
    namedId = (await prisma.qrCode.create({ data: row(one.id, NAME), select: { id: true } })).id;
    plainId = (await prisma.qrCode.create({ data: row(two.id, null), select: { id: true } })).id;
  });

  it("leads the code's line in the Printed codes list, with the procedure under it; a code without one looks as before", async () => {
    signInAs(orgNamed, "admin", "Vitest pages clinic (named codes)");
    const html = await renderWith(LinksPage, "/admin/links", { tab: "qr" });
    expect(html).toContain(NAME);
    // The named code's line: the name first, then the procedure and who it is from.
    expect(html.indexOf(NAME)).toBeLessThan(html.indexOf(namedVideoTitle));
    expect(html).toContain(`${namedVideoTitle} · Vi Test`);
    // The plain code: its procedure as its title, and just who it is from under it.
    expect(html).toContain(plainVideoTitle);
    expect(html).not.toContain(`${plainVideoTitle} · `);
  });

  it("heads the code's detail, with the box to change it and the procedure in the facts", async () => {
    signInAs(orgNamed, "admin", "Vitest pages clinic (named codes)");
    const html = await renderWith(LinksPage, "/admin/links", { code: namedId });
    expect(html).toContain("Name (optional)");
    expect(html).toContain(`value="${NAME}"`);
    expect(html).toContain('maxLength="60"');
    expect(html).toContain("Never a patient&#x27;s name.");
    expect(html).toContain(">Save name<");
    expect(html).toContain(">Procedure<");

    // The New code form has the same box, empty.
    const fresh = await renderWith(LinksPage, "/admin/links", { item: "new-code" });
    expect(fresh).toContain('id="code-name"');
  });

  it("names the code on the overview's Printed code made item", async () => {
    signInAs(orgNamed, "admin", "Vitest pages clinic (named codes)");
    const html = await render(AdminOverviewPage, "/admin");
    expect(html).toContain("Printed code made");
    expect(html).toContain(`${NAME} · ${namedVideoTitle}`);
  });

  it("shows on the print page's on-screen bar only, never on the sheet that prints", async () => {
    signInAs(orgNamed, "admin", "Vitest pages clinic (named codes)");
    const html = renderToStaticMarkup(await PrintedCodePage({ params: Promise.resolve({ id: namedId }) } as never));
    const sheet = html.indexOf('class="sheet');
    expect(sheet).toBeGreaterThan(-1);
    // Once, in the bar above the sheet, which is print:hidden.
    expect(html.split(NAME)).toHaveLength(2);
    expect(html.indexOf(NAME)).toBeLessThan(sheet);
    // The bar that holds it is the first print:hidden part of the page (the toolbar).
    const bar = html.indexOf("print:hidden");
    expect(bar).toBeGreaterThan(-1);
    expect(bar).toBeLessThan(html.indexOf(NAME));
    expect(html.slice(bar, html.indexOf(NAME))).toContain("Back to shared links");
    expect(html.slice(sheet)).not.toContain(NAME);
    // A code with no name: nothing extra on the bar.
    const plain = renderToStaticMarkup(await PrintedCodePage({ params: Promise.resolve({ id: plainId }) } as never));
    expect(plain).toContain("Back to shared links");
  });
});
