import { Prisma, type ClinicStatus, type PracticeType, type StaffAccess } from "@prisma/client";
import type { Category } from "../categories";
import { PRACTICE_TYPE_WORDS, STAFF_ACCESS_WORDS, effectiveAccess, hasLiveSubscription } from "../billing-state";
import { DEFAULT_BRAND_FONT, DEFAULT_BRAND_THEME, brandFontLabel, brandThemeLabel, parseBrandFont, parseBrandTheme } from "../branding";
import { labelsInOrder, type CategoryDetails } from "../categories";
import { getCategoryList } from "./category-config";
import { UNNAMED_CLINIC, nameFromClerk } from "../clinic-identity";
import { clinicIsOpen } from "../clinic-status";
import { SETUP_OPEN_REASON, setupGaps, setupRefusal } from "../clinic-setup";
import { clampPage } from "../paging";
import { formatUsPhone } from "../phone";
import { SETUP_START } from "../setup";
import { checkSeatReduction, isClerkUserId, overAllocatedWords, seatSummary } from "../seats";
import { readBillingFacts } from "./billing";
import { readClinicLocked } from "./clinic-lock";
import { prisma } from "./client";
import { countSeatsInUseIn, seatOwnerIfDue } from "./seats";

/**
 * Queries for the Clinic table.
 *
 * A Clinic row is our side of a Clerk organization (the thing a person signs
 * in to). The two ids are different: a Clerk organization id starts with
 * "org_" and a clinic id is the cuid in our own database. Nothing else in the
 * app should ever hold an organization id; getCurrentClinic() in
 * lib/clinic.ts turns it into a clinic and the rest of the app only sees
 * that.
 *
 * These functions do not take a clinicId first, unlike the share queries,
 * because they are how a clinicId is found in the first place.
 */

/**
 * The fields the clinic side of the app reads about a clinic. noticeText and
 * showPlaceholders are set by Pulse staff and change what the clinic sees.
 * The phone, brand colour, brand font and light-or-dark mode are the clinic's branding, which
 * its own admin can edit too (/admin/branding). Nothing internal (notes,
 * status reasons, the pricing pin) is in here.
 */
const CLINIC_FIELDS = {
  id: true,
  name: true,
  clerkOrgId: true,
  deletedAt: true,
  status: true,
  graceEndsAt: true,
  practiceType: true,
  logoUrl: true,
  noticeText: true,
  showPlaceholders: true,
  phone: true,
  brandColor: true,
  brandFont: true,
  brandTheme: true,
  ownerClerkUserId: true,
  // The categories on the plan, for the library's sidebar (lib/clinic.ts). Access itself is always decided from getClinicAccess().
  categories: true,
  // Where the clinic's setup stands, for the library's "Finish setup" reminder (lib/setup.ts). Read with the rest, so nothing extra.
  setupStep: true,
  setupDone: true,
} as const;

/** What Clerk tells us about an organization that we keep a copy of. */
export type ClerkOrgDetails = {
  name: string;
  /** The organization's logo address, or null when it has none (Clerk's default avatar does not count). */
  logoUrl: string | null;
  /**
   * The account owner to record IF this is the visit that creates the
   * clinic: the person who created the Clerk organization. Never used to
   * change the owner of a clinic that already exists.
   */
  creatorClerkUserId?: string | null;
};

/** A clinic as an operator script lists it: its id and the Clerk organization it is linked to, if any. */
export type NamedClinic = { id: string; clerkOrgId: string | null };

/**
 * Every clinic whose name is exactly `name` (same capitals, same spaces), at
 * most `limit` of them, oldest first. For `npm run db:seed` only, through
 * prisma/seed-clinic.ts. A name is NOT an identity: it is copied from the
 * clinic's Clerk organization, which anyone making an organization can name
 * as they like, so a caller must never treat a match as "the" clinic without
 * showing which organization it belongs to.
 */
