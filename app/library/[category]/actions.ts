"use server";

import { auth } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { after } from "next/server";
import { getCurrentClinicId } from "@/lib/clinic";
import { createOfficeRequest } from "@/lib/db/office-requests";
import { createShare, SenderRefusedError, ShareRefusedError } from "@/lib/db/shares";
import { errorKind } from "@/lib/error-kind";
import { notifyOfficeOfRequest } from "@/lib/office-request-email";
import { pickTrustedOrigin } from "@/lib/trusted-origin";
import { ShareTermsError } from "@/lib/expiry";
import { getSignedInName } from "@/lib/people";
import { playbackForLibraryVideo } from "@/lib/playback-auth";
import type { PlaybackSource } from "@/lib/playback-source";
import { qrSvg } from "@/lib/qr";
import { qrOriginFor } from "@/lib/qr-code";
import { requireLibrarySeat } from "@/lib/library-seat";
import { setOwnPatientName } from "@/lib/seat-changes";
import { resolveSender } from "@/lib/senders";
import { watchLink } from "@/lib/share-link";

/**
 * The Server Action behind the library's Send button.
 *
 * A Server Action is a function that runs on the server but can be called
 * from a button in the browser, so the database work stays on the server
 * (rule 1) while the surgeon just taps.
 *
 * It uses the very same createShare as the admin console, which reads the
 * settings (and the clinic's own number, when Pulse staff have set one) and
 * copies them onto the link. So a link made in the exam room and a link
 * made at the front desk are the same kind of link, work for the same
 * number of days.
 *
 * THE LINK IS FROM WHOEVER TAPPED SEND. Only someone holding a seat may
 * send (the page shows the button only to them, and this checks again):
 * the signed-in person's id comes from the session, never the browser,
 * resolveSender checks they are in this clinic, and createShare checks,
 * in the transaction that writes the link, that they hold a seat here right
 * now. Their name for patients is copied onto the link.
 *
 * WHEN SOMETHING GOES WRONG the surgeon, who may be standing in front of a
 * patient, gets a plain sentence and a Try again button, never the
 * technical detail. Two kinds of "no" are already written for a person and
 * are shown as they are: createShare refusing (not on the plan, not
 * published, gone) and the platform's day settings being out of range.
 * Anything else (the database slow to wake, a dropped connection) is
 * written to the server log, where Pulse 3D can read it, and the panel gets
 * the sentence below. The whole body is inside the try, so a failure while
 * finding the clinic is caught the same way.
 */

/** What the panel says when the link could not be made for a reason the person cannot do anything about. */
const COULD_NOT_MAKE_LINK = "The link could not be made just now. Nothing was sent to anyone. Try again in a moment.";

/** What the panel says to someone who does not hold a seat. Written to the person who tapped, so "you". */
const NO_SEAT = "Sending links to patients needs a seat, and you do not hold one right now. Ask your clinic's office admin.";

/** What the Send panel gets back: everything it shows, or a message. */
export type SendResult =
  | {
      ok: true;
      code: string;
      /** The full patient link, e.g. https://example.com/watch/k7m2xq */
      link: string;
      /** The QR code as an image address the browser can show straight away. */
      qrImage: string;
      /** When the link stops working if nobody ever plays it, as an ISO date string. */
      unclaimedUntil: string;
      /** How many days the link works after the patient first plays it. Copied onto the link, so this is what it will do. */
      daysAfterFirstPlay: number;
      /** The name patients will see ("Jane Smith", "Dr. Jane Smith, DO"), or null when there is none and the link names only the clinic. */
      senderName: string | null;
    }
  | { ok: false; error: string };

