import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import type { SeatedPerson } from "@/lib/seat-changes";
import { seatSummary } from "@/lib/seats";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import PulseClinicPage from "./page";
import { ROSTER_LIMIT, SeatRoster } from "./SeatRoster";

/**
 * The People tab's "who holds each seat" roster on a clinic's /pulse page,
 * drawn on the server with Clerk replaced by the in-memory stand-in and the
 * real test database. Pulse staff see who holds a seat (with owner, admin or
 * member), who is waiting, invitations holding a seat and how many are free;
 * everyone else gets not-found. Read-only: no button in the roster.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  usePathname: () => "/pulse",
  useSearchParams: () => new URLSearchParams(),
}));
vi.setConfig({ testTimeout: 30_000 });

const TOKEN = `zzroster${randomBytes(4).toString("hex")}`;
const STAFF = `user_${TOKEN}_staff`;
const ORG = `org_${TOKEN}`;
const EMPTY_ORG = `org_${TOKEN}_empty`;
const OWNER = `user_${TOKEN}_owner`;
const ADMIN = `user_${TOKEN}_admin`;
const MEMBER = `user_${TOKEN}_member`;
const WAITER = `user_${TOKEN}_waiter`;
let clinicId = "";
let emptyClinicId = "";
let holdId = "";

const page = (id: string) => PulseClinicPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);

function setUpClerk() {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF);
  fakeClerk.addOrg(ORG, "Roster clinic", [
    { userId: OWNER, firstName: "Olive", lastName: "Owner", identifier: "olive@example.test", role: "org:admin", joinedAt: 1 },
    { userId: ADMIN, firstName: "Adam", lastName: "Admin", identifier: "adam@example.test", role: "org:admin", joinedAt: 2 },
    { userId: MEMBER, firstName: "Mia", lastName: "Member", identifier: "mia@example.test", role: "org:member", joinedAt: 3 },
    { userId: WAITER, firstName: "Walt", lastName: "Waiting", identifier: "walt@example.test", role: "org:member", joinedAt: 4 },
  ]);
  // An invitation sent from People: it carries the hold's id, as inviteSomeone() makes it.
  fakeClerk.invitations(ORG).push({
    id: `orginv_${TOKEN}`,
    organizationId: ORG,
    emailAddress: "invited@example.test",
    role: "org:member",
    status: "pending",
    publicMetadata: { seatHold: holdId },
    createdAt: Date.now(),
  } as never);
  fakeClerk.addOrg(EMPTY_ORG, "Empty clinic", [{ userId: `${OWNER}2`, firstName: "Solo", lastName: "Owner", identifier: "solo@example.test", role: "org:admin" }]);
}

beforeAll(async () => {
  const clinic = await prisma.clinic.create({
    data: { name: `${TOKEN} clinic`, status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 5, clerkOrgId: ORG, ownerClerkUserId: OWNER },
    select: { id: true },
  });
  clinicId = clinic.id;
  await prisma.seatAllocation.createMany({
    data: [OWNER, ADMIN, MEMBER].map((clerkUserId) => ({ clinicId, clerkUserId })),
  });
  holdId = (await prisma.seatInvitation.create({ data: { clinicId, clerkInvitationId: `orginv_${TOKEN}` }, select: { id: true } })).id;
  emptyClinicId = (
    await prisma.clinic.create({
      data: { name: `${TOKEN} empty`, status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 0, clerkOrgId: EMPTY_ORG, ownerClerkUserId: `${OWNER}2` },
      select: { id: true },
    })
  ).id;
});

beforeEach(setUpClerk);

afterAll(async () => {
  for (const id of [clinicId, emptyClinicId]) {
    await prisma.seatAllocation.deleteMany({ where: { clinicId: id } });
    await prisma.seatInvitation.deleteMany({ where: { clinicId: id } });
    await prisma.clinicNote.deleteMany({ where: { clinicId: id } });
    await prisma.clinic.deleteMany({ where: { id } });
  }
  await prisma.$disconnect();
});

/** The roster's part of the page: from its first heading to the free-seats line. */
function rosterOf(html: string) {
  const start = html.indexOf("Holds a seat (");
  const end = html.indexOf("free.", start);
  return html.slice(start, end);
}

