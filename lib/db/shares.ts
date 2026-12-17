import { Prisma } from "@prisma/client";
import type { Category } from "../categories";
import { createHash, randomInt } from "crypto";
import { accessRefusalMessage, decideVideoAccess, planBlockFor, planBlockMessage, type AccessDecision, type AccessReason, type PlanBlock } from "../access";
import {
  addDays,
  canClaimFirstPlay,
  canRequestRenewal,
  expiryAfterFirstPlay,
  expiryAfterRenewal,
  finishedLinkMessage,
  isExpired,
  isValidRenewalCount,
  MAX_LINK_DAYS,
  MIN_LINK_DAYS,
  RENEWAL_EMAILS_PER_DAY,
  RENEWAL_REQUEST_GAP_MS,
  renewalState,
  resolveShareTerms,
  type ShareTerms,
} from "../expiry";
import { effectiveQrDailyCap, qrDailyThreshold, utcDayStart, type QrAlert } from "../qr-code";
import { isClerkUserId } from "../seats";
import { effectiveSenderName } from "../sender-name";
import { isAcceptedShareCode, SHARE_CODE_LENGTH } from "../share-link";
import { linkNoteName } from "../renewal-note";
import { SETTINGS_DEFAULTS } from "../settings-defaults";
import { getClinicAccess, lockClinicAccess, lockQrCodeForIssue, lockSenderSeat, lockShareForRenewal, lockVideoFacts } from "./access";
import { prisma } from "./client";
import { lockAndCountRenewalRequests } from "./renewal-lock";
import { getSettings, lockSettings } from "./settings";

/**
 * Queries for the Share table. A share is one link a clinic gives a patient:
 * /watch/<code>, tied to a procedure video, a clinic and the surgeon it is
 * from, never to a patient.
 *
 * Functions used on the clinic side take clinicId as their first argument
 * and filter by it (rule 1 in CLAUDE.md). That is what keeps one clinic from
 * ever seeing another clinic's links. The exceptions, getShareByCode,
 * recordSharePlay, requestShareRenewal and acceptShareDisclaimer (the
 * patient page) and issueShareFromQrCode (a printed QR code's page), are
 * public, where there is no clinic: the code in the address is the key.
 *
 * How long a link works is decided by the rule in lib/expiry.ts. A link made
 * here stops after the platform's unclaimed days if nobody plays it, and the
 * first real play (recordSharePlay) moves its deadline to that moment plus
 * the days copied onto the link when it was made. When those days run out
 * the link pauses, the patient can ask the clinic to turn it back on
 * (requestShareRenewal), and an office admin can (renewShareForClinic), a
 * limited number of times. Links made before the first-play rule keep the
 * fixed date they were issued with and are never paused.
 */

/**
 * createShare() said no. The message is the plain sentence to show the
 * person who asked (see accessRefusalMessage in lib/access.ts); `reason`
 * says which check failed, for tests and logs.
 */
export class ShareRefusedError extends Error {
  readonly reason: AccessReason;

  constructor(reason: AccessReason) {
    super(accessRefusalMessage(reason));
    this.name = "ShareRefusedError";
    this.reason = reason;
  }
}

/**
 * createShare() was asked to make a link from someone who does not hold a
 * seat at this clinic right now: never seated, seat let go, in another
 * clinic, or not a Clerk user id at all. Nothing was written. The message is
 * the plain sentence to show.
 */
export class SenderRefusedError extends Error {
  constructor() {
    super("That person does not hold a seat in your clinic right now, so links cannot be sent from them. Choose someone who does.");
    this.name = "SenderRefusedError";
  }
}

/**
 * Who a new link is from. `clerkUserId` is the surgeon; `fallbackName` is
 * the name to show when no name has been typed for them on /admin/people
 * ("First Last" from Clerk, or null). Worked out on the server
 * (lib/senders.ts), never taken from the browser as it stands.
 */
export type ShareSender = { clerkUserId: string; fallbackName: string | null };

/** The characters a share code is made from: lowercase letters and digits. */
const CODE_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
/**
 * Ten characters gives about 3.6 million billion possible codes, so a script
 * trying codes at random practically never lands on a real link, however many
 * internet addresses it uses. Links made before October 2026 had six
 * characters; a code shorter than this is no longer accepted by the patient
 * lookups below (isAcceptedShareCode() in lib/share-link.ts).
 */
const CODE_LENGTH = SHARE_CODE_LENGTH;

/** A random ten-character code such as "k7m2xq4v9p". */
function randomCode() {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)];
  }
  return code;
}

/**
 * The two numbers a link made for this clinic right now would carry: the
 * platform's unclaimed days, and the days after the first play (the
 * clinic's own override when Pulse staff have set one, else the platform's
 * viewDays). The pages that say "works for 7 days after the first play"
 * read this, and createShare() resolves the very same numbers when it
 * writes a link, so the words and the link cannot disagree. Null for an
 * unknown clinic.
 */
export async function getShareTerms(clinicId: string): Promise<ShareTerms | null> {
  const [settings, clinic] = await Promise.all([
    getSettings(),
    prisma.clinic.findUnique({ where: { id: clinicId }, select: { viewDaysOverride: true } }),
  ]);
  return clinic ? resolveShareTerms(settings, clinic) : null;
}

/**
 * Create a share link for one video. Returns the new Share row, including
 * its code.
 *
 * The link is made under the first-play rule (lib/expiry.ts): it stops
 * after the platform's unclaimed days if nobody plays it, and the days it
 * gets after its first play are copied onto it here, from the settings as
 * they are at this moment. The settings are read inside the transaction
 * with the settings lock held (lockSettings in lib/db/settings.ts), so a
 * save that lands at the same moment either came first and is what the
 * link gets, or waits until the link is written: a link never carries
 * numbers that were already out of date when it was made. A settings edit
 * later changes links made from then on, never this one. Both numbers are
 * checked before they become dates (resolveShareTerms), and a value outside
 * the limits throws a ShareTermsError with nothing written. `now` is the
 * server's clock unless a test hands in its own.
 *
 * This is the one place a share is written, and it is where access is
 * enforced: the clinic must be open, the video published and in a
 * category on the clinic's plan, and a placeholder video only while the
 * clinic is shown placeholders (the rule is decideVideoAccess in
 * lib/access.ts). Anything else throws a ShareRefusedError carrying a
 * plain message, and nothing is written. The admin form and the library's
 * Send button both land here, so a hidden button or a filtered list is
 * never the only thing standing between a clinic and a link.
 *
 * The check and the write happen inside one transaction, and the clinic
 * and video rows are read with a share lock (lockClinicAccess and
 * lockVideoFacts in lib/db/access.ts), which holds them against change
 * until the transaction ends. So the facts are as they are at that moment,
 * not as they were when the page was drawn, and a change cannot slip in
 * between the check and the write either: a plan removal, a pause, a
 * placeholder-setting change or an unpublish that arrives during this
 * transaction waits for it to finish (the link is issued, and stays
 * usable, as issued links do), or landed first and is seen here (the link
 * is refused). A form rendered while a video was on the plan, and
 * submitted after the plan changed, is refused.
 *
 * WHO IT IS FROM. Both places that make links (the admin's Create link and
 * the library's Send) pass `sender`, the surgeon the link is from. Inside
 * the same transaction their seat at THIS clinic is read with a share lock
 * (lockSenderSeat); no seat, and a SenderRefusedError is thrown with nothing
 * written. The name the patient will see is the one typed for them on
 * /admin/people, else `fallbackName`, and it is copied onto the link with
 * their user id, so a later name change or their leaving never changes a
 * link already sent. Only the tests and the seed scripts make links with no
 * sender; such a link says only which clinic sent it, as every link made
 * before surgeons were recorded does.
 */
