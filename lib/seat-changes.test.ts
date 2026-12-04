import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmAdminWithClerk, getCurrentClinic } from "./clinic";
import { setClinicOwner } from "./db/clinics";
import { prisma } from "./db/client";
import { listNotesForClinic } from "./db/notes";
import * as seatsDb from "./db/seats";
import { checkSeats, freeSeatsNote, giveSeat, handOffOwner, seatOwnerOnArrival, inviteSomeone, removePerson, resendInvitation, revokeInvitation, setAdmin, setOwnerByStaff, setOwnPatientName, setPatientName, takeSeatAway } from "./seat-changes";
import { PENDING_WINDOW_MS } from "./seats";
import { fakeClerk } from "./testing/fake-clerk";
import * as ownerEmail from "./owner-email";

/**
 * The seat model end to end: the real database (the Neon testing branch)
 * and a stand-in for Clerk that can be made to fail, to lose a member, to
 * accept or revoke an invitation behind the app's back.
 *
 * What these prove is the part a database transaction cannot: that every way
 * a change that also writes to Clerk can stop halfway leaves something
 * harmless, that the seat check puts it right, and that the account owner is
 * protected. A stand-in is not Clerk; the walkthrough against a real Clerk
 * test organization is a separate check (see the PR).
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());

// Each invitation is a few short transactions against the remote testing
// database, and several tests here send two or three before checking, which
// can pass the default five seconds when the branch has just woken up.
vi.setConfig({ testTimeout: 30_000 });

// The real database functions, each wrapped so ONE call can be made to fail.
vi.mock("./db/seats", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db/seats")>();
  return { ...actual, releaseSeatHold: vi.fn(actual.releaseSeatHold), linkSeatHold: vi.fn(actual.linkSeatHold), releaseSeat: vi.fn(actual.releaseSeat) };
});

// The owner emails (lib/owner-email.ts), wrapped so the tests can count them, wait for them, or make one fail.
// With the real code behind the wrapper, and no email settings in the tests (vitest.setup.ts empties them),
// a send does nothing unless a test hands in made-up settings and a stand-in for Resend.
vi.mock("./owner-email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./owner-email")>();
  return { ...actual, sendOwnerEmails: vi.fn(actual.sendOwnerEmails) };
});
const ownerEmails = vi.mocked(ownerEmail.sendOwnerEmails);

const createdClinicIds: string[] = [];
const id = () => randomBytes(6).toString("hex");
const user = () => `user_vitest${id()}`;

type Members = Parameters<typeof fakeClerk.addOrg>[2];

/** An open clinic with some seats and an owner, and its organization in the stand-in with these people in it. The owner is an admin. */
async function makeClinic(surgeonSeats: number, others: Members = [], options: { owner?: string | null; status?: "ACTIVE" | "PENDING" } = {}) {
  const orgId = `org_test_${id()}`;
  const owner = options.owner === undefined ? user() : options.owner;
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest seat clinic ${id()}`, status: options.status ?? "ACTIVE", clerkOrgId: orgId, surgeonSeats, ownerClerkUserId: owner },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  const members = [...(owner ? [{ userId: owner, firstName: "Olive", lastName: "Owner", role: "org:admin" as const, joinedAt: 1 }] : []), ...(others ?? [])];
  fakeClerk.addOrg(orgId, "Vitest seat clinic", members, owner);
  return { clinicId: clinic.id, orgId, owner: owner as string, actor: { userId: owner as string, name: "Olive Owner" } };
}

const seatsOf = async (clinicId: string) => (await seatsDb.listSeatRows(clinicId)).map((row) => row.clerkUserId).sort();
const holdsOf = async (clinicId: string) => seatsDb.listSeatHolds(clinicId);
const ownerOf = async (clinicId: string) => (await prisma.clinic.findUnique({ where: { id: clinicId }, select: { ownerClerkUserId: true } }))?.ownerClerkUserId;
const logOf = async (clinicId: string) => (await listNotesForClinic(clinicId)).map((note) => `${note.authorName}: ${note.body}`).reverse();

beforeEach(() => {
  fakeClerk.reset();
  ownerEmails.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined); // failures are logged on purpose; keep the test output readable
});

afterAll(async () => {
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

describe("signing up", () => {
  it("the person who creates the clinic is its account owner, with no seat", async () => {
    const orgId = `org_test_${id()}`;
    const creator = user();
    fakeClerk.addOrg(orgId, `Vitest signup ${id()}`, [{ userId: creator, role: "org:admin" }], creator);
    fakeClerk.signIn(creator, orgId);

    const clinic = await getCurrentClinic();
    expect(clinic).toMatchObject({ isOwner: true, isAdmin: true, status: "PENDING" });
    createdClinicIds.push(clinic!.id);
    expect(await ownerOf(clinic!.id)).toBe(creator);
    expect(await seatsOf(clinic!.id)).toEqual([]);

    // Someone who joins later is not the owner, and their visit never moves it.
    const joiner = user();
    fakeClerk.addMember(orgId, { userId: joiner });
    fakeClerk.signIn(joiner, orgId);
    expect(await getCurrentClinic()).toMatchObject({ isOwner: false, id: clinic!.id });
    expect(await ownerOf(clinic!.id)).toBe(creator);
  });
});

describe("inviting", () => {
  it("holds a seat, sends the invitation carrying the hold and our sign-up page as its landing, and logs it", async () => {
    const { clinicId, orgId, actor } = await makeClinic(2);

    expect(await inviteSomeone({ clinicId, email: "New.Person@Example.test", role: "member", actor, acceptUrl: "https://app.example.test/sign-up" })).toMatchObject({ ok: true });

    const [invitation] = fakeClerk.invitations(orgId);
    // The clinic's name rides along as words for the invited person's heading (Evan, 2026-11-20; lib/invitation-name.ts).
    const landing = new URL(invitation.redirectUrl ?? "");
    expect(`${landing.origin}${landing.pathname}`).toBe("https://app.example.test/sign-up");
    expect(landing.searchParams.get("clinic")).toMatch(/^Vitest seat clinic /);
    expect(invitation).toMatchObject({ emailAddress: "new.person@example.test", role: "org:member", status: "pending" });
    const holds = await holdsOf(clinicId);
    expect(holds).toEqual([expect.objectContaining({ clerkInvitationId: invitation.id })]);
    expect(invitation.publicMetadata).toEqual({ seatHold: holds[0].id });
    expect((await logOf(clinicId)).at(-1)).toBe("Olive Owner (clinic admin): Invitation sent as Member, holding a seat until it is accepted, revoked or expires. Now 1 of 2 seats in use (1 by an invitation).");
  });

  it("refuses the next invitation when the seats are full, and sends nothing", async () => {
    const dr = user();
    const { clinicId, orgId, actor } = await makeClinic(2, [{ userId: dr }]);
    await seatsDb.reserveSeat(clinicId, dr);
    await inviteSomeone({ clinicId, email: "one@example.test", role: "member", actor });

    const refused = await inviteSomeone({ clinicId, email: "two@example.test", role: "admin", actor });
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("All 2 seats are taken") });
    expect(fakeClerk.invitations(orgId)).toHaveLength(1);
    expect(await holdsOf(clinicId)).toHaveLength(1);
  });

  it("two invitations at once for the last seat: one is sent, the other refused", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    const results = await Promise.all([
      inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor }),
      inviteSomeone({ clinicId, email: "b@example.test", role: "member", actor }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(fakeClerk.invitations(orgId)).toHaveLength(1);
    expect(await holdsOf(clinicId)).toHaveLength(1);
  });

  it("gives the seat back when Clerk does not send the invitation", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    fakeClerk.failNextWrites = 1;

    expect(await inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor })).toMatchObject({ ok: false, message: expect.stringContaining("No seat was used") });
    expect(await holdsOf(clinicId)).toEqual([]);
    expect(fakeClerk.invitations(orgId)).toEqual([]);
  });

  it("if the invitation id could not be recorded, the next check finds the invitation by the hold it carries", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    vi.mocked(seatsDb.linkSeatHold).mockRejectedValueOnce(new Error("database blinked"));

    expect(await inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor })).toMatchObject({ ok: true });
    expect(await holdsOf(clinicId)).toEqual([expect.objectContaining({ clerkInvitationId: null })]);

    await checkSeats(clinicId, new Date(Date.now() + PENDING_WINDOW_MS * 2)); // even long after, it is linked, not let go
    expect(await holdsOf(clinicId)).toEqual([expect.objectContaining({ clerkInvitationId: fakeClerk.invitations(orgId)[0].id })]);
  });

  it("refuses someone already in the clinic or already invited, and a bad address or role", async () => {
    const dr = user();
    const { clinicId, actor } = await makeClinic(5, [{ userId: dr, identifier: "dr@example.test" }]);
    await inviteSomeone({ clinicId, email: "open@example.test", role: "member", actor });

    expect(await inviteSomeone({ clinicId, email: "DR@example.test", role: "member", actor })).toMatchObject({ ok: false, message: expect.stringContaining("already in your clinic") });
    expect(await inviteSomeone({ clinicId, email: "open@example.test", role: "member", actor })).toMatchObject({ ok: false, message: expect.stringContaining("already has an open invitation") });
    expect(await inviteSomeone({ clinicId, email: "not an email", role: "member", actor })).toMatchObject({ ok: false });
    expect(await inviteSomeone({ clinicId, email: "x@example.test", role: "owner", actor })).toMatchObject({ ok: false });
    expect(await holdsOf(clinicId)).toHaveLength(1);
  });
});

describe("an invitation after it is sent", () => {
  it("accepted: the hold becomes the new person's seat, and nobody else waiting takes it", async () => {
    const waiting = user();
    const { clinicId, orgId, actor } = await makeClinic(1, [{ userId: waiting, joinedAt: 2 }]);
    await inviteSomeone({ clinicId, email: "new@example.test", role: "member", actor });
    const newcomer = user();
    fakeClerk.acceptInvitation(orgId, fakeClerk.invitations(orgId)[0].id, newcomer);

    const board = await checkSeats(clinicId);
    expect(await seatsOf(clinicId)).toEqual([newcomer]);
    expect(await holdsOf(clinicId)).toEqual([]);
    expect(board.people.find((person) => person.userId === newcomer)?.seat).toBe("held");
    expect(board.people.find((person) => person.userId === waiting)?.seat).toBe("waiting");
  });

  it("revoked here: the seat is free again, and logged", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor });
    const invitationId = fakeClerk.invitations(orgId)[0].id;

    expect(await revokeInvitation({ clinicId, invitationId, actor })).toMatchObject({ ok: true });
    expect(fakeClerk.invitations(orgId)[0].status).toBe("revoked");
    expect(await holdsOf(clinicId)).toEqual([]);
    expect((await logOf(clinicId)).at(-1)).toContain("An invitation was revoked, so the seat it held is free. Now 0 of 1 seat in use.");
    expect(await inviteSomeone({ clinicId, email: "b@example.test", role: "member", actor })).toMatchObject({ ok: true });
  });

  it("revoked or expired in Clerk's own panel: the next check frees its seat", async () => {
    const { clinicId, orgId, actor } = await makeClinic(2);
    await inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor });
    await inviteSomeone({ clinicId, email: "b@example.test", role: "member", actor });
    const [first, second] = fakeClerk.invitations(orgId);
    fakeClerk.closeInvitationOutsideTheApp(orgId, first.id, "revoked");
    fakeClerk.closeInvitationOutsideTheApp(orgId, second.id, "expired");

    expect((await checkSeats(clinicId)).summary).toMatchObject({ inUse: 0, free: 2 });
    expect((await logOf(clinicId)).at(-1)).toContain("2 seats let go because their invitations were revoked or expired");
  });

  it("nothing is let go when Clerk cannot be read", async () => {
    const { clinicId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "a@example.test", role: "member", actor });
    fakeClerk.failReads = true;
    await expect(checkSeats(clinicId)).rejects.toThrow();
    fakeClerk.failReads = false;
    expect(await holdsOf(clinicId)).toHaveLength(1);
  });

  it("an invitation made in Clerk's own panel holds no seat: its person arrives waiting, even with a seat free, until an admin gives one", async () => {
    // Two seats: the account owner, who needs one too (2026-12-02), and the person arriving.
    const { clinicId, orgId, actor } = await makeClinic(2);
    const outside = fakeClerk.inviteOutsideTheApp(orgId, "outside@example.test");
    expect((await checkSeats(clinicId)).invitations).toEqual([expect.objectContaining({ id: outside, holdsSeat: false })]);

    const arrival = user();
    fakeClerk.acceptInvitation(orgId, outside, arrival);
    // A seat is free, but seats never fill themselves (2026-12-02): they wait, and land on the no-seat page.
    expect((await checkSeats(clinicId)).people.find((person) => person.userId === arrival)?.seat).toBe("waiting");
    expect(await giveSeat({ clinicId, targetUserId: arrival, actor })).toEqual({ ok: true });
    expect((await checkSeats(clinicId)).people.find((person) => person.userId === arrival)?.seat).toBe("held");
  });

  it("another clinic's invitation cannot be revoked from here", async () => {
    const mine = await makeClinic(1);
    const theirs = await makeClinic(1);
    await inviteSomeone({ clinicId: theirs.clinicId, email: "a@example.test", role: "member", actor: theirs.actor });
    const theirInvitation = fakeClerk.invitations(theirs.orgId)[0].id;

    await revokeInvitation({ clinicId: mine.clinicId, invitationId: theirInvitation, actor: mine.actor });
    expect(fakeClerk.invitations(theirs.orgId)[0].status).toBe("pending");
    expect(await holdsOf(theirs.clinicId)).toHaveLength(1);
  });
});

describe("people already in the clinic", () => {
  it("admin on and off never changes the seat count, and is logged", async () => {
    const dr = user();
    const { clinicId, orgId, actor } = await makeClinic(1, [{ userId: dr, firstName: "Sam", lastName: "Lee" }]);
    await seatsDb.reserveSeat(clinicId, dr);

    expect(await setAdmin({ clinicId, targetUserId: dr, admin: true, actor })).toEqual({ ok: true });
    expect(fakeClerk.roleOf(orgId, dr)).toBe("org:admin");
    expect(await setAdmin({ clinicId, targetUserId: dr, admin: false, actor })).toEqual({ ok: true });
    expect(fakeClerk.roleOf(orgId, dr)).toBe("org:member");
    expect(await seatsOf(clinicId)).toEqual([dr]);
    expect((await logOf(clinicId)).slice(-2)).toEqual([
      "Olive Owner (clinic admin): Admin switched on for Sam Lee. Seats were not changed.",
      "Olive Owner (clinic admin): Admin switched off for Sam Lee. Seats were not changed.",
    ]);
  });

  it("the owner cannot have admin switched off, and the last admin cannot be made a member", async () => {
    const { clinicId, orgId, owner } = await makeClinic(2);
    const other = { userId: user(), name: "Other Admin" };
    fakeClerk.addMember(orgId, { userId: other.userId, role: "org:admin" });

    expect(await setAdmin({ clinicId, targetUserId: owner, admin: false, actor: other })).toMatchObject({ ok: false, message: expect.stringContaining("always has admin") });
    expect(fakeClerk.roleOf(orgId, owner)).toBe("org:admin");

    // A clinic with no owner on record, down to one admin.
    const orphan = await makeClinic(2, [], { owner: null });
    const onlyAdmin = user();
    fakeClerk.addMember(orphan.orgId, { userId: onlyAdmin, role: "org:admin" });
    expect(await setAdmin({ clinicId: orphan.clinicId, targetUserId: onlyAdmin, admin: false, actor: { userId: onlyAdmin, name: "Only" } })).toMatchObject({
      ok: false,
      message: expect.stringContaining("at least one admin"),
    });
  });

  it("the owner cannot be removed, and nobody removes themselves here", async () => {
    const { clinicId, orgId, owner, actor } = await makeClinic(2);
    const other = { userId: user(), name: "Other Admin" };
    fakeClerk.addMember(orgId, { userId: other.userId, role: "org:admin" });

    expect(await removePerson({ clinicId, targetUserId: owner, actor: other })).toMatchObject({ ok: false, message: expect.stringContaining("cannot be removed") });
    expect(await removePerson({ clinicId, targetUserId: other.userId, actor: other })).toMatchObject({ ok: false });
    expect(fakeClerk.isMember(orgId, owner)).toBe(true);
    expect(fakeClerk.isMember(orgId, other.userId)).toBe(true);
    expect(await removePerson({ clinicId, targetUserId: other.userId, actor })).toMatchObject({ ok: true });
  });

  it("removing someone frees their seat, and says so in the log", async () => {
    const dr = user();
    const { clinicId, orgId, actor } = await makeClinic(1, [{ userId: dr, firstName: "Sam", lastName: "Lee" }]);
    await seatsDb.reserveSeat(clinicId, dr);

    expect(await removePerson({ clinicId, targetUserId: dr, actor })).toMatchObject({ ok: true });
    expect(fakeClerk.isMember(orgId, dr)).toBe(false);
    expect(await seatsOf(clinicId)).toEqual([]);
    expect((await logOf(clinicId)).at(-1)).toBe("Olive Owner (clinic admin): Sam Lee was removed from the clinic, so their seat is free. Now 0 of 1 seat in use.");
  });

  it("if the seat could not be let go after a removal, the next check does it", async () => {
    const dr = user();
    const { clinicId, actor } = await makeClinic(1, [{ userId: dr }]);
    await seatsDb.reserveSeat(clinicId, dr);
    vi.mocked(seatsDb.releaseSeat).mockRejectedValueOnce(new Error("database blinked"));

    expect(await removePerson({ clinicId, targetUserId: dr, actor })).toMatchObject({ ok: true });
    expect(await seatsOf(clinicId)).toEqual([dr]);
    await checkSeats(clinicId);
    expect(await seatsOf(clinicId)).toEqual([]);
  });

  it("gives a free seat to someone waiting, and refuses when none is free", async () => {
    const [a, b] = [user(), user()];
    const { clinicId, actor } = await makeClinic(1, [{ userId: a }, { userId: b }]);

    expect(await giveSeat({ clinicId, targetUserId: a, actor })).toEqual({ ok: true });
    expect(await giveSeat({ clinicId, targetUserId: b, actor })).toMatchObject({ ok: false, message: expect.stringContaining("All 1 seat is taken") });
    expect(await seatsOf(clinicId)).toEqual([a]);
  });

  it("Billing's note after a change says how many seats are free and that nobody is given one by themselves", async () => {
    const { clinicId, owner } = await makeClinic(3);
    await seatsDb.reserveSeat(clinicId, owner);
    expect(await freeSeatsNote(clinicId)).toBe(" 2 seats are free. Nobody is given one by themselves: give each to someone on the People page, where you can see who is waiting.");
    await seatsDb.reserveSeat(clinicId, user());
    expect(await freeSeatsNote(clinicId)).toContain(" 1 seat is free.");
    await seatsDb.reserveSeat(clinicId, user());
    expect(await freeSeatsNote(clinicId)).toBe("");
  });

  it("two admins giving the last free seat to two different people at once: one wins, the other is told plainly, never two seats", async () => {
    const [a, b, admin] = [user(), user(), user()];
    const { clinicId, owner, actor } = await makeClinic(2, [{ userId: a }, { userId: b }, { userId: admin, role: "org:admin" }]);
    await seatsDb.reserveSeat(clinicId, owner);

    const results = await Promise.all([
      giveSeat({ clinicId, targetUserId: a, actor }),
      giveSeat({ clinicId, targetUserId: b, actor: { userId: admin, name: "Ada Admin" } }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ ok: false, message: expect.stringContaining("All 2 seats are taken") });
    const seated = await seatsOf(clinicId);
    expect(seated).toHaveLength(2);
    expect(seated).toContain(owner);
  });

  it("any admin may give the account owner a seat: no free owner seat, everyone needs one (2026-12-02)", async () => {
    const dr = user();
    const { clinicId, owner } = await makeClinic(2, [{ userId: dr, role: "org:admin" }]);
    const otherAdmin = { userId: dr, name: "Dr Admin" };

    expect(await giveSeat({ clinicId, targetUserId: owner, actor: otherAdmin })).toEqual({ ok: true });
    expect(await seatsOf(clinicId)).toEqual([owner]);
    // Asked again: still one seat.
    expect(await giveSeat({ clinicId, targetUserId: owner, actor: otherAdmin })).toEqual({ ok: true });
    expect(await seatsOf(clinicId)).toEqual([owner]);
  });

  it("a person in another clinic cannot be reached from this one", async () => {
    const mine = await makeClinic(2);
    const theirs = await makeClinic(2, [{ userId: user() }]);
    const [theirMember] = (await checkSeats(theirs.clinicId)).people.filter((person) => !person.isOwner);

    for (const change of [
      () => setAdmin({ clinicId: mine.clinicId, targetUserId: theirMember.userId, admin: true, actor: mine.actor }),
      () => removePerson({ clinicId: mine.clinicId, targetUserId: theirMember.userId, actor: mine.actor }),
      () => giveSeat({ clinicId: mine.clinicId, targetUserId: theirMember.userId, actor: mine.actor }),
      () => handOffOwner({ clinicId: mine.clinicId, toUserId: theirMember.userId, actor: mine.actor }),
    ]) {
      expect(await change()).toMatchObject({ ok: false, message: expect.stringContaining("not in your clinic") });
    }
    expect(fakeClerk.isMember(theirs.orgId, theirMember.userId)).toBe(true);
    expect(await seatsOf(mine.clinicId)).toEqual([]);
    expect(await ownerOf(mine.clinicId)).toBe(mine.owner);
  });
});

describe("the name patients see", () => {
  const choice = (name: string, credential: string, other = "") => ({ name, credential, other });
  const nameOf = async (clinicId: string, userId: string) => (await checkSeats(clinicId)).people.find((person) => person.userId === userId);

  it("is the bare First Last until someone chooses (since 2026-11-16); an admin sets a name and credential for anyone seated, logged, and Clerk is never written", async () => {
    const dr = user();
    const pa = user();
    const { clinicId, orgId, actor } = await makeClinic(3, [
      { userId: dr, firstName: "Jane", lastName: "Smith" },
      { userId: pa, firstName: "Pat", lastName: "Lee" },
    ]);
    await seatsDb.reserveSeat(clinicId, dr);
    await seatsDb.reserveSeat(clinicId, pa);

    expect(await nameOf(clinicId, dr)).toMatchObject({ patientName: "Jane Smith", typedPatientName: null, defaultPatientName: "Jane Smith" });

    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("  Jane  Smith ", "DO"), actor })).toEqual({
      ok: true,
      message: `Patients will see "Dr. Jane Smith, DO" on links from Jane Smith from now on.`,
      name: "Dr. Jane Smith, DO",
    });
    expect(await setPatientName({ clinicId, targetUserId: pa, choice: choice("Pat Lee", "PA-C"), actor })).toMatchObject({ ok: true, name: "Pat Lee, PA-C" });
    expect(await nameOf(clinicId, dr)).toMatchObject({ patientName: "Dr. Jane Smith, DO", typedPatientName: "Dr. Jane Smith, DO" });
    expect(await nameOf(clinicId, pa)).toMatchObject({ patientName: "Pat Lee, PA-C" });
    expect((await logOf(clinicId)).slice(-2)).toEqual([
      `Olive Owner (clinic admin): Name patients see for Jane Smith changed from the default, "Jane Smith" to "Dr. Jane Smith, DO". Links already sent keep the old name.`,
      `Olive Owner (clinic admin): Name patients see for Pat Lee changed from the default, "Pat Lee" to "Pat Lee, PA-C". Links already sent keep the old name.`,
    ]);

    // Saving the same choice again writes nothing.
    const entries = (await logOf(clinicId)).length;
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("Jane Smith", "DO"), actor })).toMatchObject({ ok: true });
    expect(await logOf(clinicId)).toHaveLength(entries);

    // None: just the name, no Dr.
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("Jane Smith", "none"), actor })).toMatchObject({ ok: true, name: "Jane Smith" });
    expect(fakeClerk.writes.filter((write) => write.orgId === orgId)).toEqual([]);
  });

  it("lets a surgeon holding a seat set their own, logged as the surgeon, and never anyone else's", async () => {
    const dr = user();
    const colleague = user();
    const { clinicId } = await makeClinic(3, [
      { userId: dr, firstName: "Jane", lastName: "Smith", role: "org:member" },
      { userId: colleague, firstName: "Cole", lastName: "League", role: "org:member" },
    ]);
    await seatsDb.reserveSeat(clinicId, dr);
    await seatsDb.reserveSeat(clinicId, colleague);
    const me = { userId: dr, name: "Jane Smith" };

    expect(await setOwnPatientName({ clinicId, choice: choice("Jane Smith", "other", "LAc"), actor: me })).toEqual({
      ok: true,
      message: `Saved. Links you send from now on show "Jane Smith, LAc".`,
      name: "Jane Smith, LAc",
    });
    expect((await logOf(clinicId)).at(-1)).toBe(
      `Jane Smith (surgeon): Name patients see for Jane Smith changed from the default, "Jane Smith" to "Jane Smith, LAc". Links already sent keep the old name.`,
    );

    // Someone else's id slipped into what was sent is not read: only the signed-in person's own seat changes.
    const forged = { ...choice("Hacked Name", "MD"), userId: colleague, targetUserId: colleague, clerkUserId: colleague };
    expect(await setOwnPatientName({ clinicId, choice: forged, actor: me })).toMatchObject({ ok: true, name: "Dr. Hacked Name, MD" });
    expect(await nameOf(clinicId, dr)).toMatchObject({ patientName: "Dr. Hacked Name, MD" });
    expect(await nameOf(clinicId, colleague)).toMatchObject({ patientName: "Cole League", typedPatientName: null });
  });

  it("refuses a bad choice, someone without a seat, and someone in another clinic, on both paths, changing nothing", async () => {
    const dr = user();
    const waiting = user();
    const { clinicId, actor } = await makeClinic(1, [{ userId: dr, firstName: "Jane", lastName: "Smith" }, { userId: waiting, firstName: "Wait", lastName: "Ing" }]);
    await seatsDb.reserveSeat(clinicId, dr);
    const elsewhere = await makeClinic(2, [{ userId: user() }]);
    const entries = (await logOf(clinicId)).length;

    // The admin's path.
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("<b>Jane</b>", "MD"), actor })).toMatchObject({ ok: false, message: expect.stringContaining("letters") });
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("Dr. Jane Smith", "MD"), actor })).toMatchObject({ ok: false, message: expect.stringContaining('Leave "Dr." out') });
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: choice("Jane Smith", ""), actor })).toEqual({ ok: false, message: "Choose a title, or None for just the name." });
    expect(await setPatientName({ clinicId, targetUserId: dr, choice: "Dr. Jane Smith, MD", actor })).toMatchObject({ ok: false });
    expect(await setPatientName({ clinicId, targetUserId: waiting, choice: choice("Wait Ing", "NP"), actor })).toMatchObject({
      ok: false,
      message: expect.stringContaining("does not hold a seat"),
    });
    expect(await setPatientName({ clinicId, targetUserId: elsewhere.owner, choice: choice("Olive", "MD"), actor })).toEqual({ ok: false, message: "That person is not in your clinic." });
    expect(await setPatientName({ clinicId: elsewhere.clinicId, targetUserId: dr, choice: choice("Jane", "MD"), actor: elsewhere.actor })).toEqual({
      ok: false,
      message: "That person is not in your clinic.",
    });

    // The surgeon's own path.
    expect(await setOwnPatientName({ clinicId, choice: choice("Jane", "PhD"), actor: { userId: dr, name: "Jane Smith" } })).toEqual({ ok: false, message: "Choose a title, or None for just the name." });
    expect(await setOwnPatientName({ clinicId, choice: choice("Wait Ing", "NP"), actor: { userId: waiting, name: "Wait Ing" } })).toEqual({
      ok: false,
      message: "Only people holding a seat send links, and you do not hold one right now. Ask your clinic's office admin.",
    });
    // Someone from another clinic, pointed at this one, is not in it.
    expect(await setOwnPatientName({ clinicId, choice: choice("Olive", "MD"), actor: elsewhere.actor })).toEqual({ ok: false, message: "That person is not in your clinic." });

    expect((await seatsDb.listSeatNames(clinicId)).map((seat) => seat.displayName)).toEqual([null]);
    expect(await logOf(clinicId)).toHaveLength(entries);
  });

  it("has no default for someone Clerk has no name for, and never uses their email", async () => {
    const dr = user();
    const { clinicId } = await makeClinic(1, [{ userId: dr, firstName: "", lastName: "", identifier: "private@example.test" }]);
    await seatsDb.reserveSeat(clinicId, dr);
    expect((await checkSeats(clinicId)).people.find((person) => person.userId === dr)).toMatchObject({ patientName: null, defaultPatientName: null });
  });
});

describe("the account owner opening the library without a seat (2026-12-02: everyone needs one)", () => {
  it("gives the owner a free seat once, even with two requests at the same moment, with one log entry", async () => {
    const { clinicId, owner } = await makeClinic(3);
    const results = await Promise.all([seatOwnerOnArrival(clinicId, owner), seatOwnerOnArrival(clinicId, owner)]);
    expect(results).toEqual([true, true]);
    expect(await seatsOf(clinicId)).toEqual([owner]);
    expect((await logOf(clinicId)).filter((line) => line.includes("given a free seat on opening the library"))).toEqual([
      "seats: The account owner was given a free seat on opening the library, because everyone needs a seat. Now 1 of 3 seats in use.",
    ]);
    // Again later: nothing more.
    expect(await seatOwnerOnArrival(clinicId, owner)).toBe(true);
    expect((await logOf(clinicId)).filter((line) => line.includes("given a free seat"))).toHaveLength(1);
  });

  it("takes nothing from anyone and charges nothing when no seat is free", async () => {
    const dr = user();
    const { clinicId, owner } = await makeClinic(1, [{ userId: dr }]);
    await seatsDb.reserveSeat(clinicId, dr);
    expect(await seatOwnerOnArrival(clinicId, owner)).toBe(false);
    expect(await seatsOf(clinicId)).toEqual([dr]);
    expect((await prisma.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { surgeonSeats: true } })).surgeonSeats).toBe(1);
  });

  it("gives nothing to someone who is not the owner (an admin, or an owner replaced a moment ago)", async () => {
    const admin = user();
    const { clinicId } = await makeClinic(3, [{ userId: admin, role: "org:admin" }]);
    expect(await seatOwnerOnArrival(clinicId, admin)).toBe(false);
    expect(await seatsOf(clinicId)).toEqual([]);
  });
});

describe("taking a seat away without removing the person (2026-12-02)", () => {
  it("frees the seat, keeps the person in the clinic, logs it, and a second press changes nothing", async () => {
    const dr = user();
    const { clinicId, orgId, actor } = await makeClinic(2, [{ userId: dr, firstName: "Sam", lastName: "Lee" }]);
    await seatsDb.reserveSeat(clinicId, dr);

    expect(await takeSeatAway({ clinicId, targetUserId: dr, actor })).toEqual({
      ok: true,
      message: "Sam Lee no longer holds a seat, so they can no longer open the library. They stay in your clinic, and their seat is free.",
    });
    expect(fakeClerk.isMember(orgId, dr)).toBe(true);
    expect(await seatsOf(clinicId)).toEqual([]);
    expect(await seatsDb.getSeatFor(clinicId, dr)).toBeNull();
    expect((await logOf(clinicId)).at(-1)).toBe("Olive Owner (clinic admin): Seat taken away from Sam Lee, who stays in the clinic. Now 0 of 2 seats in use.");

    const notes = (await logOf(clinicId)).length;
    expect(await takeSeatAway({ clinicId, targetUserId: dr, actor })).toEqual({ ok: true, message: "Sam Lee holds no seat, so nothing was changed." });
    expect((await logOf(clinicId)).length).toBe(notes);
  });

  it("the freed seat can be given to someone else", async () => {
    const [a, b] = [user(), user()];
    const { clinicId, actor } = await makeClinic(1, [{ userId: a }, { userId: b }]);
    await seatsDb.reserveSeat(clinicId, a);
    expect(await giveSeat({ clinicId, targetUserId: b, actor })).toMatchObject({ ok: false });

    expect(await takeSeatAway({ clinicId, targetUserId: a, actor })).toMatchObject({ ok: true });
    expect(await giveSeat({ clinicId, targetUserId: b, actor })).toEqual({ ok: true });
    expect(await seatsOf(clinicId)).toEqual([b]);
  });

  it("refuses a member, an admin of another clinic, the owner's seat and your own seat, changing nothing", async () => {
    const [dr, member, admin] = [user(), user(), user()];
    const { clinicId, owner, actor } = await makeClinic(4, [{ userId: dr }, { userId: member, role: "org:member" }, { userId: admin, role: "org:admin" }]);
    for (const person of [dr, owner, admin]) await seatsDb.reserveSeat(clinicId, person);
    const other = await makeClinic(2);

    expect(await takeSeatAway({ clinicId, targetUserId: dr, actor: { userId: member, name: "Mo Member" } })).toMatchObject({ ok: false, message: expect.stringContaining("no longer an admin") });
    // The other clinic's owner, asking about this clinic: not an admin here. And asking from their own clinic: the person is not in it.
    expect(await takeSeatAway({ clinicId, targetUserId: dr, actor: other.actor })).toMatchObject({ ok: false, message: expect.stringContaining("no longer an admin") });
    expect(await takeSeatAway({ clinicId: other.clinicId, targetUserId: dr, actor: other.actor })).toMatchObject({ ok: false, message: expect.stringContaining("not in your clinic") });
    expect(await takeSeatAway({ clinicId, targetUserId: owner, actor: { userId: admin, name: "Ada Admin" } })).toMatchObject({ ok: false, message: expect.stringContaining("account owner") });
    expect(await takeSeatAway({ clinicId, targetUserId: admin, actor: { userId: admin, name: "Ada Admin" } })).toMatchObject({ ok: false, message: expect.stringContaining("your own seat") });
    expect(await takeSeatAway({ clinicId, targetUserId: 42, actor })).toMatchObject({ ok: false, message: expect.stringContaining("not in your clinic") });
    expect(await seatsOf(clinicId)).toEqual([dr, owner, admin].sort());
  });

  it("two admins taking the same seat away at once: the seat is let go once, with one log entry", async () => {
    const [dr, admin] = [user(), user()];
    const { clinicId, actor } = await makeClinic(3, [{ userId: dr }, { userId: admin, role: "org:admin" }]);
    await seatsDb.reserveSeat(clinicId, dr);
    const before = (await logOf(clinicId)).length;

    const results = await Promise.all([
      takeSeatAway({ clinicId, targetUserId: dr, actor }),
      takeSeatAway({ clinicId, targetUserId: dr, actor: { userId: admin, name: "Ada Admin" } }),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await seatsOf(clinicId)).toEqual([]);
    expect((await logOf(clinicId)).filter((line) => line.includes("Seat taken away")).length).toBe(1);
    expect((await logOf(clinicId)).length).toBe(before + 1);
  });

  it("links the person already sent are not tied to their seat: a link keeps its clinic and name", async () => {
    const dr = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: dr, firstName: "Sam", lastName: "Lee" }]);
    await seatsDb.reserveSeat(clinicId, dr);
    await prisma.clinic.update({ where: { id: clinicId }, data: { categories: ["KNEE"] } });
    const video = await prisma.video.create({ data: { title: `Vitest seat video ${id()}`, category: "KNEE", videoUrl: "https://example.com/vitest.mp4", isPublished: true }, select: { id: true } });
    const { createShare, getShareByCode } = await import("./db/shares");
    const share = await createShare(clinicId, video.id, { sender: { clerkUserId: dr, fallbackName: "Sam Lee" } });
    await takeSeatAway({ clinicId, targetUserId: dr, actor });
    expect(await getShareByCode(share.code)).toMatchObject({ senderName: "Sam Lee", clinicId });
    await prisma.share.deleteMany({ where: { clinicId } });
    await prisma.video.delete({ where: { id: video.id } });
  });
});

describe("handing over the account owner", () => {
  it("keeps the count honest: no seat moves, the new owner keeps theirs, and the old owner without one stays without one", async () => {
    const next = user();
    const { clinicId, owner, actor } = await makeClinic(1, [{ userId: next, firstName: "Nia", lastName: "Next", role: "org:admin" }]);
    await seatsDb.reserveSeat(clinicId, next);
    expect(await seatsDb.getSeatSummary(clinicId)).toMatchObject({ inUse: 1, seats: 1 });

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true, message: "Nia Next is now the account owner. Seats were not changed." });
    expect(await seatsDb.getSeatSummary(clinicId)).toMatchObject({ inUse: 1, seats: 1 });
    expect(await ownerOf(clinicId)).toBe(next);
    expect(await seatsOf(clinicId)).toEqual([next]);
    const board = await checkSeats(clinicId);
    expect(board.people.find((person) => person.userId === owner)?.seat).toBe("waiting");
    expect(board.people.find((person) => person.userId === next)?.seat).toBe("held");
    expect(board.summary.inUse).toBe(1);
    expect(await logOf(clinicId)).toContainEqual(
      "Olive Owner (clinic admin): Account owner changed from Olive Owner to Nia Next (handed over by Olive Owner). Seats were not changed.",
    );
  });

  it("an old owner who already has a seat keeps it, and so does the new owner", async () => {
    const next = user();
    const { clinicId, owner, actor } = await makeClinic(2, [{ userId: next, role: "org:admin" }]);
    await seatsDb.reserveSeat(clinicId, next);
    await seatsDb.reserveSeat(clinicId, owner);

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true });
    expect(await seatsOf(clinicId)).toEqual([next, owner].sort());
    expect((await logOf(clinicId)).at(-1)).toContain("Seats were not changed.");
  });

  it("says so when the new owner holds no seat and none is free: they cannot open the library until given one", async () => {
    const [next, dr] = [user(), user()];
    const { clinicId, owner, actor } = await makeClinic(2, [{ userId: next, firstName: "Nia", lastName: "Next", role: "org:admin" }, { userId: dr }]);
    await seatsDb.reserveSeat(clinicId, dr);
    await seatsDb.reserveSeat(clinicId, owner);

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({
      ok: true,
      message: "Nia Next is now the account owner. Seats were not changed. Nia Next holds no seat, so cannot open the library until they are given one.",
    });
    expect(await seatsOf(clinicId)).toEqual([dr, owner].sort());
  });

  it("only to someone with admin on, and only by the owner", async () => {
    const [member, admin] = [user(), user()];
    const { clinicId, actor } = await makeClinic(2, [{ userId: member }, { userId: admin, role: "org:admin" }]);

    expect(await handOffOwner({ clinicId, toUserId: member, actor })).toMatchObject({ ok: false, message: expect.stringContaining("Switch admin on") });
    expect(await handOffOwner({ clinicId, toUserId: member, actor: { userId: admin, name: "Not Owner" } })).toMatchObject({ ok: false, message: expect.stringContaining("Only the account owner") });
    expect(await handOffOwner({ clinicId, toUserId: actor.userId, actor })).toMatchObject({ ok: false });
  });

  it("two handoffs from two tabs at once: one wins, the other is told and changes nothing", async () => {
    const [a, b] = [user(), user()];
    const { clinicId, actor } = await makeClinic(3, [{ userId: a, role: "org:admin" }, { userId: b, role: "org:admin" }]);

    const results = await Promise.all([handOffOwner({ clinicId, toUserId: a, actor }), handOffOwner({ clinicId, toUserId: b, actor })]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ message: expect.stringContaining("no longer the account owner") });
    expect([a, b]).toContain(await ownerOf(clinicId));
    expect((await logOf(clinicId)).filter((line) => line.includes("Account owner changed"))).toHaveLength(1);
  });
});

describe("Pulse staff setting the owner", () => {
  it("makes any current member the owner, switching admin on for them, and logs both", async () => {
    const member = user();
    const { clinicId, orgId } = await makeClinic(2, [{ userId: member, firstName: "Mo", lastName: "Member" }], { owner: null });

    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(member);
    expect(fakeClerk.roleOf(orgId, member)).toBe("org:admin");
    expect((await logOf(clinicId)).filter((line) => line.startsWith("Evan Miller:"))).toEqual([
      "Evan Miller: Admin switched on for Mo Member, to make them the account owner.",
      "Evan Miller: Account owner changed from nobody to Mo Member (set by Pulse 3D staff). Seats were not changed.",
    ]);
  });

  it("moves no seat when the old owner is still in the clinic: the new owner keeps theirs, the count is unchanged", async () => {
    const member = user();
    const { clinicId } = await makeClinic(1, [{ userId: member, firstName: "Mo", lastName: "Member" }]);
    await seatsDb.reserveSeat(clinicId, member);

    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(member);
    expect(await seatsOf(clinicId)).toEqual([member]);
    expect((await logOf(clinicId)).at(-1)).toContain("Seats were not changed.");
  });

  it("refuses someone who is not a member of this clinic, and changes nothing if Clerk will not make them an admin", async () => {
    const member = user();
    const { clinicId, owner } = await makeClinic(2, [{ userId: member }]);
    expect(await setOwnerByStaff({ clinicId, toUserId: user(), staffName: "Evan Miller" })).toMatchObject({ ok: false });

    fakeClerk.failNextWrites = 1;
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: false });
    expect(await ownerOf(clinicId)).toBe(owner);
  });
});

describe("the seat check", () => {
  it("notices the owner has left, clears the owner, and logs it", async () => {
    const dr = user();
    const { clinicId, orgId, owner } = await makeClinic(1, [{ userId: dr }]);
    fakeClerk.removeMember(orgId, owner);

    const board = await checkSeats(clinicId);
    expect(board.ownerUserId).toBeNull();
    expect(await ownerOf(clinicId)).toBeNull();
    expect((await logOf(clinicId)).at(-1)).toContain("the account owner is no longer in the clinic");
  });

  // Audit run 2, section 2: another admin acting in Clerk directly (its browser API, with the
  // permissions Clerk will not take away from org:admin), not through our People page. These
  // pin down what the app does TODAY: it refuses nothing, because it never sees the write, and
  // what it notices later carries no record of who did it.
  it("an admin removing the owner in Clerk directly: noticed only at the next check, logged as 'seats' with no name of who did it", async () => {
    const admin = user();
    const { clinicId, orgId, owner } = await makeClinic(1, [{ userId: admin, firstName: "Ada", lastName: "Admin", role: "org:admin" }]);
    fakeClerk.removeMember(orgId, owner); // what Clerk.organization.removeMember(owner) from the browser would do

    // Nothing on our side has changed yet: the owner is still on the row.
    expect(await ownerOf(clinicId)).toBe(owner);

    const board = await checkSeats(clinicId);
    expect(board.ownerUserId).toBeNull();
    expect(await ownerOf(clinicId)).toBeNull();
    const newest = (await logOf(clinicId)).at(-1) ?? "";
    expect(newest.startsWith("seats:")).toBe(true);
    expect(newest).toContain("the account owner is no longer in the clinic");
    // The same words as an owner who left on their own: no actor, no "removed".
    expect(newest).not.toMatch(/Ada|Admin \(|removed/);
  });

  it("an admin switching the owner's admin off in Clerk directly: shown on the board, refused by the live check, never logged", async () => {
    const admin = user();
    const { clinicId, orgId, owner } = await makeClinic(1, [{ userId: admin, firstName: "Ada", lastName: "Admin", role: "org:admin" }]);
    await checkSeats(clinicId); // settle the seats first (the waiting admin is given the free one), so only the role change is left
    const before = (await logOf(clinicId)).length;
    fakeClerk.setRoleOutsideTheApp(orgId, owner, "org:member"); // Clerk.organization.updateMember({ userId: owner, role: "org:member" })

    const board = await checkSeats(clinicId);
    expect(board.ownerUserId).toBe(owner); // still the owner on our row
    expect(board.ownerNotAdmin).toBe(true); // what /admin/people and /pulse show
    expect(await logOf(clinicId)).toHaveLength(before); // and nothing in the log says it happened, or who did it

    // The owner is refused by every action that asks Clerk live, until an admin switches it back on.
    fakeClerk.signIn(owner, orgId);
    expect(await confirmAdminWithClerk(clinicId)).toEqual({ ok: false, reason: "not-admin" });

    // The way back exists on our page: the other admin switches admin on again, logged under their name.
    expect(await setAdmin({ clinicId, targetUserId: owner, admin: true, actor: { userId: admin, name: "Ada Admin" } })).toEqual({ ok: true });
    expect((await logOf(clinicId)).at(-1)).toContain("Ada Admin (clinic admin): Admin switched on for Olive Owner");
    fakeClerk.signIn(owner, orgId);
    expect((await confirmAdminWithClerk(clinicId)).ok).toBe(true);
  });

  it("existing people who were once marked staff are shown waiting, and nobody is removed or relabelled", async () => {
    const [staff, surgeon] = [user(), user()];
    const { clinicId, orgId } = await makeClinic(1, [
      { userId: surgeon, metadata: { kind: "surgeon" }, joinedAt: 2 },
      { userId: staff, metadata: { kind: "staff" }, joinedAt: 3 },
    ]);
    await seatsDb.reserveSeat(clinicId, surgeon);

    const board = await checkSeats(clinicId);
    expect(board.people.find((person) => person.userId === staff)?.seat).toBe("waiting");
    // The staff member, and the account owner, who needs a seat too (2026-12-02).
    expect(board.waiting).toBe(2);
    expect(fakeClerk.isMember(orgId, staff)).toBe(true);
    expect(fakeClerk.writes).toEqual([]);
  });

  it("an empty answer from Clerk changes nothing", async () => {
    const dr = user();
    const { clinicId, orgId, owner } = await makeClinic(1, [{ userId: dr }]);
    await seatsDb.reserveSeat(clinicId, dr);
    fakeClerk.removeMember(orgId, dr);
    fakeClerk.removeMember(orgId, owner);

    await checkSeats(clinicId);
    expect(await seatsOf(clinicId)).toEqual([dr]);
    expect(await ownerOf(clinicId)).toBe(owner);
  });
});

describe("the owner email", () => {
  /** What each owner email was asked for, without the change's own id (which is a fresh log entry each time). */
  const asked = () => ownerEmails.mock.calls.map(([change]) => ({ ...change, changeId: typeof change.changeId }));

  it("a handover asks for one email to the new owner, keyed by its log entry, and none for the old owner", async () => {
    const next = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: next, firstName: "Nia", lastName: "Next", role: "org:admin" }]);

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ clinicId, changeId: "string", newOwnerId: next, changedBy: { handedOverBy: "Olive Owner" } }]);
    const entry = await prisma.clinicNote.findFirst({ where: { clinicId, body: { startsWith: "Account owner changed" } }, select: { id: true } });
    expect(ownerEmails.mock.calls[0][0].changeId).toBe(entry?.id);
  });

  it("the same handover sent twice (a double click, a retried request) asks for one email", async () => {
    const next = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: next, role: "org:admin" }]);

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true });
    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: false });
    expect(ownerEmails).toHaveBeenCalledTimes(1);
  });

  it("two handoffs from two tabs at once ask for one email, to the one who won", async () => {
    const [a, b] = [user(), user()];
    const { clinicId, actor } = await makeClinic(3, [{ userId: a, role: "org:admin" }, { userId: b, role: "org:admin" }]);

    await Promise.all([handOffOwner({ clinicId, toUserId: a, actor }), handOffOwner({ clinicId, toUserId: b, actor })]);
    expect(ownerEmails).toHaveBeenCalledTimes(1);
    expect(ownerEmails.mock.calls[0][0].newOwnerId).toBe(await ownerOf(clinicId));
  });

  it("a refused handover asks for nothing", async () => {
    const member = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: member }]);
    expect(await handOffOwner({ clinicId, toUserId: member, actor })).toMatchObject({ ok: false });
    expect(ownerEmails).not.toHaveBeenCalled();
  });

  it("the handover still goes through, and is logged, when the email fails", async () => {
    const next = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: next, firstName: "Nia", lastName: "Next", role: "org:admin" }]);
    ownerEmails.mockRejectedValueOnce(new Error("Resend is down"));

    expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true, message: expect.stringContaining("Nia Next is now the account owner.") });
    await Promise.resolve(ownerEmails.mock.results[0].value).catch(() => undefined);
    expect(await ownerOf(clinicId)).toBe(next);
    expect((await logOf(clinicId)).filter((line) => line.includes("Account owner changed"))).toHaveLength(1);
  });

  it("end to end with a stand-in for Resend: one email to the new owner's address, and no address or name in the log", async () => {
    const next = user();
    const { clinicId, actor } = await makeClinic(2, [{ userId: next, firstName: "Nia", lastName: "Next", role: "org:admin", identifier: "nia.next@example.test" }]);
    const sent: { to: string[]; text: string; key: string | null }[] = [];
    vi.stubEnv("RESEND_API_KEY", "re_madeup_for_tests");
    vi.stubEnv("EMAIL_FROM", "Pulse 3D <no-reply@example.test>");
    vi.stubEnv("APP_ORIGINS", "https://app.example.test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        sent.push({ to: body.to, text: body.text, key: (init.headers as Record<string, string>)["Idempotency-Key"] ?? null });
        return new Response("{}", { status: 200 });
      }),
    );
    const logged: string[] = [];
    vi.mocked(console.error).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    try {
      expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: true });
      expect(await ownerEmails.mock.results[0].value).toEqual({ newOwner: { sent: true }, formerOwner: null });
      expect(await handOffOwner({ clinicId, toUserId: next, actor })).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["nia.next@example.test"]);
    expect(sent[0].text).toContain("Olive Owner handed the account over to you.");
    expect(sent[0].text).toContain("https://app.example.test/admin/people");
    expect(sent[0].key).toMatch(/^owner-change-[0-9a-f]{64}$/);
    for (const line of logged) for (const secret of ["@", "Nia", "Olive", "Vitest seat clinic"]) expect(line).not.toContain(secret);
  });

  it("Pulse staff setting the owner asks for one email to the new owner, and one to the old owner who is still in the clinic", async () => {
    const member = user();
    const { clinicId, owner } = await makeClinic(2, [{ userId: member, firstName: "Mo", lastName: "Member" }]);

    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ clinicId, changeId: "string", newOwnerId: member, changedBy: { pulse: true }, tellFormerOwner: owner }]);

    // Asked again for the same person: nothing changes, nothing is logged, nothing more is sent.
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true, message: expect.stringContaining("was already") });
    expect(ownerEmails).toHaveBeenCalledTimes(1);
  });

  it("Pulse staff overlapping a handover on People: the former owner emailed is the one found under the lock, not the one read before", async () => {
    const member = user();
    const handedTo = user();
    const { clinicId } = await makeClinic(2, [
      { userId: member, firstName: "Mo", lastName: "Member" },
      { userId: handedTo, firstName: "Ada", lastName: "Admin", role: "org:admin" },
    ]);
    // Forced overlap: staff switch admin on for Mo in Clerk (after the clinic was read); in that gap the owner hands over to Ada.
    fakeClerk.beforeWrite = async () => {
      fakeClerk.beforeWrite = null;
      await setClinicOwner(clinicId, handedTo, { newOwnerName: "Ada Admin", oldOwnerName: "Olive Owner", how: "handed over on the People page" }, "Olive Owner");
    };
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(member);
    expect(asked()).toEqual([{ clinicId, changeId: "string", newOwnerId: member, changedBy: { pulse: true }, tellFormerOwner: handedTo }]);
  });

  it("Pulse staff setting the owner of a clinic that had none tells only the new owner", async () => {
    const member = user();
    const { clinicId } = await makeClinic(2, [{ userId: member }], { owner: null });
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ clinicId, changeId: "string", newOwnerId: member, changedBy: { pulse: true }, tellFormerOwner: null }]);
  });

  it("Pulse staff replacing an owner who has left the clinic tells only the new owner", async () => {
    const member = user();
    const { clinicId, orgId, owner } = await makeClinic(2, [{ userId: member, role: "org:admin" }]);
    fakeClerk.removeMember(orgId, owner);
    // The seat check has not run yet, so our row still names the old owner.
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ clinicId, changeId: "string", newOwnerId: member, changedBy: { pulse: true }, tellFormerOwner: null }]);
  });

  it("Pulse staff: the owner is still set when the email fails", async () => {
    const member = user();
    const { clinicId } = await makeClinic(2, [{ userId: member }]);
    ownerEmails.mockImplementationOnce(() => {
      throw new Error("Resend is down");
    });
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(member);
  });

  it("creating a clinic at sign-up sends nothing: the creator was never handed anything", async () => {
    const orgId = `org_test_${id()}`;
    const creator = user();
    fakeClerk.addOrg(orgId, `Vitest signup ${id()}`, [{ userId: creator, role: "org:admin" }], creator);
    fakeClerk.signIn(creator, orgId);
    const clinic = await getCurrentClinic();
    if (clinic) createdClinicIds.push(clinic.id);
    expect(clinic?.isOwner).toBe(true);
    expect(ownerEmails).not.toHaveBeenCalled();
  });

  it("the seat check clearing an owner who left sends nothing: nobody became the owner", async () => {
    const { clinicId, orgId, owner } = await makeClinic(1, [{ userId: user(), role: "org:admin" }]);
    fakeClerk.removeMember(orgId, owner);
    await checkSeats(clinicId);
    await checkSeats(clinicId);
    expect(await ownerOf(clinicId)).toBeNull();
    expect(ownerEmails).not.toHaveBeenCalled();
  });
});

describe("the only way round the seats", () => {
  it("only lib/seat-changes.ts uses the Clerk writes in lib/people.ts", () => {
    const writers = ["sendInvitationFromClerk", "revokeInvitationInClerk", "setRoleInClerk", "removeFromClerk", "clearOwnerInviteMark"];
    const root = process.cwd().replace(/\\/g, "/");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", ".next", ".git"].includes(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          const text = readFileSync(path, "utf8");
          const direct = /updateOrganizationMembership\b|deleteOrganizationMembership|createOrganizationInvitation|revokeOrganizationInvitation/.test(text);
          if (writers.some((writer) => text.includes(writer)) || direct) offenders.push(path.replace(/\\/g, "/").slice(root.length + 1));
        }
      }
    };
    for (const dir of ["app", "lib", "components", "prisma"]) walk(join(process.cwd(), dir));
    // lib/people.ts defines them, lib/seat-changes.ts is the one caller, and the stand-in for Clerk answers them.
    expect(offenders.sort()).toEqual(["lib/people.ts", "lib/seat-changes.ts", "lib/testing/fake-clerk.ts"]);
  });
});

describe("sending an invitation again (Evan, 2026-11-30)", () => {
  it("revokes the old one, sends a new one to the same address and role, and keeps the very same seat hold", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "again@example.test", role: "admin", actor });
    const [old] = fakeClerk.invitations(orgId);
    const [holdBefore] = await holdsOf(clinicId);

    expect(await resendInvitation({ clinicId, invitationId: old.id, actor, acceptUrl: "https://app.example.test/sign-up" })).toEqual({ ok: true, message: "Invitation sent again." });

    const all = fakeClerk.invitations(orgId);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ id: old.id, status: "revoked" });
    expect(all[1]).toMatchObject({ emailAddress: "again@example.test", role: "org:admin", status: "pending", publicMetadata: { seatHold: holdBefore.id } });
    expect(new URL(all[1].redirectUrl ?? "").pathname).toBe("/sign-up");
    // One hold, the same row, now pointing at the new invitation: the seat never left it.
    expect(await holdsOf(clinicId)).toEqual([expect.objectContaining({ id: holdBefore.id, clerkInvitationId: all[1].id })]);
    expect((await logOf(clinicId)).at(-1)).toBe("Olive Owner (clinic admin): Invitation sent again as Member with admin, still holding the same seat. Now 1 of 1 seat in use (1 by an invitation).");
    // Revoke first, then send: Clerk refuses a second open invitation to the same address.
    expect(fakeClerk.writes.slice(-2).map((write) => write.op)).toEqual(["revoke", "invite"]);
  });

  it("pressed twice: the second press changes nothing, so only one new email goes out", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "twice@example.test", role: "member", actor });
    const [old] = fakeClerk.invitations(orgId);

    const results = await Promise.all([resendInvitation({ clinicId, invitationId: old.id, actor }), resendInvitation({ clinicId, invitationId: old.id, actor })]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ message: expect.stringContaining("no longer open") });
    expect(fakeClerk.invitations(orgId).filter((invitation) => invitation.status === "pending")).toHaveLength(1);
    expect(await holdsOf(clinicId)).toHaveLength(1);
  });

  it("never frees the seat in between: an invitation or a seat check in the gap cannot take it or let it go", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "held@example.test", role: "member", actor });
    const [old] = fakeClerk.invitations(orgId);

    let inTheGap: Awaited<ReturnType<typeof inviteSomeone>> | null = null;
    fakeClerk.beforeWrite = async (write) => {
      if (write.op !== "invite" || inTheGap) return;
      // The old invitation is revoked by now and the new one not yet made. Someone else reaches for the last seat, and the check runs.
      fakeClerk.beforeWrite = null;
      await checkSeats(clinicId);
      inTheGap = await inviteSomeone({ clinicId, email: "other@example.test", role: "member", actor });
    };

    expect(await resendInvitation({ clinicId, invitationId: old.id, actor })).toMatchObject({ ok: true });
    expect(inTheGap).toMatchObject({ ok: false, message: expect.stringContaining("taken") });
    const holds = await holdsOf(clinicId);
    expect(holds).toHaveLength(1);
    expect(holds[0].clerkInvitationId).toBe(fakeClerk.invitations(orgId).find((invitation) => invitation.status === "pending")?.id);
  });

  it("when Clerk will not revoke the old one, nothing changes and the hold is linked back to it", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "stay@example.test", role: "member", actor });
    const [old] = fakeClerk.invitations(orgId);
    fakeClerk.failNextWrites = 1;

    expect(await resendInvitation({ clinicId, invitationId: old.id, actor })).toMatchObject({ ok: false, message: expect.stringContaining("Nothing was changed") });
    expect(fakeClerk.invitations(orgId)).toEqual([expect.objectContaining({ id: old.id, status: "pending" })]);
    expect(await holdsOf(clinicId)).toEqual([expect.objectContaining({ clerkInvitationId: old.id })]);
  });

  it("when the new one cannot be sent after the old one was revoked, says so plainly and frees the seat with a log line", async () => {
    const { clinicId, orgId, actor } = await makeClinic(1);
    await inviteSomeone({ clinicId, email: "lost@example.test", role: "member", actor });
    const [old] = fakeClerk.invitations(orgId);
    fakeClerk.beforeWrite = (write) => {
      if (write.op === "invite") fakeClerk.failNextWrites = 1;
    };

    expect(await resendInvitation({ clinicId, invitationId: old.id, actor })).toMatchObject({ ok: false, message: expect.stringContaining("Invite lost@example.test again") });
    expect(await holdsOf(clinicId)).toEqual([]);
    expect((await logOf(clinicId)).at(-1)).toContain("An invitation could not be sent again, so the seat it held is free.");
  });

  it("refuses another clinic's invitation, one sent from outside the page, and a made-up id, sending nothing", async () => {
    const mine = await makeClinic(2);
    const theirs = await makeClinic(2);
    await inviteSomeone({ clinicId: theirs.clinicId, email: "theirs@example.test", role: "member", actor: theirs.actor });
    const outside = fakeClerk.inviteOutsideTheApp(mine.orgId, "outside@example.test");
    const writes = fakeClerk.writes.length;

    expect(await resendInvitation({ clinicId: mine.clinicId, invitationId: fakeClerk.invitations(theirs.orgId)[0].id, actor: mine.actor })).toMatchObject({ ok: false });
    expect(await resendInvitation({ clinicId: mine.clinicId, invitationId: outside, actor: mine.actor })).toMatchObject({ ok: false, message: expect.stringContaining("holds no seat") });
    expect(await resendInvitation({ clinicId: mine.clinicId, invitationId: "not an id!", actor: mine.actor })).toMatchObject({ ok: false });
    expect(fakeClerk.writes.length).toBe(writes);
  });

  it("refuses someone who is no longer an admin", async () => {
    const member = user();
    const { clinicId, orgId, actor } = await makeClinic(2, [{ userId: member, role: "org:member" }]);
    await inviteSomeone({ clinicId, email: "x@example.test", role: "member", actor });
    const [old] = fakeClerk.invitations(orgId);

    expect(await resendInvitation({ clinicId, invitationId: old.id, actor: { userId: member, name: "Mo Member" } })).toMatchObject({ ok: false, message: expect.stringContaining("no longer an admin") });
    expect(fakeClerk.invitations(orgId)[0].status).toBe("pending");
  });
});
