import "server-only";
import { decideVideoAccess, type ClinicAccess, type VideoFacts } from "./access";
import { getClinicAccess } from "./db/access";
import { getUsableVideo } from "./db/videos";
import { errorKind } from "./error-kind";
import { MUX_IMAGE_ORIGIN, MUX_STREAM_ORIGIN, muxIsConfigured, signedPlaylistUrl, signedThumbnailUrl } from "./mux";
import { tokenExpiry, type PlaybackSource } from "./playback-source";
import { usesProtectedPlayback } from "./video";

/**
 * The only place a playback address is built. Server only.
 *
 * A player never decides what it may play; it is handed a PlaybackSource
 * (lib/playback-source.ts) made here, for a viewer the server has just
 * authorized:
 *
 *   playbackForShare()         the patient. Authorization IS the link: the
 *                              page has already found it by its code and
 *                              checked it is working and its video published.
 *                              A signed address lives no longer than the
 *                              link does.
 *   playbackForLibraryRow()    a signed-in person on the library's watch
 *   playbackForLibraryVideo()  page, and the player's refresh. The clinic
 *                              comes from the server's own idea of who is
 *                              signed in (never the browser), and the
 *                              clinic's plan is asked about the video with
 *                              the same rule that governs new links
 *                              (decideVideoAccess). A video id on its own,
 *                              sent by a browser, obtains nothing.
 *
 * The library's cards get no source at all: libraryPicture() gives them a
 * picture only, so nothing on a page of cards can be played.
 *
 * A video still on the Webflow CDN is a plain "file" source, as in Phase 1.
 * A video that has moved to Mux is a "stream" source: a signed playlist and
 * a signed still, with the moment they stop working. When no signed address
 * can be made (Mux not configured here, or no time left on the link) the
 * answer is "unavailable", never the CDN file: see lib/playback-source.ts.
 *
 * Honest about what this protects: a signed address limits who can START
 * playing, and for how long. It does not stop a screenshot, a screen
 * recording or every form of copying, and it does not pull back video a
 * phone has already loaded. A copied address works until its token expires.
 */

/** What a source is built from: where the file lives (either may be empty) and, for the token's length, how long the video runs. */
export type PlayableVideo = { videoUrl: string | null; muxPlaybackId: string | null; durationSeconds: number | null };

/**
 * A source for one video, for a viewer whose permission ends at `windowEnd`
 * (null when only the plan governs, as in the library). The one function
 * that turns a row into something a player can load. A Mux id wins; with no
 * Mux id the CDN file plays; a video with neither (its upload has not
 * finished, and nothing lets it be published in that state) is unavailable.
 */
export function playbackForVideo(video: PlayableVideo, now: Date, windowEnd: Date | null): PlaybackSource {
  if (!usesProtectedPlayback(video) || !video.muxPlaybackId) {
    return video.videoUrl ? { kind: "file", src: video.videoUrl } : { kind: "unavailable" };
  }
  if (!muxIsConfigured()) {
    // Logged once per request, never with an address: the staff fix is a setting in Vercel, not anything on the page.
    console.error("Playback: a video has moved to Mux but Mux signing is not configured on this deployment.");
    return { kind: "unavailable" };
  }
  const expiresAt = tokenExpiry(now, windowEnd, video.durationSeconds === null ? null : video.durationSeconds * 1000);
  if (!expiresAt) return { kind: "unavailable" };
  try {
    return {
      kind: "stream",
      src: signedPlaylistUrl(video.muxPlaybackId, expiresAt),
      poster: signedThumbnailUrl(video.muxPlaybackId, expiresAt),
      expiresAt: expiresAt.getTime(),
    };
  } catch (error) {
    // A key that will not sign (damaged in the settings, say). The kind only, never the key or an address.
    console.error("Playback: could not sign a Mux address.", errorKind(error));
    return { kind: "unavailable" };
  }
}

/**
 * The patient's source. The caller (the patient page, or the play recording)
 * has already checked the link is working and its video published; this
 * only bounds the token to the link's deadline. A link at or past its
 * deadline gets "unavailable" for a Mux video (a CDN file is a plain
 * address either way, which the page never reaches for an expired link).
 */
export function playbackForShare(share: { expiresAt: Date; video: PlayableVideo }, now: Date): PlaybackSource {
  return playbackForVideo(share.video, now, share.expiresAt);
}

/**
 * What the patient page may say about the video before the "for education
 * only" box is ticked, so the phone can get ready while the patient reads:
 *
 *   origins  the bare addresses (scheme and host, nothing else) the video
 *            will come from, for the page's early-connection hints
 *            (<link rel="preconnect">): the phone looks the host up and
 *            opens the secure connection now, instead of after the tick.
 *            Mux's stream and still hosts for a video on Mux; the CDN's
 *            host for a plain file. Never a path, a playback id or a token:
 *            a host name says nothing about which video it is.
 *   stream   the video will be a Mux stream. The player then starts
 *            fetching its streaming library (hls.js) the moment the box is
 *            ticked, at the same time as the tick's own request, on the
 *            browsers that need it (see components/ui/video-source-loader.ts).
 *
 * Worked out from the same facts as playbackForVideo() (a Mux id wins, and
 * only where Mux can sign here), so the hints point where the video will
 * really come from. A video that will be unavailable gets no hints. Nothing
 * here is a permission: it plays nothing.
 */
