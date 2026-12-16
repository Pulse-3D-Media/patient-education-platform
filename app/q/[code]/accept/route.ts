import { decideVideoAccess } from "@/lib/access";
import { getClinicAccess } from "@/lib/db/access";
import { getQrCodeByCode } from "@/lib/db/qr-codes";
import { getSettings } from "@/lib/db/settings";
import { judgeAcceptedVersion } from "@/lib/education-note";
import { errorKind } from "@/lib/error-kind";
import { playbackForVideo } from "@/lib/playback-auth";
import type { PlaybackSource } from "@/lib/playback-source";
import { effectiveQrDailyCap, isQrCodeShape, utcDayStart } from "@/lib/qr-code";
import { SETTINGS_DEFAULTS } from "@/lib/settings-defaults";

/**
 * POST /q/<code>/accept: the patient ticked "I understand this video is for
 * education only" on a printed QR code's page. Hand the player the video, so
 * the Play tap can start it at once, inside the tap.
 *
 * NOTHING IS WRITTEN HERE, on purpose. A printed code has no patient link
 * until the Play tap makes one (POST /q/<code>/issue), and "opening the page
 * makes nothing" stays true: no link and no record exist until the patient
 * acts. The tick's record is written onto the visit's own link when the Play
 * tap creates it: the player sends the version it showed with that request,
 * and issueShareFromQrCode (lib/db/shares.ts) writes the link with its record
 * already in it. A patient who ticks and never presses Play leaves nothing.
 *
 * The checks are the page's own, made again now: the code exists, it has not
 * been retired, and the clinic may show this video at this moment
 * (decideVideoAccess: open, on its plan, published, a placeholder only while
 * shown). And the code has not already handed out its daily limit of links
 * (qrDailyCap, since midnight UTC): without this, a code whose day was used up
 * still handed the video to anyone who ticked, uncounted, because only the
 * Play tap's route applied the limit (audit, 2026-12-16). The count here is a
 * plain read; the limit is still enforced under the code's row lock by the
 * Play tap (issueShareFromQrCode), which stays the only writer. One answer for
 * every "no", so a patient is told nothing about the clinic's plan, billing or
 * the limit. The video is the same short-lived grant the page
 * handed out before the box existed (playbackForVideo, bounded by the token's
 * own hour); from the first play on, the player renews it through the
 * patient's own link.
 *
 * A route under /q, never a Server Action, so Vercel's guessing limit covers
 * it. One field in the body, `version`; never cached.
 *
 *   200 {"source": {...}}   what to play
 *   200 {"source": null}    the code is unknown or retired, or the clinic may
 *                           not show this video right now
 *   400                     malformed
 *   409                     the page showed other words: it reloads
 *   500                     a failure on our side; the page tries again
 */
export async function POST(request: Request, { params }: RouteContext<"/q/[code]/accept">) {
  const { code } = await params;
  // The code is checked before the body is read, so a request for an address
  // that cannot be a code costs nothing more than its answer (audit run 2).
  if (!isQrCodeShape(code)) return answer(null, 400);
  const body = (await request.json().catch(() => null)) as { version?: unknown } | null;
  const version = judgeAcceptedVersion(body?.version);
  if (version === "malformed") return answer(null, 400);
  if (version === "stale") return answer(null, 409);

  try {
    const now = new Date();
    const qr = await getQrCodeByCode(code, { issuedSince: utcDayStart(now) });
    if (!qr || qr.retiredAt) return answer(null, 200);
    const [access, settings] = await Promise.all([getClinicAccess(qr.clinicId), getSettings()]);
    if (!access || !decideVideoAccess(access, qr.video).allowed) return answer(null, 200);
    // The day's links are used up: the same calm answer as any other "no", until midnight UTC.
    if ((qr.issuedSince ?? 0) >= effectiveQrDailyCap(settings.qrDailyCap, SETTINGS_DEFAULTS.qrDailyCap)) return answer(null, 200);
    return answer(playbackForVideo(qr.video, now, null), 200);
  } catch (error) {
    // The kind only: never the printed code, which is a secret like a key.
    console.error("Could not get a printed QR code's video ready.", errorKind(error));
    return answer(null, 500);
  }
}

/** A JSON answer that no browser, CDN or proxy may keep. */
function answer(source: PlaybackSource | null, status: number) {
  return Response.json({ source }, { status, headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
}