describe("the seat roster on a clinic's /pulse page", () => {
  it("shows Pulse staff who holds each seat with their role, who is waiting, the invitation holding a seat, and how many are free", async () => {
    fakeClerk.signIn(STAFF, null);
    const html = renderToStaticMarkup(await page(clinicId));
    const roster = rosterOf(html);
    expect(roster).toContain("Holds a seat (3)");
    expect(roster).toMatch(/Olive Owner.*olive@example\.test.*Owner/);
    expect(roster).toMatch(/Adam Admin.*Admin/);
    expect(roster).toMatch(/Mia Member.*Member/);
    expect(roster).toContain("Waiting, no seat (1)");
    expect(roster.indexOf("Walt Waiting")).toBeGreaterThan(roster.indexOf("Waiting, no seat"));
    expect(roster).toContain("Invitations holding a seat (1)");
    expect(roster).toContain("invited@example.test");
    // 5 seats: 3 people and 1 invitation, so 1 free.
    expect(html).toContain("1 seat is free.");
    // Read-only: nothing to press inside the roster.
    expect(roster).not.toContain("<button");
    expect(roster).not.toContain("<form");
  });

  it("does not seat the person who is waiting: opening the page fills no seat", async () => {
    fakeClerk.signIn(STAFF, null);
    await page(clinicId);
    expect(await prisma.seatAllocation.count({ where: { clinicId, clerkUserId: WAITER } })).toBe(0);
  });

  it("says nobody holds a seat for a clinic with none", async () => {
    fakeClerk.signIn(STAFF, null);
    const html = renderToStaticMarkup(await page(emptyClinicId));
    expect(html).toContain("Holds a seat (0)");
    expect(html).toContain("Nobody holds a seat.");
    expect(html).toContain("Waiting, no seat (1)");
    expect(html).toContain("0 seats are free.");
  });

  it("still loads when Clerk cannot be read, and says names could not be read", async () => {
    fakeClerk.signIn(STAFF, null);
    fakeClerk.failReads = true;
    const html = renderToStaticMarkup(await page(clinicId));
    expect(html).toContain("Names could not be read from Clerk just now");
    expect(html).toContain("4 of 5 seats in use");
    expect(html).not.toContain("Olive Owner");
  });

  it("is not-found when signed out", async () => {
    fakeClerk.signIn(null, null);
    await expect(page(clinicId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("is not-found for a member of the clinic", async () => {
    fakeClerk.signIn(MEMBER, ORG);
    await expect(page(clinicId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("is not-found for the clinic's own admin", async () => {
    fakeClerk.signIn(ADMIN, ORG);
    await expect(page(clinicId)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });
});

describe("SeatRoster on its own", () => {
  const person = (i: number): SeatedPerson =>
    ({ userId: `u${i}`, name: `Person ${i}`, email: `p${i}@example.test`, role: "member", seat: "held", isOwner: false }) as SeatedPerson;

  it("stops each list at the limit and says how many there are", () => {
    const people = Array.from({ length: ROSTER_LIMIT + 5 }, (_, i) => person(i));
    const html = renderToStaticMarkup(<SeatRoster people={people} invitations={[]} seats={seatSummary(200, people.length)} />);
    expect(html).toContain(`Showing the first ${ROSTER_LIMIT} of ${ROSTER_LIMIT + 5}.`);
    expect(html).toContain(`Person ${ROSTER_LIMIT - 1}<`);
    expect(html).not.toContain(`Person ${ROSTER_LIMIT}<`);
  });

  it("says invitations could not be read when only the invitation list failed", () => {
    const html = renderToStaticMarkup(<SeatRoster people={[person(1)]} invitations={null} seats={seatSummary(2, 1)} />);
    expect(html).toContain("Invitations could not be read from Clerk just now.");
  });
});