export async function listClinicsNamed(name: string, limit: number): Promise<NamedClinic[]> {
  return prisma.clinic.findMany({
    where: { name },
    select: { id: true, clerkOrgId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
  });
}

/**
 * The clinic linked to one Clerk organization, or null if no clinic exists
 * for that organization yet. clerkOrgId is unique, so at most one clinic can
 * match.
 */
export async function getClinicByClerkOrgId(clerkOrgId: string) {
  return prisma.clinic.findUnique({
    where: { clerkOrgId },
    select: CLINIC_FIELDS,
  });
}

/**
 * Make sure a Clinic row exists for one Clerk organization, and keep its
 * name and logo in step with Clerk. Called on every signed-in visit.
 *
 * The first time an organization is seen, a clinic is created for it with
 * status PENDING (it has not chosen a plan yet) and the person who created
 * the organization as its account owner. After that, the name and
 * logo are updated only when Clerk's copy has changed; an unchanged visit
 * writes nothing.
 *
 * This is an upsert keyed on clerkOrgId, which is unique, so two requests
 * arriving at the same moment for a brand-new organization cannot make two
 * rows: the database lets one insert through and turns the other into the
 * update. Neither request fails.
 *
 * Returns the row as it now is.
 */
export async function upsertClinicForClerkOrg(clerkOrgId: string, details: ClerkOrgDetails) {
  const existing = await getClinicByClerkOrgId(clerkOrgId);

  // A clinic deleted on /pulse whose organization Clerk has not deleted yet:
  // a former member's visit lands here and changes nothing (Clerk's name and
  // logo are never copied back). The clinic is closed, so they are shut out.
  if (existing?.deletedAt) return existing;

  // Clerk's copy of the name was typed into Clerk's own form, where our rules
  // do not run, so it is put through the same rule an office admin's rename
  // follows (nameFromClerk cleans it: one line, no hidden characters, at most
  // 100 characters). When nothing usable is left, the clinic keeps the name
  // it has: a real clinic never loses its name to a bad copy in Clerk.
  const cleaned = nameFromClerk(details.name);
  const name = cleaned ?? existing?.name ?? UNNAMED_CLINIC;

  // The logo is copied only when Clerk has one. When the organization has no
  // logo of its own, a logo Pulse staff set on /pulse is left in place rather
  // than wiped on the clinic's next sign-in.
  const logoUrl = details.logoUrl ?? existing?.logoUrl ?? null;

  // The usual visit: nothing has changed, and nothing is written. This is the
  // one read every signed-in page makes here, so the check above is pure.
  if (existing && existing.name === name && existing.logoUrl === logoUrl) {
    return existing;
  }

  if (!existing) {
    // A brand-new organization. An upsert keyed on clerkOrgId, so two first
    // visits at once make one row (the second becomes an update). Making the
    // clinic is not a change to it, so no log entry.
    return prisma.clinic.upsert({
      where: { clerkOrgId },
      // The owner is written on create only. An existing clinic's owner is
      // moved by a handoff or by Pulse staff (setClinicOwner below), never here.
      create: {
        clerkOrgId,
        name,
        logoUrl,
        status: "PENDING",
        ownerClerkUserId: isClerkUserId(details.creatorClerkUserId) ? details.creatorClerkUserId : null,
        // A clinic made from now on goes through setup (lib/setup.ts). Clinics made before have it empty, and count as set up.
        setupStep: SETUP_START,
      },
      // When Clerk has no image, omit the column entirely. Writing the logo
      // from the earlier read could overwrite a concurrent Pulse branding save.
      update: { ...(cleaned !== null ? { name: cleaned } : {}), ...(details.logoUrl !== null ? { logoUrl: details.logoUrl } : {}) },
      select: CLINIC_FIELDS,
    });
  }

  // Clerk's name or logo changed (renamed or uploaded in Clerk directly, or
  // by Clerk's own pieces). The change and its clinic-log entry are written
  // together under the clinic's row lock, as on /admin/branding, so two
  // visits at once log it once: the second reads what the first wrote and
  // finds nothing to change. A rename or upload made on /admin/branding has
  // already been copied here with its own entry, so its next visit writes
  // nothing.
  await changeClinicWithLog(
    existing.id,
    async (before) => ({
      ...(cleaned !== null && before.name !== cleaned ? { name: cleaned } : {}),
      // Only Clerk's own logo is ever written, never the one read before the
      // lock: a Pulse branding save in between must not be overwritten.
      ...(details.logoUrl !== null && before.logoUrl !== details.logoUrl ? { logoUrl: details.logoUrl } : {}),
    }),
    (before, values) => clerkSyncWords(before, values),
    "Clerk",
  );
  // Read again for the fields the signed-in pages need. Only on a visit that
  // found a change, which is rare, so the usual visit stays at one read.
  const after = await getClinicByClerkOrgId(clerkOrgId);
  if (!after) throw new Error("The clinic could not be read back after its name or logo was synced.");
  return after;
}

/** The clinic-log sentence for a name or logo copied from Clerk, or null when neither changed. */
function clerkSyncWords(before: { name: string; logoUrl: string | null }, values: Prisma.ClinicUncheckedUpdateInput): string | null {
  const parts: string[] = [];
  if (typeof values.name === "string") parts.push(changeWords("name", quoted(before.name), quoted(values.name)) ?? "");
  if (typeof values.logoUrl === "string") parts.push(before.logoUrl ? "a new logo replaced the old one" : "a logo was set");
  const said = parts.filter(Boolean);
  return said.length ? `Changed in Clerk: ${said.join("; ")}.` : null;
}

/** What /admin/billing shows a clinic about its own plan. */
export type ClinicPlan = {
  categories: Category[];
  surgeonSeats: number;
  managedByPulse: boolean;
  /** What kind of practice the clinic said it is. A hospital is always priced by agreement. */
  practiceType: PracticeType;
};

/**
 * One clinic's plan as Pulse staff set it: the categories, the surgeon
 * seats, and whether Pulse manages the plan (invoiced by agreement, no
 * self-serve billing). Read by /admin/billing, which is the only clinic-side
 * page that shows plan information. Null for an unknown id. Nothing internal
 * (notes, status reasons, the pricing pin) is in here.
 */
export async function getClinicPlan(clinicId: string): Promise<ClinicPlan | null> {
  return prisma.clinic.findUnique({
    where: { id: clinicId },
    select: { categories: true, surgeonSeats: true, managedByPulse: true, practiceType: true },
  });
}

/**
 * Link one clinic to one Clerk organization by setting its clerkOrgId, and
 * log it under the name given. Used by the db:link-clinic script for a
 * clinic that was created before its organization existed (the test clinic
 * was); clinics that sign themselves up are linked by upsertClinicForClerkOrg
 * and never need this.
 *
 * RE-POINTING A CLINIC THAT IS ALREADY LINKED is refused with a
 * ClinicLinkRefusedError unless `relink` is set: it hands the clinic, its
 * plan, its seats and its links to whoever signs in with the other
 * organization, so it is never done by accident. The check is made under
 * the clinic's row lock, with the change and its log entry in the same
 * transaction. Linking it again to the organization it already has changes
 * nothing and logs nothing.
 *
 * Throws if the clinic does not exist, or (Prisma P2002) if that
 * organization is already linked to a different clinic (clerkOrgId is
 * unique).
 */
export async function linkClinicToClerkOrg(clinicId: string, clerkOrgId: string, changedBy: string, options: { relink?: boolean } = {}) {
  return changeClinicWithLog(
    clinicId,
    async (before) => {
      if (before.clerkOrgId && before.clerkOrgId !== clerkOrgId && !options.relink) {
        throw new ClinicLinkRefusedError(
          `This clinic is already linked to ${before.clerkOrgId}. Linking it to ${clerkOrgId} would hand the clinic to whoever signs in with that organization. Nothing was changed. To do it on purpose, add --relink.`,
        );
      }
      return { clerkOrgId };
    },
    (before) =>
      before.clerkOrgId === clerkOrgId ? null : `Clerk organization ${before.clerkOrgId ? "changed" : "linked"}: ${clerkOrgId} (was ${before.clerkOrgId ?? "none"}).`,
    changedBy,
  );
}

/**
 * Thrown when db:link-clinic would re-point a clinic that is already linked
 * to another organization without --relink. The message is a plain sentence.
 */
export class ClinicLinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClinicLinkRefusedError";
  }
}