export async function createShare(
  clinicId: string,
  videoId: string,
  options: { now?: Date; sender?: ShareSender; makeCode?: () => string; steps?: ShareSteps } = {},
) {
  const now = options.now ?? new Date();
  const sender = options.sender;
  // The code is random unless a test hands in its own maker, to force a clash.
  const makeCode = options.makeCode ?? randomCode;
  // A malformed id could never match a seat; refused here before any lock is taken.
  if (sender && !isClerkUserId(sender.clerkUserId)) throw new SenderRefusedError();

  // THE CODE. The code column is unique, so the database itself refuses a
  // code that is already taken (Prisma reports that as error P2002). There is
  // no "is it free?" look-up first: two links being made at the same moment
  // could both be told "free" and one would still fail. Instead the link is
  // simply written, and if the database refuses the code, the whole attempt
  // is made again with a new one. It is the whole attempt, not just the
  // insert, because Postgres ends a transaction when a statement in it fails:
  // the next attempt opens a new one and makes every check again. With ten
  // random characters a clash practically never happens; this is for the day
  // it does.
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeShare(clinicId, videoId, now, sender, makeCode(), options.steps);
    } catch (error) {
      if (!isCodeClash(error)) throw error;
      if (attempt >= CODE_ATTEMPTS) throw new Error("Could not find an unused share code. Please try again.");
    }
  }
}

/**
 * Extra work done inside the very transaction that writes a link, for a
 * caller whose own record must change together with it. `before` runs
 * first, before any of createShare's locks (it may lock its own row, and
 * throw to stop everything with nothing written); `after` runs once the
 * link is written. Used by lib/db/office-requests.ts, so the office's "Make
 * the link" closes the surgeon's request in the same commit as the link.
 * On a code clash the whole attempt is made again, so both may run twice;
 * only the last attempt's work is ever committed.
 */
export type ShareSteps = {
  before: (tx: Prisma.TransactionClient) => Promise<void>;
  after: (tx: Prisma.TransactionClient) => Promise<void>;
};

/** How many codes createShare() tries before giving up. */
const CODE_ATTEMPTS = 5;

/** True when the database refused an insert because a unique value (here, the share code) is already taken. */
function isCodeClash(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

/** One attempt at createShare(): every check and the insert, in one transaction, with the code it was handed. */
async function writeShare(clinicId: string, videoId: string, now: Date, sender: ShareSender | undefined, code: string, steps?: ShareSteps) {
  return prisma.$transaction(async (tx) => {
    if (steps) await steps.before(tx);
    const access = await lockClinicAccess(tx, clinicId, now);
    // An unknown clinic id has nothing to grant, so it answers as closed.
    const decision: AccessDecision = access
      ? decideVideoAccess(access, await lockVideoFacts(tx, videoId))
      : { allowed: false, reason: "clinic-closed" };
    if (!decision.allowed) throw new ShareRefusedError(decision.reason);

    // The platform's numbers, read here inside the transaction with the
    // settings lock held, and the clinic's own number, whose row is held by
    // the lock above. Both are as they are at this moment, and neither can
    // change until the link is written. What is copied onto the link here
    // is what it carries for good.
    const settings = await lockSettings(tx);
    const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { viewDaysOverride: true } });
    const terms = resolveShareTerms(settings, clinic);

    // The surgeon must hold a seat at this clinic at this moment, and the
    // seat is held against change until the link is written.
    let senderName: string | null = null;
    if (sender) {
      const seat = await lockSenderSeat(tx, clinicId, sender.clerkUserId);
      if (!seat) throw new SenderRefusedError();
      senderName = effectiveSenderName(seat.displayName, sender.fallbackName);
    }

    // No look-up for the code first: the unique column refuses a taken one,
    // and createShare() tries again with another (see "THE CODE" above).
    const share = await tx.share.create({
      data: {
        code,
        clinicId,
        videoId,
        expiryPolicy: "FIRST_PLAY",
        expiresAt: addDays(now, terms.unclaimedDays),
        daysAfterFirstPlay: terms.daysAfterFirstPlay,
        senderUserId: sender?.clerkUserId ?? null,
        senderName,
      },
    });
    if (steps) await steps.after(tx);
    return share;
  });
}

// ---------------------------------------------------------------------------
// Links handed out by a printed QR code (see QrCode in the schema, and the
// top of lib/qr-code.ts). The printed code never runs out; each patient who
// taps Play on its page gets a link of their own, made here, with exactly the
// rules every other link has.
// ---------------------------------------------------------------------------

/**
 * How long a link handed out by a printed code is: 16 characters. Never the
 * 10 (or, for old links, 6) of a link made by hand, so the two kinds can
 * never claim each other's code.
 */
const CHILD_CODE_LENGTH = 16;

/**
 * The code of the link one visit's Play tap gets: worked out from the
 * printed code's row id and the visit's one-time key (isAttemptKey in
 * lib/qr-code.ts), through SHA-256. The same visit asking twice (a dropped
 * connection, a tap that was sent again) always works out the same code, so
 * the second ask finds the link the first one made instead of making
 * another. A different visit has a different key, so it gets a different
 * link. Nothing is stored to make this work: not the key, and nothing about
 * the phone or the person.
 *
 * Each character comes from one byte of the hash, taken modulo 36. That
 * leans very slightly towards the first few characters; it does not matter,
 * because the link cannot be guessed without the visit's key, which is
 * random and never leaves that page.
 */
export function childShareCode(qrCodeId: string, attemptKey: string): string {
  const digest = createHash("sha256").update(`${qrCodeId}:${attemptKey}`).digest();
  let code = "";
  for (let i = 0; i < CHILD_CODE_LENGTH; i++) {
    code += CODE_CHARACTERS[digest[i] % CODE_CHARACTERS.length];
  }
  return code;
}

/**
 * Why a printed code handed out nothing: no code has that value, it was
 * retired, it has handed out its daily limit already (qrDailyCap, until
 * midnight UTC), or the clinic may not use the video right now (the access
 * rule's reason).
 */
export type QrIssueRefusal = "no-such-code" | "retired" | "daily-cap" | AccessReason;

