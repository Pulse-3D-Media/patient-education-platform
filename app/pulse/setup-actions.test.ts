import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { setupGaps } from "@/lib/clinic-setup";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import * as ownerEmail from "@/lib/owner-email";
import { ORGANIZATION_GONE, checkSeats } from "@/lib/seat-changes";
import { inviteOwnerAction, openAfterSetupAction, revokeOwnerInvitationAction, setManagedAction, setOwnerAction, setPlanAction } from "./actions";

/**
 * The guided set-up on /pulse (/pulse/clinics/<id>/setup): setting up a
 * clinic by hand, in order, without being able to open it half done. Clerk is
 * the in-memory stand-in; the database is real (the local test database).
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ host: "localhost:3000" })) }));
vi.setConfig({ testTimeout: 30_000 });
// The owner email, counted (with no email settings in tests, the real send does nothing).
vi.mock("@/lib/owner-email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/owner-email")>();
  return { ...actual, sendOwnerEmails: vi.fn(actual.sendOwnerEmails) };
});
const ownerEmails = vi.mocked(ownerEmail.sendOwnerEmails);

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
  ownerEmails.mockClear();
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

    expect((await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" })))?.error).toBe("This clinic has no free seat. Raise the seats in the Plan step first.");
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

/** A clinic with a plan, managed by Pulse, no owner, and the owner invitation sent by staff to this address. */
async function clinicWithOwnerInvitation(email = "boss@example.test") {
  const made = await makeClinic({ owner: null });
  fakeClerk.signIn(STAFF, null);
  await setPlanAction(null, form({ clinicId: made.clinicId, categories: [await anyCategory()], surgeonSeats: "25" }));
  await setManagedAction(null, form({ clinicId: made.clinicId, managedByPulse: "on" }));
  expect((await inviteOwnerAction(null, form({ clinicId: made.clinicId, email })))?.ok).toContain("Invitation sent");
  const [invitation] = fakeClerk.invitations(made.orgId);
  return { ...made, invitation };
}

const ownerOf = async (clinicId: string) => (await prisma.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { ownerClerkUserId: true } })).ownerClerkUserId;
const notesLike = (clinicId: string, text: string) => prisma.clinicNote.count({ where: { clinicId, body: { contains: text } } });