/** Create a share link for one video and return it with its QR code. */
export async function sendShareAction(videoId: string): Promise<SendResult> {
  // The clinic comes from the signed-in user's organization, never from the
  // browser. Null means signed out, no organization, or a clinic that is not
  // open (not on a plan yet); none of those may create a link. Anyone holding
  // a seat may send, admin or not: sending is the surgeon's job.
  try {
    const clinicId = await getCurrentClinicId();
    const { userId } = await auth();
    if (!clinicId || !userId) {
      return {
        ok: false,
        error: "Your clinic can't send links right now. Sign in again, or ask your clinic's admin.",
      };
    }

    if (typeof videoId !== "string" || !videoId.trim()) {
      return { ok: false, error: "No video was selected." };
    }

    const sender = await resolveSender(clinicId, userId);
    if (!sender.ok) return { ok: false, error: NO_SEAT };

    // The address comes first, so a deployment that cannot write a link out makes no link at all.
    const where = qrOriginFor((await headers()).get("host"), process.env);
    if (!where) {
      console.error("Making a share link from the library failed: this deployment does not know its own address");
      return { ok: false, error: COULD_NOT_MAKE_LINK };
    }

    const share = await createShare(clinicId, videoId.trim(), { sender: sender.sender });
    const link = watchLink(where.origin, share.code);

    // The QR code as SVG, packed into a data address, the same way the
    // printable pamphlet does it. SVG stays sharp at any size on the tablet.
    const qrImage = "data:image/svg+xml;utf8," + encodeURIComponent(await qrSvg(link));

    return {
      ok: true,
      code: share.code,
      link,
      qrImage,
      unclaimedUntil: share.expiresAt.toISOString(),
      // createShare always copies a number onto a new link; the fallback is only for the type.
      daysAfterFirstPlay: share.daysAfterFirstPlay ?? 0,
      senderName: share.senderName,
    };
  } catch (error) {
    // createShare said no: the video is not on the clinic's plan, is a
    // placeholder this clinic is not shown, is unpublished, or is gone. Its
    // message is written for the person who tapped, so it is shown as is.
    if (error instanceof ShareRefusedError) return { ok: false, error: error.message };
    // They hold no seat here right now (let go since the page was drawn).
    if (error instanceof SenderRefusedError) return { ok: false, error: NO_SEAT };
    // The platform's day settings are out of range. Also a sentence written for a person: it says to ask Pulse 3D.
    if (error instanceof ShareTermsError) return { ok: false, error: error.message };

    // Anything else is ours to read, not the surgeon's. The detail goes to the
    // server log (it holds no patient information and no link), never to the screen.
    console.error("Making a share link from the library failed", errorKind(error));
    return { ok: false, error: COULD_NOT_MAKE_LINK };
  }
}

/** What the name editor in the Send panel gets back: the sentence and the new name, or a plain refusal. */
export type MyNameResult = { message: string; name: string; error?: undefined } | { error: string };

/**
 * The Server Action behind "Sent as Dr. Jane Smith, DO · Change" in the Send
 * panel: a surgeon sets the name patients see on the links THEY send.
 *
 * Whose name changes is never in what the browser sends. The only argument is
 * the name and credential; the person is the signed-in user, from the
 * session, and the clinic is theirs, found on the server. So a surgeon can
 * only ever change their own name, and lib/seat-changes.ts refuses someone
 * who holds no seat. The change and its line in the clinic log ("<name>
 * (surgeon)") are written together. Links already made keep the name they
 * were made with.
 */
export async function setMyPatientNameAction(choice: unknown): Promise<MyNameResult> {
  try {
    const clinicId = await getCurrentClinicId();
    const { userId } = await auth();
    if (!clinicId || !userId) return { error: "Your name can't be changed right now. Sign in again, or ask your clinic's office admin." };
    const name = (await getSignedInName()) ?? "A surgeon";
    const outcome = await setOwnPatientName({ clinicId, choice, actor: { userId, name } });
    if (!outcome.ok) return { error: outcome.message };
    return { message: outcome.message, name: outcome.name };
  } catch (error) {
    console.error("Saving a surgeon's own name from the library failed", errorKind(error));
    return { error: "That could not be saved just now. Nothing was changed. Try again in a moment." };
  }
}

/** What the player gets back when it asks for a fresh address: one, or why not. */
export type PlaybackRefresh = { ok: true; source: PlaybackSource } | { ok: false; reason: "ended" | "unavailable" };