export function earlyConnectionsFor(video: PlayableVideo): EarlyConnections {
  if (usesProtectedPlayback(video) && video.muxPlaybackId) {
    if (!muxIsConfigured()) return { origins: [], stream: false };
    return {
      // A browser keeps two kinds of connection to a host apart: the one the <video> element and its still use, and the
      // "anonymous" one a script's own requests use (hls.js fetches the stream that way on Android and Chrome). The
      // server cannot know which browser it is, so the stream host is warmed both ways; the still host only the first.
      origins: [
        { origin: MUX_STREAM_ORIGIN, anonymous: false },
        { origin: MUX_STREAM_ORIGIN, anonymous: true },
        { origin: MUX_IMAGE_ORIGIN, anonymous: false },
      ],
      stream: true,
    };
  }
  const origin = video.videoUrl ? httpsOriginOf(video.videoUrl) : null;
  return { origins: origin ? [{ origin, anonymous: false }] : [], stream: false };
}

/** See earlyConnectionsFor(). Bare origins only; safe to put in the page. */
export type EarlyConnections = { origins: { origin: string; anonymous: boolean }[]; stream: boolean };

/** The scheme and host of an https address, alone, or null for anything else. */
function httpsOriginOf(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The picture the patient page shows on the video's box BEFORE the "for
 * education only" box is ticked: a still, never anything that plays. The
 * page's HTML carries no playable address at all until the tick (the accept
 * routes hand that out), so this is all the video's box has to show.
 *
 *   - a video on Mux: its signed still (Mux's thumbnail, a picture), bounded
 *     like any token by `windowEnd`, the link's deadline;
 *   - otherwise, or when Mux cannot sign here: the poster Pulse staff set on
 *     /pulse/videos, or nothing, and the box stays dark until the tick lets
 *     the file load its own first frame.
 *
 * Never logs: a deployment without Mux signing is reported once the patient
 * ticks the box and playbackForVideo is asked for the video itself.
 */
export function posterForVideo(video: PlayableVideo & { posterUrl: string | null }, now: Date, windowEnd: Date | null): string | null {
  if (usesProtectedPlayback(video) && video.muxPlaybackId && muxIsConfigured()) {
    const expiresAt = tokenExpiry(now, windowEnd, null);
    if (expiresAt) {
      try {
        return signedThumbnailUrl(video.muxPlaybackId, expiresAt);
      } catch {
        // A key that will not sign: no still, and the tick will show the calm "did not load" panel.
      }
    }
  }
  return video.posterUrl ?? null;
}

/**
 * The picture on a library card (home rows, a category page, search, and
 * "More in" on the watch page). A card never plays anything, so it is given
 * a picture and nothing that plays. In order:
 *
 *   - the poster Pulse staff set on /pulse/videos, when there is one;
 *   - for a video on Mux: its signed still (a picture, never the playlist),
 *     good for the usual hour. If Mux cannot sign here, no picture, and the
 *     card shows the branded panel. Never the CDN address the row may still
 *     hold, because that video was moved to protected playback on purpose;
 *   - for a plain CDN file: the file's address as `frameUrl`, so the card
 *     can show the video's own frame at one second once it is near the
 *     screen. That file is a public address anyway (see the honesty note at
 *     the top of this file).
 *
 * Only the watch page is handed something to play (playbackForLibraryRow).
 */
export function libraryPicture(video: PlayableVideo & { posterUrl: string | null }, now: Date) {
  if (video.posterUrl) return { posterUrl: video.posterUrl, frameUrl: null };
  if (usesProtectedPlayback(video)) return { posterUrl: posterForVideo(video, now, null), frameUrl: null };
  return { posterUrl: null, frameUrl: video.videoUrl };
}

/**
 * What the library's watch page plays: the plan is asked about THIS row,
 * the one the page has just read, and the same row is then signed. Null
 * means refused (the clinic is not open, the video is off its plan, an
 * unpublished video, a placeholder it is not shown), and nothing is signed.
 *
 * Why the row and not the id: before, the page checked the video with one
 * read and signed it from another, so a staff edit landing between the two
 * (an unpublish, say) could be signed anyway. Checking the very row that is
 * signed closes that gap, and saves the extra reads.
 *
 * `access` must come from getClinicAccess() for the signed-in clinic, read
 * on this request; a clinic id from a form is never used.
 */
export function playbackForLibraryRow(access: ClinicAccess, video: VideoFacts & PlayableVideo, now: Date) {
  return decideVideoAccess(access, video).allowed ? playbackForVideo(video, now, null) : null;
}

/**
 * A fresh source for a library player whose token is about to run out
 * (refreshPlaybackAction). It starts from scratch every time: the clinic's
 * access read again, the video read through the access rule, and that row
 * checked and signed by playbackForLibraryRow(). So a plan change, an
 * unpublish or a closed clinic stops the refresh at once. Null means refused.
 */
export async function playbackForLibraryVideo(clinicId: string, videoId: string, now: Date = new Date()): Promise<PlaybackSource | null> {
  const access = await getClinicAccess(clinicId);
  if (!access) return null;
  const video = await getUsableVideo(access, videoId);
  return video ? playbackForLibraryRow(access, video, now) : null;
}