// ---------------------------------------------------------------------------
// The Pulse 3D master dashboard (app/pulse). Staff only: every caller has
// already passed requirePulseStaff() in lib/pulse.ts. These see across all
// clinics, which is exactly what no clinic-side function may do.
// ---------------------------------------------------------------------------

/** Everything /pulse shows about one clinic. */
const PULSE_CLINIC_FIELDS = {
  ...CLINIC_FIELDS,
  createdAt: true,
  managedByPulse: true,
  statusReason: true,
  statusChangedBy: true,
  statusChangedAt: true,
  staffAccess: true,
  viewDaysOverride: true,
  categories: true,
  surgeonSeats: true,
} as const;

/** How far back "links in the last 30 days" looks. */
const RECENT_DAYS = 30;

/** One row of the clinics table on /pulse. */
export type PulseClinicRow = {
  id: string;
  name: string;
  clerkOrgId: string | null;
  status: ClinicStatus;
  managedByPulse: boolean;
  categories: Category[];
  surgeonSeats: number;
  /** False when the clinic has no account owner on record: made before owners existed, or its owner left. Pulse staff set one on the clinic's page. */
  hasOwner: boolean;
  /** Seats taken: held by people plus held by open invitations. From our own tables. */
  seatsInUse: number;
  createdAt: Date;
  /** Share links made in the last 30 days. */
  recentLinks: number;
  /** When the newest share link was made, or null if the clinic has never made one. */
  lastLinkAt: Date | null;
};

/** How many clinics one page of the clinics table holds. */
export const PULSE_CLINICS_PAGE_SIZE = 50;

/** One page of the clinics table, and where it sits in the whole list. */
export type PulseClinicPage = {
  rows: PulseClinicRow[];
  /** How many clinics match the search in all, on every page together. */
  total: number;
  /** The page these rows are. The page asked for, pulled back to the last page when it was past the end. */
  page: number;
};

/**
 * One page of the clinics table on /pulse, with each clinic's link activity.
 * Sorted by last activity: the clinic that most recently made a link comes
 * first, clinics that never made one last, newest of those first.
 *
 * Optionally narrowed by a name search (any part of the name, any case) and
 * by one status.
 *
 * Never the whole table. The search, the sort and the cut into pages all
 * happen in the database, in three small steps:
 *   1. count the clinics that match;
 *   2. ask for the ids of one page of them, in order. Prisma's query builder
 *      cannot sort clinics by "their newest link", so this one is written as
 *      SQL (the values are bound as parameters, never pasted into the text);
 *   3. read those clinics, at most PULSE_CLINICS_PAGE_SIZE of them, with
 *      their counts.
 * Nothing here asks Clerk anything: the seats come from our own tables.
 */