/** What issueShareFromQrCode() did: the patient's link, or why there is none. */
export type QrIssueOutcome = { ok: true; code: string; alert?: QrAlert } | { ok: false; reason: QrIssueRefusal };

/**
 * A patient tapped Play on a printed code's page (/q/<code>): make the link
 * for this visit, or find the one this visit already made. Returns the link's
 * code, or why there is none.
 *
 * Public on purpose, like getShareByCode: the patient is not signed in and
 * belongs to no clinic. The printed code in the address is the key, and the
 * clinic, the video and the surgeon all come from its row, never from the
 * request. The visit's one-time key decides only which link this is (see
 * childShareCode), never what it grants.
 *
 * THE CHECKS, in one transaction, in the order every other path locks:
 * the clinic's row (lockClinicAccess, FOR SHARE), then the printed code's row
 * (lockQrCodeForIssue, FOR NO KEY UPDATE, so taps on one code take turns), then the video's (lockVideoFacts). So:
 *
 *   - a code retired or replaced a moment ago hands out nothing, and one
 *     being retired right now waits for this link to be written first (the
 *     link, like every issued link, then keeps working by its own rules);
 *   - the clinic must be able to use the video at this moment, by the same
 *     rule as createShare (decideVideoAccess): open, on its plan, published,
 *     a placeholder only while the clinic is shown them. A plan change, a
 *     pause or an unpublish either waits or is seen;
 *   - the link carries the days in the settings at this moment (the
 *     settings lock), exactly as a link made by hand does;
 *   - the code has handed out fewer than the daily limit (qrDailyCap, 200 by
 *     default) since midnight UTC. Counted while this transaction holds the
 *     code's row (FOR NO KEY UPDATE), so a second tap on the same code waits
 *     for this one and then counts it: two taps at once can never both slip
 *     past the limit. Past it, nothing is written and the page says only
 *     "not available right now" (decided by Evan on 2026-10-08, replacing
 *     "a flag only, never a stop").
 *   - the link that makes the day's count exactly the flag (qrDailyFlag) or
 *     exactly the limit comes back with an `alert` (ids and numbers only),
 *     and the route emails Pulse staff about it after this commits
 *     (lib/qr-alert.ts). One tap per code per day sees each number, because
 *     the count is taken under the code's row lock. A retry of that visit
 *     finds its link and carries no second alert.
 *
 * WHO IT IS FROM. The surgeon on the printed code, while they hold a seat at
 * this clinic (read with a share lock, lockSenderSeat), with the name chosen
 * for them on /admin/people or, if none, the "First Last" from Clerk recorded when
 * the code was made. When they hold no seat here any more (let go, or left),
 * the link is from the clinic only: no surgeon's id, no name (decided by Evan
 * on 2026-10-08: the printed code keeps working, and /admin/links flags it).
 *
 * A RETRY of the same visit (the same key) finds its link before anything is
 * checked, so a dropped connection never costs the patient a second link,
 * and a retry after the code was retired still gets the link it was given.
 * Two tries of the same visit at the same instant: one insert wins, the
 * other is refused by the unique code (P2002) and finds the winner's link.
 *
 * THE "FOR EDUCATION ONLY" BOX. The patient ticked it on the printed code's
 * page before Play (POST /q/<code>/accept), when there was no link yet to
 * write it on. So the Play tap brings the wording's version here
 * (`disclaimerVersion`, checked by the route), and the new link is written
 * with its record already in it: first accepted now, one acceptance, that
 * version. The time is this moment on the server's clock, the Play tap, a
 * few seconds after the tick itself. A retry of the same visit finds its link
 * and writes nothing, so a dropped connection never counts the tick twice.
 *
 * A link setting outside its limits throws a ShareTermsError, as it does for
 * createShare, and nothing is written. `now` is the server's clock unless a
 * test hands in its own.
 */
export async function issueShareFromQrCode(
  qrCode: string,
  attemptKey: string,
  options: { disclaimerVersion?: string | null; now?: Date } = {},
): Promise<QrIssueOutcome> {
  const now = options.now ?? new Date();
  const accepted = options.disclaimerVersion
    ? { disclaimerFirstAcceptedAt: now, disclaimerAcceptances: 1, disclaimerVersion: options.disclaimerVersion }
    : {};
  const qr = await prisma.qrCode.findUnique({
    where: { code: qrCode },
    select: { id: true, clinicId: true, videoId: true, senderUserId: true, senderFallbackName: true, retiredAt: true },
  });
  if (!qr) return { ok: false, reason: "no-such-code" };
  const code = childShareCode(qr.id, attemptKey);

  // This visit asked before, and its link was made: hand it back.
  const made = await findVisitLink(code, qr.id);
  if (made) return made;
  if (qr.retiredAt) return { ok: false, reason: "retired" };

  try {
    return await prisma.$transaction(async (tx): Promise<QrIssueOutcome> => {
      const access = await lockClinicAccess(tx, qr.clinicId, now);
      const live = await lockQrCodeForIssue(tx, qr.id, utcDayStart(now));
      if (!live || live.retiredAt) return { ok: false, reason: "retired" };

      const decision: AccessDecision = access
        ? decideVideoAccess(access, await lockVideoFacts(tx, qr.videoId))
        : { allowed: false, reason: "clinic-closed" };
      if (!decision.allowed) return { ok: false, reason: decision.reason };

      // The same numbers createShare copies onto a link, read the same way.
      const settings = await lockSettings(tx);

      // The daily limit: the links counted since midnight UTC while the code's row lock was taken above.
      const cap = effectiveQrDailyCap(settings.qrDailyCap, SETTINGS_DEFAULTS.qrDailyCap);
      if (live.issuedSince >= cap) return { ok: false, reason: "daily-cap" };

      const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: qr.clinicId }, select: { viewDaysOverride: true } });
      const terms = resolveShareTerms(settings, clinic);

      const seat = await lockSenderSeat(tx, qr.clinicId, qr.senderUserId);
      await tx.share.create({
        data: {
          code,
          clinicId: qr.clinicId,
          videoId: qr.videoId,
          expiryPolicy: "FIRST_PLAY",
          // The box was ticked before Play, and a tick starts the link's days (audit item 3): so the clock starts now.
          ...(options.disclaimerVersion
            ? { firstPlayedAt: now, expiresAt: addDays(now, terms.daysAfterFirstPlay) }
            : { expiresAt: addDays(now, terms.unclaimedDays) }),
          daysAfterFirstPlay: terms.daysAfterFirstPlay,
          senderUserId: seat ? qr.senderUserId : null,
          senderName: seat ? effectiveSenderName(seat.displayName, qr.senderFallbackName) : null,
          qrCodeId: qr.id,
          ...accepted,
        },
        select: { id: true },
      });

      // Telling Pulse (lib/qr-alert.ts): did THIS link bring the code's count for
      // the UTC day to exactly the flag or exactly the limit? Decided here,
      // because the count was taken under the code's row lock, so one tap and
      // only one sees each number. The email itself is sent by the route after
      // this commits, and never makes the patient wait.
      const issuedToday = live.issuedSince + 1;
      const threshold = qrDailyThreshold(issuedToday, settings.qrDailyFlag, cap);
      if (!threshold) return { ok: true, code };
      const day = utcDayStart(now).toISOString().slice(0, 10);
      return { ok: true, code, alert: { qrCodeId: qr.id, clinicId: qr.clinicId, threshold, issuedToday, cap, day } };
    });
  } catch (error) {
    if (!isCodeClash(error)) throw error;
    // Another try of this same visit wrote the link a moment ago.
    const again = await findVisitLink(code, qr.id);
    if (again) return again;
    throw error;
  }
}

