import type { Prisma } from "@prisma/client";
import { decideVideoAccess, type AccessDecision } from "../access";
import { addDays } from "../expiry";
import { OFFICE_REQUEST_EMAILS_PER_DAY, OFFICE_REQUEST_OPEN_CAP, OFFICE_REQUEST_OPEN_DAYS, OFFICE_REQUEST_REPEAT_MS } from "../office-request-rules";
import { utcDayStart } from "../qr-code";
import { isClerkUserId } from "../seats";
import { effectiveSenderName } from "../sender-name";
import { lockClinicAccess, lockSenderSeat, lockVideoFacts } from "./access";
import { prisma } from "./client";
import { createShare, SenderRefusedError, ShareRefusedError, type ShareSender } from "./shares";

/**
 * Queries for OfficeSendRequest: a surgeon in the exam room asking the
 * clinic's office to send the patient a link ("Ask the office to send it"
 * in the library's Send panel). The office has the patient's phone number
 * or email in its own systems; we never do (rule 2), so a request holds the
 * clinic, the video, the seat holder who asked, and when. No text, nothing
 * about the patient: the office knows which patient from its own schedule.
 *
 * A REQUEST IS NOT A LINK. Asking makes no link. An office admin makes the
 * link from /admin (makeLinkFromOfficeRequest), from the surgeon who asked,
 * exactly as Shared links would, and the request closes in the same commit.
 *
 * NEVER A HISTORY. Only open requests are ever read for the clinic side,
 * and only while younger than OFFICE_REQUEST_OPEN_DAYS; a request with a
 * link made or dismissed is never shown again. Every function takes the
 * clinic id first and filters by it (rule 1).
 */

/** A request was refused before anything was written. `reason` says which rule; the message is for the surgeon. */
export type OfficeRequestOutcome =
  | { kind: "made"; emailOffice: boolean; facts: OfficeRequestFacts }
  /** The same person asked for the same video a moment ago: the same request, counted once, no second email. */
  | { kind: "repeat" }
  /** The clinic already has OFFICE_REQUEST_OPEN_CAP open requests. */
  | { kind: "full" };

/** What the email to the office says. Nothing about the patient, because nothing exists. */
export type OfficeRequestFacts = {
  requestId: string;
  clinic: { name: string; clerkOrgId: string | null };
  videoTitle: string;
  requesterName: string | null;
  createdAt: Date;
};

/**
 * The named lock that makes asking take turns per clinic, so the "asked a
 * moment ago" check, the open cap and the daily email count each see every
 * request committed before them (two taps at once give one request, and two
 * requests at once can never both be the tenth email). An advisory lock, as
 * for the renewal emails (lib/db/renewal-lock.ts), so asking never holds up
 * the clinic row. A different first number from that lock and the settings
 * lock, so the three never meet.
 */
const OFFICE_REQUEST_LOCK = 20261202;

/**
 * Record one request from a seat holder for one video. Every check is made
 * inside one transaction, on rows as they are now: the clinic is open and
 * may use the video (the same rule a link is made under), and the person
 * holds a seat here right now (their seat row is held until the request is
 * written). A refusal throws ShareRefusedError or SenderRefusedError, as
 * createShare does, with nothing written.
 */