export async function listClinicsForPulse(filter: { query?: string; status?: ClinicStatus; page?: number } = {}): Promise<PulseClinicPage> {
  const since = new Date(Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000);
  const query = filter.query?.trim();
  // The name search as a LIKE pattern, or null for no search. The three
  // characters LIKE treats specially (\ % _) are escaped, so a search for
  // "50%" finds exactly that and not everything.
  const namePattern = query ? `%${query.replace(/[\\%_]/g, "\\$&")}%` : null;
  const status = filter.status ?? null;

  // Which clinics match. Written once and used by both the count and the page of ids, so the two cannot disagree.
  const matching = Prisma.sql`
    FROM "Clinic" c
    WHERE (${namePattern}::text IS NULL OR c."name" ILIKE ${namePattern})
      AND (${status}::text IS NULL OR c."status"::text = ${status})`;

  const counted = await prisma.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS "total" ${matching}`;
  const total = counted[0]?.total ?? 0;
  const page = clampPage(filter.page ?? 1, total, PULSE_CLINICS_PAGE_SIZE);

  const ordered = await prisma.$queryRaw<{ id: string }[]>`
    SELECT c."id"
    ${matching}
    ORDER BY (SELECT MAX(s."createdAt") FROM "Share" s WHERE s."clinicId" = c."id") DESC NULLS LAST, c."createdAt" DESC, c."id" DESC
    LIMIT ${PULSE_CLINICS_PAGE_SIZE} OFFSET ${(page - 1) * PULSE_CLINICS_PAGE_SIZE}`;
  const ids = ordered.map((row) => row.id);

  const clinics = await prisma.clinic.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      name: true,
      clerkOrgId: true,
      status: true,
      managedByPulse: true,
      categories: true,
      surgeonSeats: true,
      ownerClerkUserId: true,
      createdAt: true,
      _count: { select: { shares: { where: { createdAt: { gte: since } } }, seatAllocations: true, seatInvitations: true } },
      shares: { select: { createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });

  // The database returns them in no particular order; put them back in the order of the ids.
  const byId = new Map(clinics.map((clinic) => [clinic.id, clinic]));
  const rows: PulseClinicRow[] = [];
  for (const id of ids) {
    const clinic = byId.get(id);
    // A clinic deleted between the two reads is simply not on the page.
    if (!clinic) continue;
    rows.push({
      id: clinic.id,
      name: clinic.name,
      clerkOrgId: clinic.clerkOrgId,
      status: clinic.status,
      managedByPulse: clinic.managedByPulse,
      categories: clinic.categories,
      surgeonSeats: clinic.surgeonSeats,
      hasOwner: clinic.ownerClerkUserId !== null,
      seatsInUse: clinic._count.seatAllocations + clinic._count.seatInvitations,
      createdAt: clinic.createdAt,
      recentLinks: clinic._count.shares,
      lastLinkAt: clinic.shares[0]?.createdAt ?? null,
    });
  }

  return { rows, total, page };
}

/** One clinic with every field /pulse shows, or null if the id is unknown. */
export async function getClinicForPulse(clinicId: string) {
  return prisma.clinic.findUnique({
    where: { id: clinicId },
    select: PULSE_CLINIC_FIELDS,
  });
}

/** One clinic as /pulse sees it. */
type PulseClinic = NonNullable<Awaited<ReturnType<typeof getClinicForPulse>>>;

// ---------------------------------------------------------------------------
// Changes to a clinic, by Pulse staff on /pulse or by the clinic's own admin
// on /admin/branding. Every one of them is written together with an entry
// in the clinic's log (a ClinicNote of kind STATUS, the kind for entries the
// app writes itself), in one transaction, so the change and its history
// cannot disagree. A save that changes nothing writes nothing.
// ---------------------------------------------------------------------------

/**
 * Change one clinic and log it, together.
 *
 * `describe` is given the clinic as it is now and returns the sentence for
 * the log, or null when the new values are the same as the old ones, in
 * which case nothing at all is written. Throws if the clinic does not exist.
 *
 * The read, the decision and the two writes are one transaction, and the
 * read takes a lock on the clinic's row first (readClinicLocked). So when two
 * people save at the same moment, the second one waits for the first, then
 * reads what the first one wrote: its log entry says "changed from" the
 * value that was really there, never a value that had already been
 * replaced.
 *
 * Returns the clinic as it now is, and the sentence that went in the log
 * (null when nothing changed) so the caller can tell the person who saved.
 */
async function changeClinicWithLog(
  clinicId: string,
  data: Prisma.ClinicUncheckedUpdateInput | ((before: PulseClinic, tx: Prisma.TransactionClient) => Promise<Prisma.ClinicUncheckedUpdateInput>),
  describe: (before: PulseClinic, data: Prisma.ClinicUncheckedUpdateInput) => string | null,
  changedBy: string,
) {
  return prisma.$transaction(async (tx) => {
    const before = await readClinicLocked(tx, clinicId, PULSE_CLINIC_FIELDS);
    if (!before) throw new Error(`No clinic has the id "${clinicId}".`);

    // Most changes know their new values up front. A change to access has to
    // work them out from what is there now (the clinic and its billing
    // record), so it gives a function instead, run here, under the lock.
    const values = typeof data === "function" ? await data(before, tx) : data;

    const body = describe(before, values);
    if (body === null) return { clinic: before, logged: null, noteId: null };

    const clinic = await tx.clinic.update({ where: { id: clinicId }, data: values, select: PULSE_CLINIC_FIELDS });
    // The entry's id names this one change: the owner email (lib/owner-email.ts) builds its idempotency key from it.
    const note = await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body, authorName: changedBy }, select: { id: true } });
    // A clinic Pulse staff have just opened, or given its first seats, seats
    // its owner when nobody else holds or is invited to a seat (the rule is
    // ownerAutoSeatDue() in lib/seats.ts). Under the same lock, in the same
    // transaction; most changes are not an opening and it does nothing.
    await seatOwnerIfDue(tx, clinicId, before);
    return { clinic, logged: body, noteId: note.id as string | null };
  });
}

/** How each status reads in a log entry. */
const STATUS_WORDS: Record<ClinicStatus, string> = {
  PENDING: "Pending",
  ACTIVE: "Active",
  PAUSED: "Paused",
  PAST_DUE: "Past due",
  CANCELED: "Canceled",
};

// ---------------------------------------------------------------------------
// Access set by hand. Clinic.status is never written on its own: it is
// worked out by effectiveAccess() (lib/billing-state.ts) from what staff set
// by hand, whether Pulse manages the clinic, and the billing record, and
// written together with whichever of those changed, under the clinic's lock.
// ---------------------------------------------------------------------------

/** What a hand change to access came to, for the screen to say. */
export type AccessChange = {
  clinic: PulseClinic;
  /** The sentence that went in the log, or null when nothing changed. */
  logged: string | null;
  /**
   * True when the clinic is now closed (or managed) by hand while Stripe may
   * still be charging its card. Nothing here cancels a subscription; the
   * screen must say so.
   */
  stillCharging: boolean;
};

/** Work the clinic's status out again from a new hand setting and managed flag, plus its billing record. */
async function accessData(tx: Prisma.TransactionClient, clinicId: string, staffAccess: StaffAccess | null, managedByPulse: boolean) {
  const billing = await readBillingFacts(tx, clinicId);
  const access = effectiveAccess({ staffAccess, managedByPulse, billingStatus: billing.status, billingGraceEndsAt: billing.graceEndsAt });
  return { access, billing };
}

/**
 * A staff member sets a clinic's access by hand, with the reason why and who
 * did it: OPEN, PAUSED or CANCELED, or null to remove the hand setting so
 * the clinic follows its billing again. What is set by hand always wins
 * over billing (the state table in lib/billing-state.ts), so a payment
 * arriving later never reopens a clinic paused here.
 *
 * The hand setting, the status it works out to, who, why and when, and the
 * log entry are written together. Setting the same thing again with a new
 * reason still counts as a change, since the reason is new. Throws if the
 * clinic does not exist.
 *
 * Pausing or cancelling here does NOT cancel a card subscription in Stripe.
 */
export async function setClinicStatusByStaff(clinicId: string, staffAccess: StaffAccess | null, reason: string, changedBy: string): Promise<AccessChange> {
  let stillCharging = false;
  const { clinic, logged } = await changeClinicWithLog(
    clinicId,
    async (before, tx) => {
      const { access, billing } = await accessData(tx, clinicId, staffAccess, before.managedByPulse);
      stillCharging = (staffAccess === "PAUSED" || staffAccess === "CANCELED") && hasLiveSubscription(billing.status);
      return {
        staffAccess,
        status: access.status,
        graceEndsAt: access.graceEndsAt,
        statusReason: reason,
        statusChangedBy: changedBy,
        statusChangedAt: new Date(),
      };
    },
    (_before, data) => {
      const status = STATUS_WORDS[data.status as ClinicStatus];
      return staffAccess
        ? `Access set by hand to ${STAFF_ACCESS_WORDS[staffAccess]}: ${reason} Status is now ${status}.`
        : `Hand setting removed, so access follows billing: ${reason} Status is now ${status}.`;
    },
    changedBy,
  );
  return { clinic, logged, stillCharging };
}

/** An opening from the guided set-up refused because a step is still missing. The message says which. */
export class SetupIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupIncompleteError";
  }
}

/**
 * The last step of the guided set-up on /pulse (/pulse/clinics/<id>/setup):
 * open a clinic Pulse staff set up by hand, by setting its access to Open by
 * hand, with the set-up's own reason, logged under the staff member's name.
 *
 * The three steps that must come first (lib/clinic-setup.ts: the plan, managed
 * by Pulse, an account owner) are checked again here, under the clinic's row
 * lock, from the row as it is now, so a plan or "managed" changed by another
 * staff member a moment ago is seen. `ownerInvited` is Clerk's answer, asked
 * by the caller just before (Clerk cannot be asked inside a transaction); it
 * only matters when there is no owner on record.
 *
 * Throws SetupIncompleteError, with nothing written, when a step is missing.
 * Pressed twice, or by two staff at once, the second finds the clinic already
 * open by hand and writes nothing (logged: null).
 */
export async function openClinicAfterSetup(clinicId: string, ownerInvited: boolean | null, changedBy: string): Promise<AccessChange> {
  const { clinic, logged } = await changeClinicWithLog(
    clinicId,
    async (before, tx) => {
      if (before.staffAccess === "OPEN") return {};
      const gaps = setupGaps({
        categories: before.categories,
        surgeonSeats: before.surgeonSeats,
        managedByPulse: before.managedByPulse,
        hasOwner: before.ownerClerkUserId !== null,
        ownerInvited,
      });
      if (gaps.length > 0) throw new SetupIncompleteError(setupRefusal(gaps));
      const { access } = await accessData(tx, clinicId, "OPEN", before.managedByPulse);
      return {
        staffAccess: "OPEN",
        status: access.status,
        graceEndsAt: access.graceEndsAt,
        statusReason: SETUP_OPEN_REASON,
        statusChangedBy: changedBy,
        statusChangedAt: new Date(),
      };
    },
    (before, data) => {
      if (before.staffAccess === "OPEN") return null;
      return `Opened from the guided set-up: ${SETUP_OPEN_REASON} Access set by hand to Open. Status is now ${STATUS_WORDS[data.status as ClinicStatus]}.`;
    },
    changedBy,
  );
  return { clinic, logged, stillCharging: false };
}

/**
 * Record what kind of practice a clinic is, and log it. Set only by Pulse
 * staff, on the clinic's /pulse page: a clinic is never asked. A hospital
 * is always Enterprise and never offered card checkout; UNKNOWN (where
 * every clinic starts) counts as a clinic.
 */
export async function setClinicPracticeType(clinicId: string, practiceType: PracticeType, changedBy: string) {
  return changeClinicWithLog(
    clinicId,
    { practiceType },
    (before) =>
      before.practiceType === practiceType
        ? null
        : `Practice type changed from "${PRACTICE_TYPE_WORDS[before.practiceType]}" to "${PRACTICE_TYPE_WORDS[practiceType]}".`,
    changedBy,
  );
}

/** "Knee, Hip" as a person reads it, with the names as they are when the entry is written, in the list's order; "none" for an empty plan. */
function categoryWords(list: CategoryDetails[], categories: Category[]) {
  const labels = labelsInOrder(list, categories);
  return labels.length > 0 ? labels.join(", ") : "none";
}

/** True when two lists hold the same categories, in any order. */
function sameCategories(a: Category[], b: Category[]) {
  return a.length === b.length && a.every((category) => b.includes(category));
}

/**
 * Thrown when a plan would be lowered below the seats in use and the
 * staff member did not say, in as many words, that they mean it. The message
 * is a plain sentence, safe to show to Pulse staff.
 */
export class PlanSeatsRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanSeatsRefusedError";
  }
}

/** A plan refused because a category on it no longer exists. A kind of PlanSeatsRefusedError, so every caller already shows its sentence. */
export class PlanCategoriesRefusedError extends PlanSeatsRefusedError {}

/**
 * Set the categories on a clinic's plan and how many seats it pays
 * for, and log what changed under the name given. Used by /pulse and by npm
 * run db:set-plan. Duplicate categories are dropped and the rest kept in
 * the order given. Throws if the clinic does not exist.
 *
 * LOWERING THE SEATS BELOW THE NUMBER IN USE is refused with a
 * PlanSeatsRefusedError unless `allowFewerSeatsThanInUse` is set, which the
 * form only sends when the staff member ticked the box that says so. The
 * count is read here, under the clinic's lock, so a seat being given at the
 * same moment is either counted or has to wait. When it is allowed, nobody
 * is relabelled, no seat is taken away and no charge is changed: the clinic
 * is simply over its plan, the log says by how much, and nobody new can be
 * given a seat until that is settled (lib/seats.ts).
 */
export async function setClinicPlan(
  clinicId: string,
  categories: Category[],
  surgeonSeats: number,
  changedBy: string,
  options: { allowFewerSeatsThanInUse?: boolean } = {},
) {
  const wanted = Array.from(new Set(categories));
  const list = await getCategoryList();
  let over: string | null = null;
  return changeClinicWithLog(
    clinicId,
    async (before, tx) => {
      const inUse = await countSeatsInUseIn(tx, clinicId);
      const lowering = surgeonSeats < before.surgeonSeats;
      if (lowering && !checkSeatReduction(inUse, surgeonSeats).ok && !options.allowFewerSeatsThanInUse) {
        throw new PlanSeatsRefusedError(
          `${inUse} ${inUse === 1 ? "seat is" : "seats are"} taken at this clinic (people and open invitations), so ${surgeonSeats} ${surgeonSeats === 1 ? "seat" : "seats"} would leave it ${inUse - surgeonSeats} over. Nothing was saved. To save it anyway, tick "Allow fewer seats than are in use": nobody is removed and no charge is changed, but nobody new can be given a seat until it is settled.`,
        );
      }
      // Every category on the plan must still exist, and must not be deleted while this plan is written: a
      // share lock on their CategoryConfig rows makes a delete of an unused category (deleteUnusedCategory())
      // wait for this save, then see the category is in use and refuse; or, if the delete came first, this
      // save sees the row gone and refuses.
      if (wanted.length > 0) {
        const rows = await tx.$queryRaw<{ category: string }[]>`SELECT "category" FROM "CategoryConfig" WHERE "category" = ANY(${wanted}::text[]) FOR SHARE`;
        const gone = wanted.filter((category) => !rows.some((row) => row.category === category));
        if (gone.length > 0) throw new PlanCategoriesRefusedError("One of the categories no longer exists. Reload the page and try again. Nothing was saved.");
      }
      over = overAllocatedWords(seatSummary(surgeonSeats, inUse));
      return { categories: wanted, surgeonSeats };
    },
    (before) => {
      const parts: string[] = [];
      if (!sameCategories(before.categories, wanted)) {
        parts.push(`categories set to ${categoryWords(list, wanted)} (was ${categoryWords(list, before.categories)})`);
      }
      if (before.surgeonSeats !== surgeonSeats) {
        parts.push(`seats set to ${surgeonSeats} (was ${before.surgeonSeats})`);
      }
      if (parts.length === 0) return null;
      // Said only when the seats changed: an over-the-plan clinic whose categories are edited does not need telling again.
      const overWords = before.surgeonSeats !== surgeonSeats && over ? ` ${over}` : "";
      return `Plan changed: ${parts.join("; ")}.${overWords}`;
    },
    changedBy,
  );
}

/**
 * Mark a clinic as managed by Pulse (enterprise or comped), or not, and log it.
 *
 * A managed clinic's access is only what staff set by hand; billing never
 * changes it. So that turning this ON does not shut a clinic that is open
 * right now because it pays by card, an open clinic with no hand setting is
 * given OPEN in the same write. Turning it OFF leaves the hand setting as it
 * is; remove it on the Status form to have the clinic follow billing.
 *
 * Turning this on does NOT cancel a card subscription in Stripe.
 */
export async function setClinicManagedByPulse(clinicId: string, managedByPulse: boolean, changedBy: string): Promise<AccessChange> {
  let stillCharging = false;
  let keptOpen = false;
  const { clinic, logged } = await changeClinicWithLog(
    clinicId,
    async (before, tx) => {
      keptOpen = managedByPulse && !before.managedByPulse && before.staffAccess === null && clinicIsOpen(before);
      const staffAccess = keptOpen ? "OPEN" : before.staffAccess;
      const { access, billing } = await accessData(tx, clinicId, staffAccess, managedByPulse);
      stillCharging = managedByPulse && hasLiveSubscription(billing.status);
      return { managedByPulse, staffAccess, status: access.status, graceEndsAt: access.graceEndsAt };
    },
    (before, data) => {
      if (before.managedByPulse === managedByPulse) return null;
      const parts = [`Managed by Pulse turned ${managedByPulse ? "on" : "off"}.`];
      if (keptOpen) parts.push("The clinic was open, so it was set to Open by hand to keep it open.");
      if (data.status !== before.status) parts.push(`Status is now ${STATUS_WORDS[data.status as ClinicStatus]}.`);
      return parts.join(" ");
    },
    changedBy,
  );
  return { clinic, logged, stillCharging };
}

/** A change of account owner that was refused because the owner had already changed. The message is safe to show. */
export class OwnerChangeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerChangeRefusedError";
  }
}

/**
 * Make one person the clinic's account owner, and log it, together.
 *
 * Two callers, both in lib/seat-changes.ts, which have already checked with
 * Clerk that the new owner is in the clinic:
 *
 *   a handoff    the current owner gives it to another admin on
 *                /admin/people. `expectedOwner` is the person handing it
 *                over; if the owner is no longer them when the clinic's row
 *                is locked (two tabs, or Pulse staff changed it a moment
 *                ago), nothing is written and OwnerChangeRefusedError says so.
 *   Pulse staff  the backup on /pulse, for when an owner left without handing
 *                over. `expectedOwner` is undefined: whoever it was, it moves.
 *
 * SEATS ARE NOT TOUCHED (2026-12-02, replacing "the seat moves with it" of
 * 2026-09-25). Everyone needs a seat, the owner included, so being the owner
 * says nothing about seats: each person keeps the seat they hold, or keeps
 * waiting for one, and the count stays exactly what it was.
 *
 * `words` names the people for the log (staff names are fine there; it is
 * never shown to the clinic). Writes nothing when the owner is already that
 * person.
 */
export async function setClinicOwner(
  clinicId: string,
  newOwner: string,
  words: { newOwnerName: string; oldOwnerName: string | null; how: string },
  changedBy: string,
  options: { expectedOwner?: string | null } = {},
) {
  if (!isClerkUserId(newOwner)) throw new OwnerChangeRefusedError("That person is not in the clinic.");
  /** The owner as found under the clinic's row lock, just before the change: who was really replaced. */
  let previousOwner: string | null = null;
  const result = await changeClinicWithLog(
    clinicId,
    async (before) => {
      if (options.expectedOwner !== undefined && before.ownerClerkUserId !== options.expectedOwner) {
        throw new OwnerChangeRefusedError("You are no longer the account owner, so nothing was changed. Reload the page to see who is.");
      }
      previousOwner = before.ownerClerkUserId;
      return { ownerClerkUserId: newOwner };
    },
    (before) => {
      if (before.ownerClerkUserId === newOwner) return null;
      const from = before.ownerClerkUserId === null ? "nobody" : (words.oldOwnerName ?? "someone no longer in the clinic");
      return `Account owner changed from ${from} to ${words.newOwnerName} (${words.how}). Seats were not changed.`;
    },
    changedBy,
  );
  return { ...result, previousOwner: previousOwner as string | null };
}

/**
 * The details a staff member can edit on one clinic. The logo and the phone
 * are not here: they are part of the clinic's branding (see below), so one
 * form, and only one, saves each of them.
 */
export type ClinicDetails = {
  name: string;
  noticeText: string | null;
  showPlaceholders: boolean;
  viewDaysOverride: number | null;
};

/**
 * One part of a "Details changed" entry: how a value went from one thing to
 * another, or null when it did not change. A null value is "not set".
 */
function changeWords(label: string, before: string | null, after: string | null): string | null {
  if (before === after) return null;
  if (before === null) return `${label} set to ${after}`;
  if (after === null) return `${label} removed (was ${before})`;
  return `${label} changed from ${before} to ${after}`;
}

/** Quoted for the log, so a notice or a name with a comma in it still reads as one thing. */
function quoted(text: string | null) {
  return text === null ? null : `"${text}"`;
}

/**
 * Save the editable details of one clinic and log every field that changed,
 * under the name given. Callers check the values first.
 */
export async function updateClinicDetails(clinicId: string, details: ClinicDetails, changedBy: string) {
  return changeClinicWithLog(
    clinicId,
    details,
    (before) => {
      const platform = "the platform setting";
      const parts = [
        changeWords("name", quoted(before.name), quoted(details.name)),
        changeWords("notice", quoted(before.noticeText), quoted(details.noticeText)),
        before.showPlaceholders === details.showPlaceholders
          ? null
          : `placeholder videos ${details.showPlaceholders ? "shown" : "hidden"}`,
        changeWords(
          "days a link works after the first play",
          before.viewDaysOverride === null ? platform : String(before.viewDaysOverride),
          details.viewDaysOverride === null ? platform : String(details.viewDaysOverride),
        ),
      ].filter((part): part is string => part !== null);
      return parts.length > 0 ? `Details changed: ${parts.join("; ")}.` : null;
    },
    changedBy,
  );
}

// ---------------------------------------------------------------------------
// Branding: the clinic's logo, phone, brand colour, font and mode. Edited by the
// clinic's own admin on /admin/branding and by Pulse staff on the Branding
// tab of /pulse. Both go through the one function below, so both are logged
// the same way and the last save wins.
// ---------------------------------------------------------------------------

/**
 * What a branding save carries. Callers check every value first (the
 * actions use lib/branding.ts and lib/phone.ts).
 *
 * `logoUrl` is optional on purpose. Pulse staff can set a logo address;
 * the clinic's own admin cannot (their logo is the one they upload to
 * their Clerk organization from /admin/branding, recorded with
 * recordUploadedLogo below), so the admin's save leaves it out and the
 * stored logo is not touched. There is one logo column and no second store:
 * a logo uploaded in Clerk is copied over it on the clinic's next sign-in
 * (upsertClinicForClerkOrg above), and a Pulse-set one stays only while the
 * organization has none of its own.
 */
export type ClinicBrandingInput = {
  /** Ten digits, or null for no phone. */
  phone: string | null;
  /** "#rrggbb", or null for the Pulse colour. */
  brandColor: string | null;
  /** A font key from lib/branding.ts, or null for the default. */
  brandFont: string | null;
  /** "dark", or null for the default (light staff screens, since 2026-11-18). */
  brandTheme: string | null;
  /** A full https address, null to remove it, or left out to leave the logo alone. */
  logoUrl?: string | null;
};

/** "Inter" for nothing stored, otherwise the font's name as the forms show it. */
function fontWords(key: string | null) {
  return brandFontLabel(parseBrandFont(key) ?? DEFAULT_BRAND_FONT);
}

/** "Light" for nothing stored, otherwise "Dark" or "Light" as the forms show it. */
function themeWords(key: string | null) {
  return brandThemeLabel(parseBrandTheme(key) ?? DEFAULT_BRAND_THEME);
}

/**
 * Save one clinic's branding and log every part that changed, under the
 * name given (a Pulse staff member, or "<name> (clinic admin)"). A save
 * that changes nothing writes nothing. Throws if the clinic does not exist.
 */
export async function updateClinicBranding(clinicId: string, branding: ClinicBrandingInput, changedBy: string) {
  const data: Prisma.ClinicUncheckedUpdateInput = {
    phone: branding.phone,
    brandColor: branding.brandColor,
    brandFont: branding.brandFont,
    brandTheme: branding.brandTheme,
    ...(branding.logoUrl !== undefined ? { logoUrl: branding.logoUrl } : {}),
  };

  return changeClinicWithLog(
    clinicId,
    data,
    (before) => {
      const parts = [
        branding.logoUrl !== undefined ? changeWords("logo", before.logoUrl, branding.logoUrl) : null,
        changeWords("colour", before.brandColor, branding.brandColor),
        fontWords(before.brandFont) === fontWords(branding.brandFont)
          ? null
          : `font changed from ${fontWords(before.brandFont)} to ${fontWords(branding.brandFont)}`,
        themeWords(before.brandTheme) === themeWords(branding.brandTheme)
          ? null
          : `mode changed from ${themeWords(before.brandTheme)} to ${themeWords(branding.brandTheme)}`,
        changeWords("phone", formatUsPhone(before.phone) || null, formatUsPhone(branding.phone) || null),
      ].filter((part): part is string => part !== null);
      return parts.length > 0 ? `Branding changed: ${parts.join("; ")}.` : null;
    },
    changedBy,
  );
}

/**
 * Save ONE part of the branding (the phone, or the colour) and leave the
 * rest exactly as it is. For the setup steps, where step 1 asks only for the
 * phone and step 2 only for the colour: saving the whole look from there
 * would write back font and mode values read earlier, over a change another
 * admin made in between. Logged with the same words as a full save, in the
 * same transaction, under the clinic's row lock (changeClinicWithLog).
 * Saving the value it already has writes and logs nothing.
 */
export async function updateClinicBrandingPart(clinicId: string, part: { phone: string | null } | { brandColor: string | null }, changedBy: string) {
  return changeClinicWithLog(
    clinicId,
    part,
    (before) => {
      const words =
        "phone" in part
          ? changeWords("phone", formatUsPhone(before.phone) || null, formatUsPhone(part.phone) || null)
          : changeWords("colour", before.brandColor, part.brandColor);
      return words ? `Branding changed: ${words}.` : null;
    },
    changedBy,
  );
}

// ---------------------------------------------------------------------------
// The clinic's name and logo, changed by its own office admin on
// /admin/branding. Both live on the clinic's Clerk organization, and the
// action changes Clerk first; these then copy the new value onto our row and
// log it in the same transaction, so the log says who did it. (Without them
// the next signed-in request would copy the change over anyway, through
// upsertClinicForClerkOrg above, but with no log entry.)
// ---------------------------------------------------------------------------

/**
 * The Clerk organization this clinic signs in with, read from its own row,
 * or null if it has none (a clinic made by hand before its organization).
 */
export async function getClerkOrgIdForClinic(clinicId: string): Promise<string | null> {
  const clinic = await prisma.clinic.findUnique({ where: { id: clinicId }, select: { clerkOrgId: true } });
  return clinic?.clerkOrgId ?? null;
}

/**
 * Copy a new clinic name onto the row and log it, as "Details changed: name
 * changed from ... to ...", the same words a rename on /pulse writes. A name
 * that is already the stored one writes nothing.
 */
export async function recordClinicName(clinicId: string, name: string, changedBy: string) {
  return changeClinicWithLog(
    clinicId,
    { name },
    (before) => {
      const part = changeWords("name", quoted(before.name), quoted(name));
      return part ? `Details changed: ${part}.` : null;
    },
    changedBy,
  );
}

/**
 * Copy the address of a logo just uploaded to Clerk onto the row and log
 * it. The address itself is long and says nothing to a reader, so the entry
 * says only that a new logo was uploaded (and that it replaced one, or the
 * one Pulse 3D had set). An address that is already the stored one writes
 * nothing.
 */
export async function recordUploadedLogo(clinicId: string, logoUrl: string, changedBy: string) {
  return changeClinicWithLog(
    clinicId,
    { logoUrl },
    (before) => {
      if (before.logoUrl === logoUrl) return null;
      return before.logoUrl ? "Branding changed: a new logo was uploaded, replacing the old one." : "Branding changed: a logo was uploaded.";
    },
    changedBy,
  );
}

/**
 * A category was just added on /pulse/videos: give it to every clinic whose
 * paid plan is the full library (Option A, decided by Evan on 2026-10-26),
 * each with an entry in its clinic log under "billing". Not to a clinic Pulse
 * manages: it keeps the plan staff gave it. Nothing is charged: the full
 * library's price does not depend on how many categories there are.
 *
 * Safe to run again (a clinic that has the category already is skipped, under
 * its row lock), and also kept true by billing itself: every look at Stripe
 * gives a full-library clinic every category there is (reconcileSubscription()
 * in lib/db/billing.ts), so a clinic this misses, say because the server
 * stopped halfway, is put right at its next notification or "Check with
 * Stripe". Read a hundred clinics at a time. Returns how many were given it.
 */
export async function includeInFullLibraries(category: Category, label: string): Promise<number> {
  let given = 0;
  let after: string | undefined;
  for (;;) {
    const page = await prisma.clinic.findMany({
      where: { managedByPulse: false, billing: { currentPlan: { fullLibrary: true } }, NOT: { categories: { has: category } }, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 100,
    });
    for (const { id } of page) {
      const { logged } = await changeClinicWithLog(
        id,
        async (before, tx) => {
          // Checked again under the clinic's lock: still on a full-library plan, still not managed, not given it already.
          const plan = await tx.clinicBilling.findUnique({ where: { clinicId: id }, select: { currentPlan: { select: { fullLibrary: true } } } });
          if (!plan?.currentPlan?.fullLibrary || before.managedByPulse || before.categories.includes(category)) return {};
          return { categories: [...before.categories, category] };
        },
        (_before, values) => (values.categories ? `${label} was added to the library, and is included in this clinic's full library.` : null),
        "billing",
      );
      if (logged) given++;
    }
    if (page.length < 100) return given;
    after = page[page.length - 1]?.id;
  }
}