/**
 * The link a visit's code already names, if this printed code made it. A
 * link with that code from anywhere else would mean two different visits
 * hashed to the same 16 characters, which in practice never happens; it is
 * refused loudly rather than handed to the wrong person.
 */
async function findVisitLink(code: string, qrCodeId: string): Promise<QrIssueOutcome | null> {
  const share = await prisma.share.findUnique({ where: { code }, select: { qrCodeId: true } });
  if (!share) return null;
  if (share.qrCodeId !== qrCodeId) throw new Error("A printed code's link clashed with another link's code.");
  return { ok: true, code };
}

/**
 * Every share link this clinic has created, newest first, with the title and
 * category of the video each one points at, whether that video is a
 * placeholder, and whether it is published (a link to an unpublished video
 * does not work). The category is what lets the admin page filter links
 * with the same pills it uses for procedures. The expiry fields come with
 * each row, so the page can describe the link with the rule in lib/expiry.ts.
 */
export async function listSharesForClinic(clinicId: string) {
  return prisma.share.findMany({
    where: { clinicId },
    include: { video: { select: { title: true, category: true, isPlaceholder: true, isPublished: true } } },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * The newest few share links this clinic has made, with the same video
 * fields as listSharesForClinic. For the admin overview, which shows a
 * short recent list and sends people to /admin/links for the rest. `limit`
 * caps the rows read, so the overview never loads the whole history.
 *
 * `madeByHand` leaves out the links printed QR codes handed out to patients
 * (the overview lists the links the office and the surgeons made; a busy
 * waiting-room poster would otherwise push them all off). Without it, every
 * link is listed, as on the clinic's /pulse page, which marks the printed
 * ones (qrCodeId is set).
 */
export async function listRecentSharesForClinic(clinicId: string, limit: number, options: { madeByHand?: boolean } = {}) {
  return prisma.share.findMany({
    where: { clinicId, ...(options.madeByHand ? { qrCodeId: null } : {}) },
    include: { video: { select: { title: true, category: true, isPlaceholder: true, isPublished: true } } },
    orderBy: { createdAt: "desc" },
    take: Math.max(1, Math.min(limit, 20)),
  });
}

/**
 * The newest share links this clinic has made, for its Links tab on /pulse,
 * WITHOUT the link's code. The code is the working patient link: shown on a
 * staff screen it can be read off a shared screen in a demo, so it is never
 * read for this page at all. The tab names each link by its video, its date
 * and the short end of its row id (shortLinkId() in lib/renewal-note.ts),
 * which plays nothing. At most 20, like listRecentSharesForClinic.
 */
export async function listRecentSharesForPulse(clinicId: string, limit: number) {
  return prisma.share.findMany({
    where: { clinicId },
    select: {
      id: true,
      createdAt: true,
      expiresAt: true,
      expiryPolicy: true,
      firstPlayedAt: true,
      daysAfterFirstPlay: true,
      viewCount: true,
      qrCodeId: true,
      disclaimerFirstAcceptedAt: true,
      disclaimerAcceptances: true,
      disclaimerVersion: true,
      video: { select: { title: true, category: true, isPlaceholder: true } },
    },
    orderBy: { createdAt: "desc" },
    take: Math.max(1, Math.min(limit, 20)),
  });
}

/** How many share links this clinic has on the list, counted in the database. For the clinic's /pulse page, which shows the newest few and this number. */
export async function countSharesForClinic(clinicId: string) {
  return prisma.share.count({ where: { clinicId } });
}

/** How far back "links made recently" looks on the admin overview, and how soon "expiring soon" is. */
export const SUMMARY_RECENT_DAYS = 30;
export const SUMMARY_SOON_DAYS = 7;

/**
 * The numbers on the admin overview. Every one is a count done in the
 * database. None is about plays: clinics get no usage numbers (decided by
 * Van on 2026-10-08, and the overview's play starts taken off by the
 * user's decision of 2026-11-16).
 */
export type ShareSummary = {
  /** Links that work right now: not expired, and their video is published. */
  working: number;
  /** Working links that stop working within SUMMARY_SOON_DAYS. */
  expiringSoon: number;
  /** Links that have not expired but point at a video that is not published right now, so they do not work. */
  notWorking: number;
  /** Links made in the last SUMMARY_RECENT_DAYS days that are still on the list, whether or not they still work. */
  madeRecently: number;
};

/**
 * A handful of totals about one clinic's share links, for the admin
 * overview. Counts, all worked out in the database, so the overview reads
 * four numbers rather than the whole links table.
 */
export async function summarizeSharesForClinic(clinicId: string): Promise<ShareSummary> {
  const now = new Date();
  const soon = addDays(now, SUMMARY_SOON_DAYS);
  const since = addDays(now, -SUMMARY_RECENT_DAYS);

  const [working, expiringSoon, notWorking, madeRecently] = await Promise.all([
    prisma.share.count({ where: { clinicId, expiresAt: { gt: now }, video: { isPublished: true } } }),
    prisma.share.count({ where: { clinicId, expiresAt: { gt: now, lte: soon }, video: { isPublished: true } } }),
    prisma.share.count({ where: { clinicId, expiresAt: { gt: now }, video: { isPublished: false } } }),
    prisma.share.count({ where: { clinicId, createdAt: { gte: since } } }),
  ]);

  return { working, expiringSoon, notWorking, madeRecently };
}

/**
 * What the patient page may know about the clinic that sent the link: its
 * name and its branding (logo, phone, brand colour, font). Every one of
 * these is meant to be seen by the patient. Nothing else about the clinic
 * is read here: not its status, its plan, its notes or its notice.
 */
export const PATIENT_CLINIC_FIELDS = { name: true, logoUrl: true, phone: true, brandColor: true, brandFont: true } as const;

/**
 * Look a share up by the code in its URL, with the video it plays and the
 * name and branding of the clinic that made it. Returns null for a code
 * that does not exist.
 *
 * Public on purpose: the patient is not signed in and belongs to no clinic,
 * so this is the one function here that does not take a clinicId. The rules
 * file allows exactly this for the watch page.
 */
export async function getShareByCode(code: string) {
  // A short old code is answered like a code that does not exist (lib/share-link.ts).
  if (!isAcceptedShareCode(code)) return null;
  const share = await prisma.share.findUnique({
    where: { code },
    include: { video: true, clinic: { select: { ...PATIENT_CLINIC_FIELDS, deletedAt: true } } },
  });
  // A deleted clinic's link is answered like a link nobody has: the calm
  // "We couldn't find this link" page, with no clinic name or logo
  // (lib/clinic-deletion.ts). Its expiry was also moved to the deletion.
  if (!share || share.clinic.deletedAt) return null;
  // The patient page gets the clinic's name and look only, nothing internal.
  const { deletedAt: _deleted, ...clinic } = share.clinic;
  void _deleted;
  return { ...share, clinic };
}

/** What recordSharePlay() did: counted the play (and whether it was the link's first), or why it wrote nothing. */
export type PlayRecord =
  | { recorded: true; firstPlay: boolean }
  | { recorded: false; reason: "no-such-link" | "expired" | "unpublished" | "not-accepted" };

/** The fields recordSharePlay reads before it writes. */
const PLAY_FIELDS = {
  expiryPolicy: true,
  expiresAt: true,
  firstPlayedAt: true,
  daysAfterFirstPlay: true,
  disclaimerFirstAcceptedAt: true,
  video: { select: { isPublished: true } },
} as const;

type PlayFacts = {
  expiryPolicy: "FIXED" | "FIRST_PLAY";
  expiresAt: Date;
  firstPlayedAt: Date | null;
  daysAfterFirstPlay: number | null;
  disclaimerFirstAcceptedAt: Date | null;
  video: { isPublished: boolean };
};

/** Why a play cannot be counted, in the order the patient page checks: missing, expired, taken down. Null when it can. */
function whyNotWorking(share: PlayFacts | null, now: Date): PlayRecord | null {
  if (!share) return { recorded: false, reason: "no-such-link" };
  if (isExpired(share, now)) return { recorded: false, reason: "expired" };
  if (!share.video.isPublished) return { recorded: false, reason: "unpublished" };
  return null;
}

/** The link was there and working a moment ago, so a write that changed nothing means it expired in between. */
const EXPIRED_MEANWHILE: PlayRecord = { recorded: false, reason: "expired" };

/**
 * Count one play start of a share link, and, if it is a first-play link
 * that has never been played, move its deadline: firstPlayedAt is set to
 * `now`, expiresAt becomes `now` plus the days copied onto the link, and
 * the view count goes up by one, all in one write. Every later play only
 * adds to the count; the deadline never moves again, on any link.
 *
 * Called from the patient player the first time the video actually starts
 * playing on that page load (not when the page loads, not when a text
 * message previews it, not when the browser fetches the poster or the
 * first bytes, and not on pause or resume). `now` is the server's clock
 * unless a test hands in its own.
 *
 * Writes nothing, and says why, for a code that does not exist, a link
 * that has expired (at its deadline or past it), or a video that is not
 * published: an old link can never move the numbers, and a page that was
 * opened before the deadline cannot bring the link back after it. The
 * check is made twice: once on a fresh read, and again by the WHERE of
 * every write, so a link that expired or was cancelled between the two
 * changes nothing.
 *
 * Two first plays at once: the claim is one UPDATE whose WHERE says "and
 * firstPlayedAt is still empty". Postgres runs two updates to one row one
 * after the other and re-checks the WHERE for the second, so exactly one
 * of them moves the deadline; the other finds the claim gone, and counts
 * its play like any later one.
 *
 * A legacy link (expiryPolicy FIXED, every link made before this rule)
 * takes the counting path only. Its date was set when it was made and
 * stays where it is, played or not.
 *
 * NO TICK, NO CLOCK (audit run 2, November 2026). A first-play link whose
 * "for education only" box has never been ticked (disclaimerFirstAcceptedAt
 * empty) has its first play refused, with nothing written: the real player
 * only gets the video after a recorded tick (POST /watch/<code>/accept), so
 * a play start on such a link can only be a request made by hand, and it
 * must not be able to start the link's days running before the patient has
 * even seen the box. The tick is read in the same read as everything else,
 * and the claim's WHERE asks for it again, so this adds no query. A link a
 * printed QR code hands out is written with its tick already on it
 * (issueShareFromQrCode), so its first play is claimed as before. Once a
 * link has been played, later plays are counted with or without a tick, as
 * before: the clock has already started.
 */
export async function recordSharePlay(code: string, now: Date = new Date()): Promise<PlayRecord> {
  if (!isAcceptedShareCode(code)) return { recorded: false, reason: "no-such-link" };
  const share = await prisma.share.findUnique({ where: { code }, select: PLAY_FIELDS });
  if (!share) return { recorded: false, reason: "no-such-link" };
  const refusal = whyNotWorking(share, now);
  if (refusal) return refusal;

  // Every write below carries this: the link must still exist, still be
  // before its deadline, and its video still be published, at the moment
  // the write runs.
  const stillWorking = { code, expiresAt: { gt: now }, video: { isPublished: true } };

  // An unplayed first-play link with no recorded tick: nothing is written (see above).
  if (canClaimFirstPlay(share) && share.disclaimerFirstAcceptedAt === null) {
    return { recorded: false, reason: "not-accepted" };
  }

  if (canClaimFirstPlay(share)) {
    const claimed = await prisma.share.updateMany({
      where: { ...stillWorking, expiryPolicy: "FIRST_PLAY", firstPlayedAt: null, disclaimerFirstAcceptedAt: { not: null } },
      data: { firstPlayedAt: now, expiresAt: expiryAfterFirstPlay(share, now), viewCount: { increment: 1 }, lastViewedAt: now },
    });
    if (claimed.count === 1) return { recorded: true, firstPlay: true };
    // Another play claimed it a moment ago, or the link stopped working.
    // Fall through and count this play like any later one.
  }

  const counted = await prisma.share.updateMany({
    where: stillWorking,
    data: { viewCount: { increment: 1 }, lastViewedAt: now },
  });
  if (counted.count === 1) return { recorded: true, firstPlay: false };

  // Nothing was written: the link stopped working between the read and the write. Say why, from a fresh read.
  const again = await prisma.share.findUnique({ where: { code }, select: PLAY_FIELDS });
  return whyNotWorking(again, now) ?? EXPIRED_MEANWHILE;
}

/** What acceptShareDisclaimer() did: recorded the tick (with what the player needs to play this link), or wrote nothing. */
export type DisclaimerRecord =
  | { recorded: true; share: { expiresAt: Date; video: { videoUrl: string | null; muxPlaybackId: string | null; durationSeconds: number | null } } }
  | { recorded: false };

/** The row the UPDATE hands back: the link's deadline and the video's playback fields, so no second read is needed. */
type AcceptedRow = { expiresAt: Date; videoUrl: string | null; muxPlaybackId: string | null; durationSeconds: number | null };

/**
 * A patient ticked the "for education only" box on a patient link's page
 * (POST /watch/<code>/accept). Record it on the LINK, and hand back what the
 * route needs to give the player its video. Public, like recordSharePlay:
 * the code in the address is the key, and nothing about the person is read
 * or written (rule 2): no address, no device, no cookie, no time zone.
 *
 * ONE UPDATE does the check and the record together. Its WHERE is the
 * patient page's own test (the link exists, it is before its deadline, and
 * its video is published), so a link that is expired, paused, taken down or
 * unknown gets nothing written and nothing back. Its SET:
 *
 *   - disclaimerAcceptances goes up by one (one per recorded tick; the
 *     player sends at most one per page load, like viewCount);
 *   - disclaimerFirstAcceptedAt is set only if it is still empty
 *     (COALESCE), so it is the first tick ever on this link and never moves;
 *   - disclaimerVersion becomes the wording just ticked.
 *
 * Two ticks at once on the same link (two phones, a forwarded link): Postgres
 * runs two UPDATEs of one row one after the other and re-reads the row for
 * the second, so both are counted, and the second finds the first time
 * already set and keeps it. lib/db/shares.disclaimer.test.ts forces exactly
 * that overlap.
 *
 * `version` must be the current wording's version: the route checks that
 * before calling. `now` is the server's clock unless a test hands in its own.
 * `db` is the shared client unless a test hands in a transaction (to hold
 * the row and prove the second tick waits).
 */
export async function acceptShareDisclaimer(
  code: string,
  version: string,
  now: Date = new Date(),
  db: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma,
): Promise<DisclaimerRecord> {
  if (!isAcceptedShareCode(code)) return { recorded: false };
  const rows = await db.$queryRaw<AcceptedRow[]>`
    UPDATE "Share" AS s
    SET "disclaimerAcceptances" = s."disclaimerAcceptances" + 1,
        "disclaimerFirstAcceptedAt" = COALESCE(s."disclaimerFirstAcceptedAt", ${now}),
        "disclaimerVersion" = ${version},
        -- The first tick on an unplayed FIRST_PLAY link starts its days (audit item 3, Van 2026-12-17).
        -- The same test as canClaimFirstPlay() in lib/expiry.ts; every value on the right is the row BEFORE this update.
        "firstPlayedAt" = CASE
          WHEN s."expiryPolicy" = 'FIRST_PLAY' AND s."firstPlayedAt" IS NULL
           AND s."daysAfterFirstPlay" BETWEEN ${MIN_LINK_DAYS} AND ${MAX_LINK_DAYS}
          THEN ${now} ELSE s."firstPlayedAt" END,
        "expiresAt" = CASE
          WHEN s."expiryPolicy" = 'FIRST_PLAY' AND s."firstPlayedAt" IS NULL
           AND s."daysAfterFirstPlay" BETWEEN ${MIN_LINK_DAYS} AND ${MAX_LINK_DAYS}
          THEN ${now}::timestamp(3) + make_interval(days => s."daysAfterFirstPlay") ELSE s."expiresAt" END
    FROM "Video" AS v
    WHERE s."code" = ${code}
      AND v."id" = s."videoId"
      AND v."isPublished" = true
      AND s."expiresAt" > ${now}
    RETURNING s."expiresAt", v."videoUrl", v."muxPlaybackId", v."durationSeconds"`;
  const row = rows[0];
  if (!row) return { recorded: false };
  return {
    recorded: true,
    share: { expiresAt: row.expiresAt, video: { videoUrl: row.videoUrl, muxPlaybackId: row.muxPlaybackId, durationSeconds: row.durationSeconds } },
  };
}

/**
 * One of this clinic's shares, by its row id, for /admin/reactivate/<id>.
 * The same as getShareForClinic() below except for the key: that page's
 * address is in the email the office admins get, and in browser history and
 * the hosting logs, so it carries the row id, which plays nothing, rather
 * than the patient link's code, which does. Null for an id that is not one
 * of this clinic's links, whoever's it is.
 */
export async function getShareByIdForClinic(clinicId: string, shareId: string) {
  return prisma.share.findFirst({
    where: { id: shareId, clinicId },
    // The play count is left out on purpose: this feeds a clinic's page, and no number about plays reaches a clinic.
    omit: { viewCount: true },
    include: { video: { select: { title: true, isPlaceholder: true, isPublished: true, category: true } }, clinic: { select: { name: true } } },
  });
}

/**
 * One of this clinic's shares, by code, for the admin pages (the QR picture
 * and the pamphlet), with its video's title and placeholder mark and the
 * clinic's name for the lines saying who sent it. Returns null if the code does not exist
 * or belongs to another clinic; the admin pages treat both the same way.
 */
export async function getShareForClinic(clinicId: string, code: string) {
  return prisma.share.findFirst({
    where: { code, clinicId },
    include: { video: { select: { title: true, isPlaceholder: true, isPublished: true } }, clinic: { select: { name: true } } },
  });
}

// ---------------------------------------------------------------------------
// Pausing and reactivation. The rule is renewalState() in lib/expiry.ts;
// everything here asks it, so the patient page, the request, the admin page
// and the reactivation cannot disagree about whether a link is paused.
// ---------------------------------------------------------------------------

/** How many times a link may be turned back on, from the setting as it is now; a setting that cannot be read means zero. */
function renewalsAllowed(settings: { maxRenewals: number }): number {
  return isValidRenewalCount(settings.maxRenewals) ? settings.maxRenewals : 0;
}

/** The fields the reactivation rule reads, plus what the request needs to tell the clinic. */
const RENEWAL_REQUEST_FIELDS = {
  id: true,
  createdAt: true,
  expiryPolicy: true,
  expiresAt: true,
  firstPlayedAt: true,
  daysAfterFirstPlay: true,
  renewalsUsed: true,
  renewalRequestedAt: true,
  senderName: true,
  video: { select: { title: true, isPublished: true } },
  clinic: { select: { id: true, name: true, clerkOrgId: true, deletedAt: true } },
} as const;

/**
 * What the clinic is told when a patient asks for a paused link back. All
 * of it is about the link, the video, the surgeon and the clinic; nothing
 * about the patient exists to include (rule 2). The link is named by its
 * row id, never its code: the code plays the video, and the email goes
 * through an outside service that keeps what it sends.
 */
export type RenewalRequestFacts = {
  shareId: string;
  videoTitle: string;
  /** "Dr. Jane Smith", or null for a link made before surgeons were recorded. */
  senderName: string | null;
  /** When the link was made. */
  createdAt: Date;
  /** How many more times the clinic may turn it back on, this time included. */
  renewalsLeft: number;
  /** How many days each reactivation gives. */
  daysPerRenewal: number;
  /** When this request was recorded. */
  requestedAt: Date;
  clinic: { id: string; name: string; clerkOrgId: string | null };
};

/** What requestShareRenewal() did. */
export type RenewalRequestOutcome =
  /**
   * The request was written just now. `emailClinic` says whether the office
   * admins should be emailed: true for the first RENEWAL_EMAILS_PER_DAY
   * requests recorded at this clinic since midnight UTC, false after that
   * (the request is still listed on the overview).
   */
  | { kind: "requested"; facts: RenewalRequestFacts; emailClinic: boolean }
  /** The link was asked about within the last day (by this tap's twin, or earlier). Nothing written; the patient sees the same confirmation. */
  | { kind: "already-asked" }
  /** No request can be made: the code is nobody's, the link is not paused, or its video is not available. */
  | { kind: "refused"; reason: "no-such-link" | "not-paused" | "unpublished" };

/**
 * A patient tapped "ask my clinic to turn it back on" on a paused link.
 * Records the request on the link (Share.renewalRequestedAt) and says
 * whether the clinic should be told.
 *
 * Public on purpose: the patient is not signed in and belongs to no clinic,
 * so this is the third function here that takes no clinicId (with
 * getShareByCode and recordSharePlay). It writes one timestamp on the link
 * and adds one to the link's request tally (Share.renewalRequests, for the
 * Pulse reports), and nothing else: no name, no address, nothing typed,
 * because there is nothing to type (rule 2).
 *
 * One request per link per day (RENEWAL_REQUEST_GAP_MS). The write is a
 * single UPDATE whose WHERE says "still paused, and not asked about within
 * the last day", so two taps at once, or a page opened twice, record one
 * request and the clinic is told once. A tap inside the day answers
 * already-asked and writes nothing; the patient page shows the same calm
 * confirmation either way.
 *
 * At most RENEWAL_EMAILS_PER_DAY (10) emails per clinic per UTC day. The
 * write happens in a transaction that first takes this clinic's renewal lock
 * and counts the requests already recorded there today
 * (lockAndCountRenewalRequests in lib/db/renewal-lock.ts), so two requests
 * arriving together are counted one after the other and can never both be
 * the tenth email. The answer says whether to email (`emailClinic`); the
 * request itself is recorded either way.
 *
 * Only a paused link can be asked about (renewalState in lib/expiry.ts): a
 * working link, a finished one, a legacy link, one nobody played, and a
 * link whose video is not published right now are all refused, with the
 * reason for the page and the tests. `now` is the server's clock unless a
 * test hands in its own.
 */
export async function requestShareRenewal(code: string, now: Date = new Date()): Promise<RenewalRequestOutcome> {
  if (!isAcceptedShareCode(code)) return { kind: "refused", reason: "no-such-link" };
  const [settings, share] = await Promise.all([getSettings(), prisma.share.findUnique({ where: { code }, select: RENEWAL_REQUEST_FIELDS })]);
  // A deleted clinic's link is answered like a link nobody has (lib/clinic-deletion.ts).
  if (!share || share.clinic.deletedAt) return { kind: "refused", reason: "no-such-link" };

  const allowed = renewalsAllowed(settings);
  const state = renewalState(share, allowed, now);
  if (state.kind !== "paused") return { kind: "refused", reason: "not-paused" };
  if (!share.video.isPublished) return { kind: "refused", reason: "unpublished" };
  if (!canRequestRenewal(share, now)) return { kind: "already-asked" };

  const outcome = await prisma.$transaction(async (tx) => {
    // This clinic's renewal lock first, then today's count: the requests
    // recorded here since midnight UTC, before this one.
    const earlierToday = await lockAndCountRenewalRequests(tx, share.clinic.id, utcDayStart(now));

    // The same conditions again, in the WHERE of the one write, so what was
    // read a moment ago cannot have changed under it: the link must still be
    // paused, and nobody may have asked within the last day.
    const written = await tx.share.updateMany({
      where: {
        code,
        expiryPolicy: "FIRST_PLAY",
        firstPlayedAt: { not: null },
        expiresAt: { lte: now },
        renewalsUsed: { lt: allowed },
        video: { isPublished: true },
        clinic: { deletedAt: null }, // a deleted clinic is never asked to turn a link back on
        OR: [{ renewalRequestedAt: null }, { renewalRequestedAt: { lte: new Date(now.getTime() - RENEWAL_REQUEST_GAP_MS) } }],
      },
      // The tally for the Pulse reports goes up in the same write, so it counts
      // exactly the requests that were recorded: once per link per day at most.
      data: { renewalRequestedAt: now, renewalRequests: { increment: 1 } },
    });
    return { written: written.count === 1, emailClinic: earlierToday < RENEWAL_EMAILS_PER_DAY };
  });
  // Nothing written means another tap got there first, or the clinic turned
  // the link back on in between. Either way the calm confirmation is right.
  if (!outcome.written) return { kind: "already-asked" };

  return {
    kind: "requested",
    emailClinic: outcome.emailClinic,
    facts: {
      shareId: share.id,
      videoTitle: share.video.title,
      senderName: share.senderName,
      createdAt: share.createdAt,
      renewalsLeft: state.renewalsLeft,
      daysPerRenewal: state.daysPerRenewal,
      requestedAt: now,
      clinic: share.clinic,
    },
  };
}

/** What renewShareForClinic() did, or why it did nothing. Every message is a plain sentence for the admin's screen. */
export type RenewalOutcome =
  | { ok: true; expiresAt: Date; renewalsUsed: number; renewalsLeft: number; message: string }
  | { ok: false; reason: "no-such-link" | "clinic-closed" | "working" | "unpublished" | "finished" | PlanBlock; message: string };

/** "Oct 6, 2026", in Utah time like the rest of the admin area, for the log entry and the message. */
function dayWords(date: Date): string {
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Denver" });
}

/**
 * An office admin pressed Confirm on /admin/reactivate/<id>: turn one of
 * this clinic's paused links back on for the days it was issued with, and
 * count the renewal. Returns what happened, with a sentence for the screen.
 *
 * Takes clinicId first (rule 1): the link, named by its row id (never its
 * code), is looked up WITHIN this clinic, so another clinic's admin, or a
 * forged id, finds no link. `actorName`
 * is the admin's name from Clerk, for the clinic log; never from the browser.
 *
 * Read, decide and write in one transaction, under locks, because the
 * decision depends on what is read:
 *
 *   - the clinic row is read with a share lock (lockClinicAccess), so the
 *     clinic is open at this moment and a pause arriving now waits;
 *   - the link's row is read FOR NO KEY UPDATE (lockShareForRenewal), so a
 *     second reactivation of the same link, from another admin or a double
 *     click, waits until this one has committed, then finds the link
 *     already working and does nothing: two presses renew once;
 *   - the settings are read with the settings lock held shared, so the
 *     maximum renewals is the number in force at this moment.
 *
 * Then the rule (renewalState) decides. Only a PAUSED link is changed: its
 * deadline moves to now plus its own days, its renewals-used count goes up
 * by one, the patient's request is cleared (so the link is not listed as
 * waiting again the moment it next pauses), and one entry goes in the
 * clinic log, in the same transaction. A working link, a finished one, a
 * legacy link, one nobody played, one whose video is not published, a
 * video the clinic's plan no longer allows (its category is off the plan, or
 * it is a placeholder the clinic is not shown: decided by Evan on
 * 2026-10-08), or a
 * clinic that is not open: nothing is written, and the reason is returned.
 */
export async function renewShareForClinic(clinicId: string, shareId: string, actorName: string, now: Date = new Date()): Promise<RenewalOutcome> {
  return prisma.$transaction(async (tx) => {
    const access = await lockClinicAccess(tx, clinicId, now);
    if (!access || !access.open) {
      return {
        ok: false,
        reason: "clinic-closed",
        message: "Your clinic is not open right now, so links cannot be turned back on. The Billing page says where things stand.",
      };
    }

    const share = await lockShareForRenewal(tx, clinicId, shareId);
    if (!share) return { ok: false, reason: "no-such-link", message: "We couldn't find that link for your clinic." };

    const settings = await lockSettings(tx);
    const allowed = renewalsAllowed(settings);
    const state = renewalState(share, allowed, now);
    if (state.kind === "working") {
      return { ok: false, reason: "working", message: `This link is already working. It works until ${dayWords(share.expiresAt)}; nothing to do.` };
    }
    if (state.kind === "finished") return { ok: false, reason: "finished", message: finishedLinkMessage(state.reason, share.renewalsUsed) };
    if (!share.videoIsPublished) {
      return {
        ok: false,
        reason: "unpublished",
        message: "The video behind this link is not available right now, so the link cannot be turned back on. Ask Pulse 3D about the video.",
      };
    }
    // The plan, read under the clinic's and the video's locks: the same rule createShare() asks.
    const block = planBlockFor(access, { category: share.videoCategory, isPublished: share.videoIsPublished, isPlaceholder: share.videoIsPlaceholder });
    if (block) return { ok: false, reason: block, message: planBlockMessage(block) };

    const expiresAt = expiryAfterRenewal({ daysAfterFirstPlay: state.daysPerRenewal }, now);
    const renewalsUsed = share.renewalsUsed + 1;
    // An increment rather than the number worked out above: under the lock
    // the two are the same, and an increment stays an honest count even if
    // the lock were ever lost (the overlap test's control shows that case).
    await tx.share.update({
      where: { id: share.id },
      data: { expiresAt, renewalsUsed: { increment: 1 }, lastRenewedAt: now, renewalRequestedAt: null },
      select: { id: true },
    });
    await tx.clinicNote.create({
      data: {
        clinicId,
        kind: "STATUS",
        // The link is named by its video and its row id, never its code (lib/renewal-note.ts).
        body: `${linkNoteName(share.videoTitle, share.id)} turned back on: renewal ${renewalsUsed} of ${allowed}. It works until ${dayWords(expiresAt)}.`,
        authorName: `${actorName} (clinic admin)`,
      },
      select: { id: true },
    });

    const renewalsLeft = allowed - renewalsUsed;
    return {
      ok: true,
      expiresAt,
      renewalsUsed,
      renewalsLeft,
      message: `Done. The link works again until ${dayWords(expiresAt)}. ${
        renewalsLeft === 0 ? "That was its last renewal." : `It can be turned back on ${renewalsLeft} more ${renewalsLeft === 1 ? "time" : "times"}.`
      }`,
    };
  });
}

/** One paused link a patient has asked about, for the overview's "Links waiting to be reactivated". */
export type RenewalRequestRow = {
  /** The link's row id, for the button to /admin/reactivate/<id>. Never the code. */
  id: string;
  videoTitle: string;
  isPlaceholder: boolean;
  senderName: string | null;
  createdAt: Date;
  /** When the patient last asked. */
  requestedAt: Date;
  /** When the link paused: the moment it stopped working. */
  pausedAt: Date;
  renewalsLeft: number;
  daysPerRenewal: number;
  /** The video's category, for the "Add to your plan" link when the plan stops this link. */
  category: Category;
  /** Null when the link can be turned back on; otherwise which part of the plan stops it (planBlockFor). The overview marks such a link rather than offering it. */
  planBlock: PlanBlock | null;
};

/**
 * This clinic's paused links that a patient has asked about and nobody has
 * turned back on yet, most recently asked first. This is where an admin
 * finds a request when no email reached them (no email service set up, or
 * an email missed). A link drops off the moment it is turned back on
 * (the request is cleared then) or can no longer be (finished). Bounded:
 * at most `limit` rows are read. A link the plan no longer allows (its
 * category off the plan, or a placeholder the clinic is not shown) stays on
 * the list, marked with planBlock, so the admin can see why it cannot be
 * turned back on and what would change that.
 */
export async function listRenewalRequestsForClinic(clinicId: string, limit: number, now: Date = new Date()): Promise<RenewalRequestRow[]> {
  const [settings, access] = await Promise.all([getSettings(), getClinicAccess(clinicId)]);
  const allowed = renewalsAllowed(settings);
  const rows = await prisma.share.findMany({
    where: {
      clinicId,
      expiryPolicy: "FIRST_PLAY",
      firstPlayedAt: { not: null },
      expiresAt: { lte: now },
      renewalRequestedAt: { not: null },
      renewalsUsed: { lt: allowed },
      video: { isPublished: true },
    },
    select: {
      id: true,
      createdAt: true,
      renewalRequestedAt: true,
      senderName: true,
      expiryPolicy: true,
      expiresAt: true,
      firstPlayedAt: true,
      daysAfterFirstPlay: true,
      renewalsUsed: true,
      video: { select: { title: true, isPlaceholder: true, category: true } },
    },
    orderBy: { renewalRequestedAt: "desc" },
    take: Math.max(1, Math.min(limit, 20)),
  });

  // The query narrowed the rows; the rule itself has the last word, so the list and the page can never disagree.
  const waiting: RenewalRequestRow[] = [];
  for (const row of rows) {
    const state = renewalState(row, allowed, now);
    if (state.kind !== "paused" || row.renewalRequestedAt === null) continue;
    waiting.push({
      id: row.id,
      videoTitle: row.video.title,
      isPlaceholder: row.video.isPlaceholder,
      senderName: row.senderName,
      createdAt: row.createdAt,
      requestedAt: row.renewalRequestedAt,
      pausedAt: row.expiresAt,
      renewalsLeft: state.renewalsLeft,
      daysPerRenewal: state.daysPerRenewal,
      category: row.video.category,
      // No clinic row reads as nothing on the plan: the reactivation itself would refuse.
      planBlock: access
        ? planBlockFor(access, { category: row.video.category, isPublished: true, isPlaceholder: row.video.isPlaceholder })
        : "not-on-plan",
    });
  }
  return waiting;
}

/**
 * Cancel one of this clinic's share links by deleting it. The link stops
 * working at once: a patient who still has it sees the "we couldn't find
 * this link" page. Returns true if a link was removed, false if no link had
 * that code or it belongs to another clinic (the clinicId filter is what
 * stops one clinic cancelling another clinic's links).
 */
export async function deleteShareForClinic(clinicId: string, code: string) {
  const result = await prisma.share.deleteMany({ where: { code, clinicId } });
  return result.count > 0;
}