export async function createOfficeRequest(clinicId: string, videoId: string, requester: ShareSender, now: Date = new Date()): Promise<OfficeRequestOutcome> {
  if (!isClerkUserId(requester.clerkUserId)) throw new SenderRefusedError();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OFFICE_REQUEST_LOCK}::int, hashtext(${clinicId}))`;

    const access = await lockClinicAccess(tx, clinicId, now);
    const video = access ? await lockVideoFacts(tx, videoId) : null;
    const decision: AccessDecision = access ? decideVideoAccess(access, video) : { allowed: false, reason: "clinic-closed" };
    if (!decision.allowed) throw new ShareRefusedError(decision.reason);

    const seat = await lockSenderSeat(tx, clinicId, requester.clerkUserId);
    if (!seat) throw new SenderRefusedError();

    // A double tap, a resent request, or a second tab: the same open request from moments ago stands.
    const justAsked = await tx.officeSendRequest.findFirst({
      where: { ...openWhere(clinicId, now), videoId, requesterUserId: requester.clerkUserId, createdAt: { gte: new Date(now.getTime() - OFFICE_REQUEST_REPEAT_MS) } },
      select: { id: true },
    });
    if (justAsked) return { kind: "repeat" } as const;

    if ((await tx.officeSendRequest.count({ where: openWhere(clinicId, now) })) >= OFFICE_REQUEST_OPEN_CAP) return { kind: "full" } as const;

    const askedToday = await tx.officeSendRequest.count({ where: { clinicId, createdAt: { gte: utcDayStart(now) } } });
    const requesterName = effectiveSenderName(seat.displayName, requester.fallbackName);
    const row = await tx.officeSendRequest.create({
      data: { clinicId, videoId, requesterUserId: requester.clerkUserId, requesterName, createdAt: now },
      select: { id: true, createdAt: true, clinic: { select: { name: true, clerkOrgId: true } }, video: { select: { title: true } } },
    });
    return {
      kind: "made",
      emailOffice: askedToday < OFFICE_REQUEST_EMAILS_PER_DAY,
      facts: { requestId: row.id, clinic: row.clinic, videoTitle: row.video.title, requesterName, createdAt: row.createdAt },
    } as const;
  });
}

/** Open: no link made, not dismissed, and younger than OFFICE_REQUEST_OPEN_DAYS. Always for one clinic. */
function openWhere(clinicId: string, now: Date): Prisma.OfficeSendRequestWhereInput {
  return { clinicId, linkMadeAt: null, dismissedAt: null, createdAt: { gt: addDays(now, -OFFICE_REQUEST_OPEN_DAYS) } };
}

/** One open request as the overview shows it. */
export type OfficeRequestRow = {
  id: string;
  videoTitle: string;
  isPlaceholder: boolean;
  requesterName: string | null;
  createdAt: Date;
};

/**
 * The clinic's open requests, newest first, at most `limit`, and how many
 * are open in all (so the overview can say more are waiting without
 * reading them). Bounded on purpose: never a history.
 */
export async function listOpenOfficeRequests(clinicId: string, limit: number, now: Date = new Date()): Promise<{ rows: OfficeRequestRow[]; open: number }> {
  const where = openWhere(clinicId, now);
  const [rows, open] = await Promise.all([
    prisma.officeSendRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      select: { id: true, requesterName: true, createdAt: true, video: { select: { title: true, isPlaceholder: true } } },
    }),
    prisma.officeSendRequest.count({ where }),
  ]);
  return {
    rows: rows.map((row) => ({ id: row.id, videoTitle: row.video.title, isPlaceholder: row.video.isPlaceholder, requesterName: row.requesterName, createdAt: row.createdAt })),
    open,
  };
}

/** Who asked, for an open request of this clinic, or null when there is no such open request. The action checks this person with Clerk before making the link. */
export async function getOpenOfficeRequester(clinicId: string, requestId: string, now: Date = new Date()): Promise<string | null> {
  const row = await prisma.officeSendRequest.findFirst({ where: { ...openWhere(clinicId, now), id: requestId }, select: { requesterUserId: true } });
  return row?.requesterUserId ?? null;
}

/** Thrown inside the link's transaction when the request is no longer open, so nothing is written. */
class RequestGoneError extends Error {
  constructor() {
    super("That request is no longer open.");
    this.name = "RequestGoneError";
  }
}

export type MakeFromRequestOutcome =
  | { ok: true; code: string; senderName: string | null; videoTitle: string; isPlaceholder: boolean }
  /** Already made or dismissed (perhaps by another admin a moment ago), too old, or not this clinic's. */
  | { ok: false; reason: "gone" };

/**
 * "Make the link": make the patient link from the surgeon who asked, with
 * createShare itself (so every rule of a link made on Shared links holds:
 * clinic open, video on the plan, the surgeon holding a seat right now),
 * and close the request in the same transaction.
 *
 * The request's row is locked FOR UPDATE first, so two admins pressing at
 * once take turns: the first makes the link and closes the request, and the
 * second finds it closed and makes nothing. If createShare refuses (no seat,
 * not on the plan), it throws as it always does, nothing is written, and the
 * request stays open for the office to dismiss or try again later.
 * `sender` is the requester, already checked with Clerk by the caller; it
 * must be the person who asked.
 */
export async function makeLinkFromOfficeRequest(clinicId: string, requestId: string, sender: ShareSender, now: Date = new Date()): Promise<MakeFromRequestOutcome> {
  // Everything the answer needs is read here, before the link's transaction, so nothing that can fail runs after it commits.
  const found = await prisma.officeSendRequest.findFirst({
    where: { ...openWhere(clinicId, now), id: requestId },
    select: { videoId: true, video: { select: { title: true, isPlaceholder: true } } },
  });
  if (!found) return { ok: false, reason: "gone" };
  const videoId = found.videoId;

  try {
    const share = await createShare(clinicId, videoId, {
      now,
      sender,
      steps: {
        before: async (tx) => {
          const rows = await tx.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "OfficeSendRequest"
            WHERE "id" = ${requestId} AND "clinicId" = ${clinicId} AND "videoId" = ${videoId}
              AND "requesterUserId" = ${sender.clerkUserId}
              AND "linkMadeAt" IS NULL AND "dismissedAt" IS NULL AND "createdAt" > ${addDays(now, -OFFICE_REQUEST_OPEN_DAYS)}
            FOR UPDATE`;
          if (rows.length === 0) throw new RequestGoneError();
        },
        after: async (tx) => {
          await tx.officeSendRequest.update({ where: { id: requestId }, data: { linkMadeAt: now } });
        },
      },
    });
    return { ok: true, code: share.code, senderName: share.senderName, videoTitle: found.video.title, isPlaceholder: found.video.isPlaceholder };
  } catch (error) {
    if (error instanceof RequestGoneError) return { ok: false, reason: "gone" };
    throw error;
  }
}

/**
 * "Dismiss": close an open request of this clinic without a link. Doing it
 * twice, or after another admin made the link, changes nothing and is not
 * an error: either way the request is no longer waiting. True when this
 * call closed it.
 */
export async function dismissOfficeRequest(clinicId: string, requestId: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.officeSendRequest.updateMany({
    where: { id: requestId, clinicId, linkMadeAt: null, dismissedAt: null },
    data: { dismissedAt: now },
  });
  return count === 1;
}
