import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { setupGaps } from "@/lib/clinic-setup";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import { inviteOwnerAction, openAfterSetupAction, setManagedAction, setPlanAction } from "./actions";

/**
 * The guided set-up on /pulse (/pulse/clinics/<id>/setup): setting up a
 * clinic by hand, in order, without being able to open it half done. Clerk is
 * the in-memory stand-in; the database is real (the local test database).
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ host: "localhost:3000" })) }));
vi.setConfig({ testTimeout: 30_000 });

const createdClinicIds: string[] = [];
const id = () => randomBytes(6).toString("hex");
const user = () => `user_vitest${id()}`;
const STAFF = "user_vitest_pulse_staff";

function form(fields: Record<string, string | string[]>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) for (const one of [value].flat()) data.append(name, one);
  return data;
}

/** A clinic as a hospital contact's sign-up leaves it: pending, no plan, not managed, and (optionally) no owner. */
async function makeClinic({ owner }: { owner: string | null }) {
  const orgId = `org_test_${id()}`;
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest setup clinic ${id()}`, status: "PENDING", clerkOrgId: orgId, ownerClerkUserId: owner },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  fakeClerk.addOrg(orgId, "Vitest setup clinic", owner ? [{ userId: owner, role: "org:admin" }] : []);
  return { clinicId: clinic.id, orgId };
}

const row = (clinicId: string) =>
  prisma.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { status: true, staffAccess: true, statusReason: true, managedByPulse: true } });
const openEntries = (clinicId: string) => prisma.clinicNote.count({ where: { clinicId, body: { startsWith: "Opened from the guided set-up" } } });

async function anyCategory() {
  const category = await prisma.categoryConfig.findFirstOrThrow({ select: { category: true } });
  return category.category;
}

beforeEach(() => {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(async () => {
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

describe("setupGaps", () => {
  const ready = { categories: ["knee"], surgeonSeats: 25, managedByPulse: true, hasOwner: true, ownerInvited: null };
  it("lists what is missing in order, and nothing when ready", () => {
    expect(setupGaps(ready)).toEqual([]);
    expect(setupGaps({ categories: [], surgeonSeats: 0, managedByPulse: false, hasOwner: false, ownerInvited: false })).toEqual(["plan", "payment", "owner"]);
    expect(setupGaps({ ...ready, surgeonSeats: 0 })).toEqual(["plan"]);
    expect(setupGaps({ ...ready, surgeonSeats: Number.NaN })).toEqual(["plan"]);
  });
  it("counts an invitation for the owner only when Clerk confirms one", () => {
    expect(setupGaps({ ...ready, hasOwner: false, ownerInvited: true })).toEqual([]);
    expect(setupGaps({ ...ready, hasOwner: false, ownerInvited: null })).toEqual(["owner"]);
  });
});

describe("the guided set-up's actions", () => {
  it("refuse anyone who is not Pulse staff with not-found, signed out, a member or the clinic's own admin, and write nothing", async () => {
    const admin = user();
    const member = user();
    const { clinicId, orgId } = await makeClinic({ owner: admin });
    fakeClerk.addMember(orgId, { userId: member });
    for (const who of [null, member, admin]) {
      fakeClerk.signIn(who, who ? orgId : null);
      await expect(openAfterSetupAction(null, form({ clinicId }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
    expect(fakeClerk.invitations(orgId)).toHaveLength(0);
    expect((await row(clinicId)).staffAccess).toBeNull();
  });

  it("will not open a clinic until the plan, managed by Pulse and an owner are in place, and says what is missing", async () => {
    const { clinicId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);

    const first = await openAfterSetupAction(null, form({ clinicId }));
    expect(first?.error).toContain("Plan");
    expect(first?.error).toContain("Payment");
    expect(first?.error).toContain("Account owner");
    expect((await row(clinicId)).status).toBe("PENDING");

    // Seats above the self-serve limit are allowed here.
    expect((await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "40" })))?.ok).toContain("Plan saved");
    expect((await openAfterSetupAction(null, form({ clinicId })))?.error).not.toContain("Plan");
    expect((await setManagedAction(null, form({ clinicId, managedByPulse: "on" })))?.ok).toContain("managed by Pulse");
    const stillNoOwner = await openAfterSetupAction(null, form({ clinicId }));
    expect(stillNoOwner?.error).toContain("Account owner");
    expect((await row(clinicId)).status).toBe("PENDING");
    expect(await openEntries(clinicId)).toBe(0);
  });

  it("refuses an owner invitation before the plan has a seat, then sends one with admin that counts as the owner step", async () => {
    const { clinicId, orgId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);

    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.error).toBeTruthy();
    expect(fakeClerk.invitations(orgId)).toHaveLength(0);
    expect((await inviteOwnerAction(null, form({ clinicId, email: "not an email" })))?.error).toContain("email address");

    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "30" }));
    await setManagedAction(null, form({ clinicId, managedByPulse: "on" }));
    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.ok).toContain("Invitation sent");
    // Pressed twice: nothing more is sent.
    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.error).toContain("already has an open invitation");
    const sent = fakeClerk.invitations(orgId);
    expect(sent).toHaveLength(1);
    expect(sent[0].role).toBe("org:admin");

    expect((await openAfterSetupAction(null, form({ clinicId })))?.ok).toContain("is open");
    const opened = await row(clinicId);
    expect(opened).toMatchObject({ status: "ACTIVE", staffAccess: "OPEN" });
    expect(opened.statusReason).toContain("Set up by hand");
  });

  it("after a Clerk failure says nothing went out, holds no seat, and a retry works", async () => {
    const { clinicId, orgId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "1" }));

    fakeClerk.failNextWrites = 1;
    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.error).toContain("No seat was used");
    expect(await prisma.seatInvitation.count({ where: { clinicId } })).toBe(0);
    // The only seat is free again, so the retry is not refused for want of one.
    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.ok).toContain("Invitation sent");
    expect(fakeClerk.invitations(orgId).filter((invitation) => invitation.status === "pending")).toHaveLength(1);
  });

  it("does not count an invitation when Clerk cannot be asked, and says so", async () => {
    const { clinicId, orgId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "5" }));
    await setManagedAction(null, form({ clinicId, managedByPulse: "on" }));
    fakeClerk.inviteOutsideTheApp(orgId, "boss@example.test", "org:admin");
    fakeClerk.failReads = true;
    expect((await openAfterSetupAction(null, form({ clinicId })))?.error).toContain("Clerk could not be asked");
    expect((await row(clinicId)).status).toBe("PENDING");
  });

  it("opens once when two staff press Open at the same moment, and a second press writes nothing", async () => {
    const owner = user();
    const { clinicId } = await makeClinic({ owner });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "25" }));
    await setManagedAction(null, form({ clinicId, managedByPulse: "on" }));

    const both = await Promise.all([openAfterSetupAction(null, form({ clinicId })), openAfterSetupAction(null, form({ clinicId }))]);
    expect(both.map((outcome) => outcome?.ok).sort()).toEqual(["Already open. Nothing more to do.", "The clinic is open. Its people can use the library once they hold a seat."]);
    expect(await openEntries(clinicId)).toBe(1);
    expect((await openAfterSetupAction(null, form({ clinicId })))?.ok).toBe("Already open. Nothing more to do.");
    expect(await openEntries(clinicId)).toBe(1);
    // The owner was given a seat on opening (seatOwnerIfDue), as with any clinic Pulse opens.
    expect(await prisma.seatAllocation.count({ where: { clinicId, clerkUserId: owner } })).toBe(1);
  });

  it("refuses a clinic that does not exist", async () => {
    fakeClerk.signIn(STAFF, null);
    expect(await openAfterSetupAction(null, form({ clinicId: "nope" }))).toEqual({ error: "That clinic no longer exists." });
    expect(await inviteOwnerAction(null, form({ clinicId: "", email: "a@example.test" }))).toEqual({ error: "That clinic no longer exists." });
  });
});