describe("the owner invitation, accepted (Evan, 2026-12-03: automatic)", () => {
  it("makes the person who accepts it the account owner and an admin, once, with a log entry naming the staff member", async () => {
    const { clinicId, orgId, invitation } = await clinicWithOwnerInvitation();
    expect(invitation.publicMetadata.ownerInvitedBy).toBe("Evan Miller");
    const boss = user();
    fakeClerk.acceptInvitation(orgId, invitation.id, boss);

    await checkSeats(clinicId);
    expect(await ownerOf(clinicId)).toBe(boss);
    expect(fakeClerk.roleOf(orgId, boss)).toBe("org:admin");
    expect(await notesLike(clinicId, "they accepted the owner invitation sent by Evan Miller")).toBe(1);
    expect(ownerEmails).toHaveBeenCalledTimes(1);
    // The mark is cleared from the membership, and repeat checks do nothing more.
    expect((await checkSeats(clinicId)).ownerUserId).toBe(boss);
    await checkSeats(clinicId);
    expect(await notesLike(clinicId, "owner invitation")).toBe(1);
    expect(ownerEmails).toHaveBeenCalledTimes(1);
    // They hold the seat the invitation held.
    expect(await prisma.seatAllocation.count({ where: { clinicId, clerkUserId: boss } })).toBe(1);
  });

  it("never displaces an owner made in the meantime: the invited person joins as an admin with a seat, and the log says so", async () => {
    const { clinicId, orgId, invitation } = await clinicWithOwnerInvitation();
    const first = user();
    fakeClerk.addMember(orgId, { userId: first, firstName: "Fay", lastName: "First" });
    expect((await setOwnerAction(null, form({ clinicId, ownerUserId: first })))?.ok).toContain("is now the account owner");
    ownerEmails.mockClear();

    const boss = user();
    fakeClerk.acceptInvitation(orgId, invitation.id, boss);
    await checkSeats(clinicId);
    await checkSeats(clinicId);
    expect(await ownerOf(clinicId)).toBe(first);
    expect(fakeClerk.roleOf(orgId, boss)).toBe("org:admin");
    expect(await notesLike(clinicId, "already had an account owner, so they joined as an admin")).toBe(1);
    expect(ownerEmails).not.toHaveBeenCalled();
  });

  it("allows one owner invitation at a time, and revoking it clears it: nobody becomes owner from it, and a new one can be sent", async () => {
    const { clinicId, orgId, invitation } = await clinicWithOwnerInvitation();
    expect((await inviteOwnerAction(null, form({ clinicId, email: "other@example.test" })))?.error).toContain("already has the owner invitation");

    expect((await revokeOwnerInvitationAction(null, form({ clinicId, invitationId: invitation.id })))?.ok).toBe("Invitation revoked.");
    expect(fakeClerk.invitations(orgId).find((one) => one.id === invitation.id)?.status).toBe("revoked");
    expect(await prisma.seatInvitation.count({ where: { clinicId } })).toBe(0);
    expect((await openAfterSetupAction(null, form({ clinicId })))?.error).toContain("Account owner");
    expect((await inviteOwnerAction(null, form({ clinicId, email: "other@example.test" })))?.ok).toContain("Invitation sent");
  });

  it("is finished by the next seat check when Clerk fails part way", async () => {
    const { clinicId, orgId, invitation } = await clinicWithOwnerInvitation();
    const boss = user();
    fakeClerk.acceptInvitation(orgId, invitation.id, boss);
    // The member was invited with admin; take it off behind the app's back so the first Clerk write is needed, then make it fail.
    fakeClerk.setRoleOutsideTheApp(orgId, boss, "org:member");
    fakeClerk.failNextWrites = 1;
    await checkSeats(clinicId);
    expect(await ownerOf(clinicId)).toBeNull();

    await checkSeats(clinicId);
    expect(await ownerOf(clinicId)).toBe(boss);
    expect(fakeClerk.roleOf(orgId, boss)).toBe("org:admin");

    // And when only the last step (clearing the mark) fails, the next check clears it without logging again.
    const other = await clinicWithOwnerInvitation("two@example.test");
    const second = user();
    fakeClerk.acceptInvitation(other.orgId, other.invitation.id, second);
    fakeClerk.failNextWrites = 1; // the mark: the role is already admin, so the clear is the first write
    await checkSeats(other.clinicId);
    expect(await ownerOf(other.clinicId)).toBe(second);
    await checkSeats(other.clinicId);
    expect(await notesLike(other.clinicId, "owner invitation sent by")).toBe(1);
    expect(fakeClerk.writes.filter((write) => write.op === "metadata" && write.orgId === other.orgId && !write.failed)).toHaveLength(1);
  });

  it("cannot be sent or revoked by a clinic admin, a member or someone signed out", async () => {
    const { clinicId, orgId, invitation } = await clinicWithOwnerInvitation();
    const admin = user();
    const member = user();
    fakeClerk.addMember(orgId, { userId: admin, role: "org:admin" });
    fakeClerk.addMember(orgId, { userId: member });
    for (const who of [null, member, admin]) {
      fakeClerk.signIn(who, who ? orgId : null);
      await expect(revokeOwnerInvitationAction(null, form({ clinicId, invitationId: invitation.id }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      await expect(inviteOwnerAction(null, form({ clinicId, email: "x@example.test" }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
    expect(fakeClerk.invitations(orgId).filter((one) => one.status === "pending")).toHaveLength(1);
  });
});

describe("a clinic whose Clerk organization no longer exists", () => {
  it("says so plainly, instead of 'try again', when inviting or making an owner, and changes nothing", async () => {
    const { clinicId, orgId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "5" }));
    fakeClerk.deleteOrgOutsideTheApp(orgId);

    expect(await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" }))).toEqual({ error: ORGANIZATION_GONE });
    expect(await setOwnerAction(null, form({ clinicId, ownerUserId: user() }))).toEqual({ error: ORGANIZATION_GONE });
    expect(await prisma.seatInvitation.count({ where: { clinicId } })).toBe(0);
    expect(await ownerOf(clinicId)).toBeNull();
    expect(await prisma.clinic.count({ where: { id: clinicId } })).toBe(1);
  });

  it("still says 'try again' when Clerk is only down", async () => {
    const { clinicId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "5" }));
    fakeClerk.failReads = true;
    const refused = await inviteOwnerAction(null, form({ clinicId, email: "boss@example.test" }));
    expect(refused?.error).toBeTruthy();
    expect(refused?.error).not.toBe(ORGANIZATION_GONE);
  });
});

describe("an owner invitation that ran out, at a clinic with nobody in it yet (audit 2026-12-16, M3)", () => {
  it("gives its seat back, so a replacement owner invitation can be sent on a one-seat plan", async () => {
    const { clinicId, orgId } = await makeClinic({ owner: null });
    fakeClerk.signIn(STAFF, null);
    await setPlanAction(null, form({ clinicId, categories: [await anyCategory()], surgeonSeats: "1" }));
    await setManagedAction(null, form({ clinicId, managedByPulse: "on" }));
    expect((await inviteOwnerAction(null, form({ clinicId, email: "first@example.test" })))?.ok).toContain("Invitation sent");
    const [first] = fakeClerk.invitations(orgId);
    fakeClerk.closeInvitationOutsideTheApp(orgId, first.id, "expired");

    // The clinic is empty (nobody accepted), so the seat check used to change nothing and the hold kept the only seat.
    expect((await inviteOwnerAction(null, form({ clinicId, email: "second@example.test" })))?.ok).toContain("Invitation sent");
    const pending = fakeClerk.invitations(orgId).filter((one) => one.status === "pending");
    expect(pending.map((one) => one.emailAddress)).toEqual(["second@example.test"]);
    expect(await prisma.seatInvitation.count({ where: { clinicId } })).toBe(1);
  });
});