/**
 * The Server Action behind the library player's refresh: a little before a
 * signed Mux address runs out, the player asks for a fresh one.
 *
 * The browser sends only a video id. The clinic is the signed-in person's,
 * from the server's own lookup (getCurrentClinicId, null for anyone signed
 * out or at a clinic that is not open), the person must hold a seat there
 * right now (requireLibrarySeat(), since 2026-12-02), and the clinic's plan is asked about
 * the video again with the same rule that lets a link be made
 * (playbackForLibraryVideo). So a video id on its own obtains nothing, and a
 * category taken off the plan while the player was open is not renewed:
 * the answer is "ended", the player says so, and the token already out
 * simply runs down. A failure on the server is "unavailable", logged by
 * its kind, and the player tries again shortly.
 */
export async function refreshPlaybackAction(videoId: string): Promise<PlaybackRefresh> {
  try {
    const seated = await requireLibrarySeat();
    if (!seated || typeof videoId !== "string" || !videoId.trim()) return { ok: false, reason: "ended" };
    const source = await playbackForLibraryVideo(seated.clinicId, videoId.trim());
    if (source === null) return { ok: false, reason: "ended" };
    if (source.kind === "unavailable") return { ok: false, reason: "unavailable" };
    return { ok: true, source };
  } catch (error) {
    console.error("Refreshing a library video's playback failed", errorKind(error));
    return { ok: false, reason: "unavailable" };
  }
}

/** What "Ask the office to send it" gets back: the confirming sentence, or a plain refusal. */
export type AskOfficeResult = { ok: true; message: string } | { ok: false; error: string };

/** The sentence after a tap. The same for a new request and for a double tap that found the one just made. */
const OFFICE_ASKED = "Your office has been asked to send this.";

/**
 * The Server Action behind "Ask the office to send it" in the Send panel:
 * the surgeon asks the office, which has the patient's number or email in
 * its own systems, to send the link. No link is made here, and nothing about
 * the patient is sent or stored (rule 2): only the video id comes from the
 * browser. The clinic and the person come from the server's own checks, the
 * same as Send (resolveSender checks they are in this clinic, and
 * createOfficeRequest that they hold a seat right now).
 *
 * The request is written first; the email to the office goes after the
 * answer (next/server's after), so the surgeon is never kept waiting on the
 * email service, and a failed email loses nothing: the overview lists the
 * request either way. The log line holds the reason in one word, never the
 * message.
 */
export async function askOfficeAction(videoId: unknown): Promise<AskOfficeResult> {
  try {
    const clinicId = await getCurrentClinicId();
    const { userId } = await auth();
    if (!clinicId || !userId) return { ok: false, error: "Your clinic can't ask the office right now. Sign in again, or ask your clinic's admin." };
    if (typeof videoId !== "string" || !videoId.trim() || videoId.length > 64) return { ok: false, error: "No video was selected." };

    const sender = await resolveSender(clinicId, userId);
    if (!sender.ok) return { ok: false, error: NO_SEAT };

    const outcome = await createOfficeRequest(clinicId, videoId.trim(), sender.sender);
    if (outcome.kind === "repeat") return { ok: true, message: OFFICE_ASKED };
    if (outcome.kind === "full") return { ok: false, error: "Your office already has a long list of requests waiting. Ask them in person, or send the link yourself." };

    if (outcome.emailOffice) {
      const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
      after(async () => {
        const told = await notifyOfficeOfRequest(outcome.facts, origin);
        if (!told.told) console.log("A request for the office to send a link was recorded; the office was not emailed:", told.reason);
      });
    } else {
      console.log("A request for the office to send a link was recorded; the office was not emailed: daily email limit reached.");
    }
    return { ok: true, message: OFFICE_ASKED };
  } catch (error) {
    if (error instanceof ShareRefusedError) return { ok: false, error: error.message };
    if (error instanceof SenderRefusedError) return { ok: false, error: NO_SEAT };
    console.error("Asking the office to send a link failed", errorKind(error));
    return { ok: false, error: "That could not be sent to your office just now. Try again in a moment." };
  }
}
