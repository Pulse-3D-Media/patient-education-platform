import "server-only";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { SignInUnavailableError, askClerk } from "./clerk-timeout";
import { TimeoutError } from "./timeout";
import { ADMIN_ROLE, clerkRole, type Role } from "./role-names";
import { OWNER_INVITE_KEY, SEAT_HOLD_KEY, holdIdFromMetadata, ownerInviterFromMetadata } from "./seats";
import { defaultSenderName } from "./sender-name";

/**
 * The people in a clinic, read from and written to Clerk. Membership, role
 * and invitations all live in Clerk, not in our database (rule 2 also keeps
 * our database free of anything about people but an id), so this file talks
 * to Clerk's backend API and nothing here goes through lib/db.
 *
 * Takes a Clerk organization id, which only lib/clinic.ts and
 * lib/seat-changes.ts should be holding. Never confuse it with a clinic id.
 *
 * THE WRITES (a role, a removal, an invitation sent or revoked) MAY ONLY BE
 * CALLED FROM lib/seat-changes.ts. Each one is tied to the clinic's seats or
 * to the account owner, and the checks for those live there: a seat held
 * under the clinic's lock before an invitation goes out, the owner never
 * removed or made a plain member. lib/seat-changes.test.ts reads the source
 * tree and fails if anything else imports them.
 *
 * EVERY CALL TO CLERK HERE HAS A TIME LIMIT (askClerk in lib/clerk-timeout.ts,
 * five seconds). A slow or failing Clerk becomes one SignInUnavailableError,
 * which every caller already answers with a plain sentence, so a page or a
 * button never hangs waiting for Clerk. For a write, a timeout means "we do
 * not know": the write may still land after we stopped waiting. The callers
 * in lib/seat-changes.ts say so (isClerkTimeout below) rather than "nothing
 * was changed", and the seat check puts the seats right either way.
 */

/** One person in the clinic, as the People section shows them. */
export type Person = {
  userId: string;
  /** "Jane Smith", or the email when no name is set. */
  name: string;
  email: string;
  imageUrl: string;
  role: Role;
  /** When they joined the clinic, in milliseconds. Decides who is given a free seat first (lib/seats.ts). */
  joinedAt: number;
  /** The seat hold their membership carries, when they accepted an invitation sent from our People page. See lib/seats.ts. */
  seatHoldId: string | null;
  /** The staff name, when they joined by accepting the clinic's owner invitation and have not been made owner from it yet (OWNER_INVITE_KEY in lib/seats.ts). */
  ownerInvitedBy?: string | null;
  /**
   * "Jane Smith", their first and last name in Clerk as they are (no "Dr." added since 2026-11-16): what patients
   * see on links they send unless an admin typed another name for them
   * (lib/sender-name.ts). Null when Clerk has no name; never their email.
   */
  defaultPatientName?: string | null;
};

/** One Clerk membership, as the app reads it. */
type Membership = {
  role: string;
  createdAt: number;
  publicMetadata?: Record<string, unknown> | null;
  publicUserData?: { userId: string; firstName?: string | null; lastName?: string | null; identifier: string; imageUrl: string } | null;
};

function toPerson(membership: Membership): Person | null {
  const user = membership.publicUserData;
  if (!user) return null;
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ");
  return {
    userId: user.userId,
    name: fullName || user.identifier,
    email: user.identifier,
    imageUrl: user.imageUrl,
    role: membership.role === ADMIN_ROLE ? "admin" : "member",
    joinedAt: membership.createdAt,
    seatHoldId: holdIdFromMetadata(membership.publicMetadata),
    ownerInvitedBy: ownerInviterFromMetadata(membership.publicMetadata),
    defaultPatientName: defaultSenderName(user.firstName, user.lastName),
  };
}

/**
 * Everyone in the organization, admins first, then by name. Clerk pages the
 * list; a clinic is at most 20 people on Clerk's free plan, so one page of
 * 100 is every page there is, but the loop is here in case that changes.
 */