/** How every clinic-log entry for a clinic made from /pulse's "New clinic" begins. */
export const CREATED_ON_PULSE = "Clinic created on /pulse";

/** What the "New clinic" lock is for. Different from every other lock's first number. */
const NEW_CLINIC_LOCK = 20261203;

/**
 * Run `work` while holding a named Postgres lock (an "advisory lock") for one staff member and one clinic name, so
 * two presses of "New clinic" at the same moment (a double press, two tabs) take turns: the second one waits, then
 * finds the organization the first one made instead of making another (lib/new-clinic.ts). Generous, because up to
 * three Clerk calls of five seconds each happen under it.
 */
export async function withNewClinicLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${NEW_CLINIC_LOCK}::int, hashtext(${key}))`;
      return work();
    },
    { maxWait: 20_000, timeout: 30_000 },
  );
}

/**
 * Write "Clinic created on /pulse by <staff>" in the clinic's log, once. Under the clinic's row lock, so a retry or
 * a second press that reaches here again finds the entry and writes nothing. Returns true when it wrote it.
 */
export async function logClinicCreatedOnce(clinicId: string, staffName: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const already = await tx.clinicNote.findFirst({ where: { clinicId, kind: "STATUS", body: { startsWith: CREATED_ON_PULSE } }, select: { id: true } });
    if (already) return false;
    await tx.clinicNote.create({
      data: { clinicId, kind: "STATUS", body: `${CREATED_ON_PULSE} by ${staffName}, with no account owner yet.`, authorName: staffName },
      select: { id: true },
    });
    return true;
  });
}