export async function listPeople(clerkOrgId: string): Promise<Person[]> {
  const client = await clerkClient();
  const people: Person[] = [];

  for (let offset = 0; ; offset += 100) {
    const page = await askClerk(
      client.organizations.getOrganizationMembershipList({
        organizationId: clerkOrgId,
        limit: 100,
        offset,
      }),
      "the clinic's people",
    );

    for (const membership of page.data) {
      const person = toPerson(membership);
      if (person) people.push(person);
    }

    if (offset + page.data.length >= page.totalCount || page.data.length === 0) break;
  }

  return people.sort((a, b) => {
    if (a.role !== b.role) return a.role === "admin" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * One person in the organization, or null when that user is not a member of
 * it. This is the check that a user id sent by the browser really belongs to
 * the admin's own clinic, made before anything is written for them.
 */
export async function getMember(clerkOrgId: string, userId: string): Promise<Person | null> {
  const client = await clerkClient();
  const page = await askClerk(
    client.organizations.getOrganizationMembershipList({
      organizationId: clerkOrgId,
      userId: [userId],
      limit: 1,
    }),
    "one person in the clinic",
  );
  const membership = page.data[0];
  // Clerk filters by the user id we gave it; checked again here, so a lookup
  // that came back with someone else can never be mistaken for a match.
  const person = membership ? toPerson(membership) : null;
  return person && person.userId === userId ? person : null;
}

/**
 * The signed-in person's name, for the clinic log: "Jane Smith", or their
 * email when no name is set, or null when nobody is signed in. Read from
 * Clerk on the server; never taken from anything the browser sent. It goes
 * into the log Pulse staff read, which is about staff, never patients.
 */
export async function getSignedInName(): Promise<string | null> {
  const { userId } = await auth();
  if (!userId) return null;
  const client = await clerkClient();
  const user = await askClerk(client.users.getUser(userId), "the signed-in person's name");
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ");
  return fullName || user.emailAddresses[0]?.emailAddress || userId;
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

/** One open invitation, as the People page shows it. */
export type OpenInvitation = {
  id: string;
  email: string;
  role: Role;
  /** The seat hold it carries, or null for an invitation made outside our People page (it holds no seat). */
  seatHoldId: string | null;
  /** The staff name when this is the clinic's owner invitation, sent from the guided set-up on /pulse; otherwise null. */
  ownerInvitedBy: string | null;
  /** When it was sent, in milliseconds. */
  createdAt: number;
};

/** The organization's open invitations, newest first. Bounded like the member list. */
export async function listOpenInvitations(clerkOrgId: string): Promise<OpenInvitation[]> {
  const client = await clerkClient();
  const page = await askClerk(
    client.organizations.getOrganizationInvitationList({ organizationId: clerkOrgId, status: ["pending"], limit: 100 }),
    "the clinic's open invitations",
  );
  return page.data
    .map((invitation) => ({
      id: invitation.id,
      email: invitation.emailAddress,
      role: (invitation.role === ADMIN_ROLE ? "admin" : "member") as Role,
      seatHoldId: holdIdFromMetadata(invitation.publicMetadata as Record<string, unknown> | null),
      ownerInvitedBy: ownerInviterFromMetadata(invitation.publicMetadata as Record<string, unknown> | null),
      createdAt: invitation.createdAt,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Whether one invitation of this organization is still open. False when Clerk
 * says it was accepted, revoked or expired, or does not know it (in this
 * organization). Throws when Clerk cannot be asked, so a hold is never let
 * go on a failed call.
 */
export async function invitationIsOpen(clerkOrgId: string, invitationId: string): Promise<boolean> {
  const client = await clerkClient();
  const invitation = await askClerk(
    client.organizations.getOrganizationInvitation({ organizationId: clerkOrgId, invitationId }).catch((error: unknown) => {
      // "Not found" is an answer (the invitation is not open here), not a failure. Anything else is a failure.
      if (typeof error === "object" && error !== null && (error as { status?: unknown }).status === 404) return null;
      throw error;
    }),
    "one invitation",
  );
  return invitation !== null && invitation.organizationId === clerkOrgId && invitation.status === "pending";
}

/**
 * Did this call fail because Clerk did not answer in time (as opposed to
 * answering with a refusal)? For a write, that means it may still have gone
 * through, so the caller must not say "nothing was changed".
 */
export function isClerkTimeout(error: unknown): boolean {
  return error instanceof SignInUnavailableError && error.cause instanceof TimeoutError;
}

/** A plain check that an email address looks like one. Clerk checks it properly; this only turns a typo into a sentence. */
export function parseEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

// ---------------------------------------------------------------------------
// The writes. ONLY lib/seat-changes.ts may call these (see the top of this file).
// ---------------------------------------------------------------------------

/**
 * Ask Clerk to send an invitation carrying one of our seat holds. Returns
 * Clerk's invitation id.
 *
 * `acceptUrl` is our own /sign-up page on this deployment. The link in the
 * email goes to Clerk first, which checks it and then sends the person there
 * with the invitation's ticket; the sign-up page finishes accepting it (or
 * hands a person who already has an account to /sign-in). Without it Clerk
 * uses its own hosted pages, which end on a page of Clerk's that does not
 * lead back to the app.
 */
export async function sendInvitationFromClerk(
  clerkOrgId: string,
  args: { email: string; role: Role; inviterUserId: string | null; seatHoldId: string; acceptUrl: string | null; ownerInvitedBy?: string | null },
) {
  const client = await clerkClient();
  const invitation = await askClerk(
    client.organizations.createOrganizationInvitation({
      organizationId: clerkOrgId,
      emailAddress: args.email,
      role: clerkRole(args.role),
      // Null when Pulse staff invite from /pulse: they are not in the clinic, so Clerk is not told who invited.
      ...(args.inviterUserId ? { inviterUserId: args.inviterUserId } : {}),
      // Clerk copies this onto the membership when the invitation is accepted,
      // which is how the seat check knows whose seat the hold was.
      publicMetadata: { [SEAT_HOLD_KEY]: args.seatHoldId, ...(args.ownerInvitedBy ? { [OWNER_INVITE_KEY]: args.ownerInvitedBy } : {}) },
      ...(args.acceptUrl ? { redirectUrl: args.acceptUrl } : {}),
    }),
    "sending an invitation",
  );
  return invitation.id;
}

/** Revoke one invitation of this organization. */
export async function revokeInvitationInClerk(clerkOrgId: string, invitationId: string, requestingUserId: string | null) {
  const client = await clerkClient();
  // Null when Pulse staff revoke from /pulse: they are not in the clinic, so Clerk is not told who asked.
  await askClerk(
    client.organizations.revokeOrganizationInvitation({ organizationId: clerkOrgId, invitationId, ...(requestingUserId ? { requestingUserId } : {}) }),
    "revoking an invitation",
  );
}

/** Take the owner invitation's mark off a membership, once the seat check has acted on it. Clerk removes a key set to null. */
export async function clearOwnerInviteMark(clerkOrgId: string, userId: string) {
  const client = await clerkClient();
  await askClerk(
    client.organizations.updateOrganizationMembershipMetadata({ organizationId: clerkOrgId, userId, publicMetadata: { [OWNER_INVITE_KEY]: null } }),
    "clearing an owner invitation's mark",
  );
}

/**
 * True when Clerk answered "not found" (a 404), as for an organization that was deleted in Clerk, rather than
 * failing to answer. askClerk wraps the failure, so the answer is on the error itself or on its cause.
 */
export function isClerkNotFound(error: unknown): boolean {
  const statusOf = (value: unknown) => (typeof value === "object" && value !== null ? (value as { status?: unknown }).status : undefined);
  return statusOf(error) === 404 || statusOf(typeof error === "object" && error !== null ? (error as { cause?: unknown }).cause : undefined) === 404;
}

/**
 * Whether this organization still exists in Clerk: false when Clerk says it does not (deleted, say an old test
 * clinic's), true when it does, null when Clerk could not be asked. Read only, to tell "gone for good" from
 * "try again in a minute".
 */
export async function organizationExists(clerkOrgId: string): Promise<boolean | null> {
  const client = await clerkClient();
  try {
    await askClerk(client.organizations.getOrganization({ organizationId: clerkOrgId }), "the clinic's organization");
    return true;
  } catch (error) {
    return isClerkNotFound(error) ? false : null;
  }
}

/** Switch one member's role between admin and member. */
export async function setRoleInClerk(clerkOrgId: string, userId: string, role: Role) {
  const client = await clerkClient();
  await askClerk(client.organizations.updateOrganizationMembership({ organizationId: clerkOrgId, userId, role: clerkRole(role) }), "changing a role");
}

/**
 * Delete a clinic's organization, for a clinic deleted on /pulse at its own
 * request (lib/clinic-deletion.ts). Its members lose the clinic; their own
 * Clerk accounts are left alone (Evan, 2026-12-04). An organization that is
 * already gone counts as done, so a retry is harmless.
 */
export async function deleteOrganizationInClerk(clerkOrgId: string): Promise<void> {
  const client = await clerkClient();
  try {
    await askClerk(client.organizations.deleteOrganization(clerkOrgId), "deleting the clinic's organization");
  } catch (error) {
    if (isClerkNotFound(error)) return;
    throw error;
  }
}

/** Take one person out of the organization. */
export async function removeFromClerk(clerkOrgId: string, userId: string) {
  const client = await clerkClient();
  await askClerk(client.organizations.deleteOrganizationMembership({ organizationId: clerkOrgId, userId }), "removing a person");
}

/**
 * The mark on an organization our server made from /pulse's "New clinic" (lib/new-clinic.ts): the Clerk user id of
 * the staff member who pressed it. In the organization's PRIVATE metadata, which only our server can read or set.
 */
export const PULSE_MADE_KEY = "pulseNewClinicBy";

/**
 * Make a new, empty Clerk organization and return its id. ONLY lib/new-clinic.ts calls it.
 *
 * `createdBy` is left out on purpose. Clerk's documentation says the user named there "will become an admin for the
 * Organization", which would put the staff member who pressed the button into the clinic as a person. Without it,
 * Clerk records no creator and adds nobody, so the clinic starts with no members and no owner, and the owner step
 * offers the invitation. Made with this deployment's own Clerk keys: a preview's test instance or production's.
 */
export async function createOrganizationInClerk(name: string, staffUserId: string): Promise<{ id: string; name: string }> {
  const client = await clerkClient();
  const organization = await askClerk(
    client.organizations.createOrganization({ name, privateMetadata: { [PULSE_MADE_KEY]: staffUserId } }),
    "creating the clinic's organization",
  );
  return { id: organization.id, name: organization.name };
}

/**
 * An organization this staff member made from "New clinic" in the last `withinMs`, with exactly this name (capitals
 * and spaces aside), or null. How a second press or a retry finds the one the first press made instead of making
 * another. Throws when Clerk cannot be asked, so a press never makes a second organization blind.
 */
export async function findRecentPulseMadeOrganization(name: string, staffUserId: string, withinMs: number): Promise<{ id: string; name: string } | null> {
  const client = await clerkClient();
  const list = await askClerk(client.organizations.getOrganizationList({ query: name, limit: 100 }), "looking for the clinic's organization");
  const wanted = name.trim().toLowerCase();
  const since = Date.now() - withinMs;
  const match = list.data.find(
    (organization) =>
      organization.privateMetadata?.[PULSE_MADE_KEY] === staffUserId && organization.name.trim().toLowerCase() === wanted && organization.createdAt >= since,
  );
  return match ? { id: match.id, name: match.name } : null;
}
