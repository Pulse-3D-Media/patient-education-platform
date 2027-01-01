"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { ClinicMark, pictureRatio } from "@/components/ui/ClinicMark";
import { PlayerOverlay, Spinner } from "@/components/ui/PlayerOverlay";
import { usePlayerControls } from "@/components/ui/usePlayerControls";
import { useVideoSource } from "@/components/ui/useVideoSource";
import { warmUpStreamLibrary } from "@/components/ui/video-source-loader";
import { PhoneIcon, PlayIcon } from "@/components/ui/icons";
import { DISCLAIMER } from "@/lib/education-note";
import { SLOW_AFTER_MS, playRefusalIsFailure, resumePoint } from "@/lib/playback";
import { grantIsUsable, stillToShow, type PlaybackSource } from "@/lib/playback-source";
import { issueLink, newVisitKey } from "@/app/q/[code]/issue-link";
import { acceptDisclaimer } from "../accept-disclaimer";
import { beforeVisitLink, freshGrant } from "./fresh-grant";
import { recordPlay, refreshPlayback } from "../patient-calls";
import { CallNumber } from "./CallButton";
import { playerAnnouncement } from "./player-announcement";
import { TickOnce } from "./tick-once";
import { PLAYER_BOX_FOCUS } from "@/components/ui/styles";

/**
 * The patient's player: the "for education only" box, then the video with
 * one big Play button over it.
 *
 * THE BOX COMES FIRST (decided by Evan and Van on 2026-10-08). Above the
 * video, unticked: "I understand this video is for education only..."
 * (DISCLAIMER in lib/education-note.ts). Until it is ticked the video is
 * frozen: the page's HTML carries no playable address at all, only a still,
 * and Play is drawn dimmed with "Tick the box above to play" on it (a tap on
 * it moves to the box instead). Ticking it posts to the page's accept route
 * (acceptDisclaimer: /watch/<code>/accept, which records the tick on the
 * link, or /q/<code>/accept on a printed code, which records nothing yet),
 * and the answer is the video. The player starts loading it at once, while
 * the patient's thumb moves from the box to Play, so the Play tap starts it
 * straight away, inside the tap, which is the only moment an iPhone allows
 * sound. While the answer is on its way Play says "Getting the video ready".
 * Ticking NEVER starts the video by itself: only the Play tap does.
 *
 * ONCE TICKED, THE BOX GOES AWAY (Evan, 2026-10-10): it disappears at once,
 * with no fold or fade (Evan, 2026-12-07: no motion on the patient page), and
 * the keyboard's focus moves to Play, which turns from dimmed to ready as soon as
 * the video has arrived. It cannot be unticked: once ticked, the decision is
 * made for this page load. A reload brings the box back, unticked.
 *
 *   - Slow or failed: the ask is tried again by itself (see
 *     accept-disclaimer.ts); if nothing gets through, a calm line where the
 *     box was says so with a Try again button, and nothing else changes.
 *     Never an error page.
 *   - The link stopped working since the page was drawn (it ran out, paused,
 *     was taken down): the page is loaded again, and the server shows the
 *     right calm page (the paused one has Ask my clinic). On a printed code,
 *     the calm "not available" panel.
 *   - One request per page load: the box is gone once ticked, so it cannot
 *     be ticked twice; only Try again asks again, and only when no answer
 *     got through.
 *
 * Nothing about the tick is kept in the browser (no cookie, no storage): a
 * reload shows the box unticked again, and a tick there is a new record.
 *
 * Before the first tap on Play, the box and Play are the only things to press
 * (the rules file: nothing to click but play, and since October 2026 the box
 * before it). After it, our own Vimeo-style controls take over, the same
 * ones the library's player uses (PlayerOverlay and usePlayerControls;
 * decided by Evan and Van at the 2026-10-15 huddle, replacing the browser's
 * own controls, which looked different on every phone): on a phone, back 10
 * seconds, play or pause and forward 10 seconds in the middle; along the
 * bottom the time, sound, full screen and a thin progress bar; all fading
 * away while the video plays and coming back on a tap or on pause. Every
 * control is at least 44px, labelled for a screen reader, and works from the
 * keyboard (space, the arrows, M, F).
 *
 * The button is a dark triangle on a white circle, with "Tap to play" on a
 * white pill under it. That is deliberate: the first frame of the animation
 * is a near-white title card, and white text over a light frame is close to
 * invisible (about 2:1). Dark on white reads over any frame, light or dark.
 *
 * Client component because the tap itself has to start playback (browsers
 * only allow sound when the person has just tapped), and because the first
 * real play is what counts as a play start.
 *
 * What counts as a play start, and why it is tied to the `playing` event:
 * the browser fires `play` the moment play is asked for, and `playing` only
 * once frames are actually being shown. Loading the page, a text message
 * previewing it, the poster or the first bytes being fetched (preload), and
 * pausing and resuming fire neither one in a way that reaches the server:
 * the count is sent once per page load, the first time `playing` fires, and
 * never again on that page (`counted`), whatever happens after. That one
 * call is also what may move a first-play link's deadline, so nothing but
 * real playback can start the clock. Trying again after a failure does not
 * count twice.
 *
 * WHEN THE VIDEO WILL NOT LOAD. A missing file, a blocked one, or a
 * connection that drops part-way: the picture is replaced by a calm panel
 * with one sentence, a Try again button, and the clinic's number to call
 * when there is one. Try again reloads the file and picks up where it
 * stopped. Nothing technical reaches the patient, and nothing about the
 * failure is sent anywhere. A video that is only slow gets a quiet "still
 * loading" note over the picture instead, so a tap never looks ignored.
 *
 * THE CLINIC AND THE DOCTOR ON THE VIDEO (ClinicMark, inside PlayerOverlay):
 * top left of the picture, the clinic's logo in a round frame, the video's
 * title and the doctor's name ("Dr. Jane Smith, DO"), the way Vimeo shows a
 * video's owner. It is there before the first play, fades with the controls
 * while the video plays, and comes back on pause or a tap. It is branding,
 * not protection.
 *
 * FULL SCREEN is our own button, bottom right: the whole player goes full
 * screen, the clinic's mark and the controls with it, wherever the browser
 * can do that for part of a page (Android, an iPad, a computer). An iPhone
 * cannot: there the button hands the video to the phone's own player, which
 * shows the video alone (accepted, not fought). Picture-in-picture is left
 * as it is (it too shows the video alone).
 *
 * WHAT IT PLAYS is a PlaybackSource made on the server (lib/playback-auth.ts)
 * and handed over by the accept route once the box is ticked: a plain file
 * for a video still on the CDN, or a
 * signed, expiring Mux stream for one that has moved. useVideoSource puts it
 * on the element, and, for a stream, asks the server for a fresh address a
 * little before the token runs out (refreshPlayback, which checks the link
 * again). The first real play may move the link's deadline (recordPlay); the
 * answer then carries a grant for the new deadline, which replaces the one
 * the tick brought, so the stream never stops short of the time the link
 * now has (unless that grant's own token ran out while it waited, when the
 * server is asked instead). When the page comes back into view after the
 * phone slept, a token that has run out is renewed straight away. When the
 * link's time runs out while the page is open nothing is renewed, and the
 * page is loaded again (once) so the server draws the right calm page:
 * paused with Ask my clinic, finished, or not available.
 *
 * WHILE IT LOADS: a small spinner in the Play button while the video is
 * fetched after the tick, then over the picture whenever the video waits
 * for data, until frames show. The "still loading" sentence still comes at
 * SLOW_AFTER_MS.
 *
 * ON A PRINTED QR CODE'S PAGE (/q/<code>: `qrCode` set, no `code` yet) there
 * is no patient link until the patient taps Play. The tap does two things at
 * once: it starts the video straight away, inside the tap, because phones
 * (iPhone Safari above all) only allow a video with sound to start in the
 * tap itself, not after waiting on the network; and it asks the server for
 * this visit's own link (issueLink, POST /q/<code>/issue). When the link
 * comes back the address bar is quietly changed to it (/watch/<new code>),
 * so a bookmark, a reload or the address passed to a relative is this
 * patient's link, not the poster's, and the play start, the deadline and
 * any fresh stream address all belong to that link from then on. No second
 * tap and no screen in between. A dropped connection is asked again with the
 * same one-time key (newVisitKey), so it never makes a second link; if the
 * server says the code cannot hand out a link right now (retired a moment
 * ago, the clinic closed), the video stops and the calm "not available"
 * panel says so, with the clinic's number. Opening the page makes nothing.
 */
export function WatchPlayer({
  poster,
  title,
  code,
  clinicName,
  logoUrl,
  senderName,
  call,
  qrCode,
  placeholder = false,
  stream = false,
}: {
  /**
   * The video will be a Mux stream (earlyConnectionsFor in lib/playback-auth.ts). A yes or no, never an address:
   * it only lets the tick start fetching the streaming library at the same time as its own request.
   */
  stream?: boolean;
  /** A sample animation standing in for the named procedure: the amber chip stays on the player, full screen included. */
  placeholder?: boolean;
  /** A still for the video's box before the box is ticked (a signed Mux still, or the poster staff set), or null. Never a playable address. */
  poster: string | null;
  title: string;
  /** The patient link this page is for, or null on a printed code's page before the first tap. */
  code: string | null;
  /** The printed code, on a printed code's page: the first tap on Play asks for this visit's own link. */
  qrCode?: string;
  clinicName: string;
  /** The clinic's logo for the strip on the picture, or null to use its name. */
  logoUrl: string | null;
  /** Who sent the link, as patients see it ("Dr. Jane Smith, DO"), for the strip. Null for a link with no sender recorded. */
  senderName: string | null;
  /** The clinic's phone as a tap-to-call link, when it has a valid one. Offered only if the video will not load. */
  call: { href: string; label: string } | null;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  /** The Try again under the box, when the tick's answer did not get through. */
  const acceptRetryButton = useRef<HTMLButtonElement>(null);
  /** The first sentence of the "expired" or "not available" panel, which takes the focus when the controls it had go away. */
  const stoppedHeading = useRef<HTMLParagraphElement>(null);
  const counted = useRef(false);
  const slowTimer = useRef<number | undefined>(undefined);
  /** Where to pick up after Try again. */
  const resumeAt = useRef(0);

  const tickBox = useRef<HTMLInputElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const tickId = useId();
  /** Acts on the box's tick once per page load, whether it was ticked before or after this script started (see tick-once.ts). */
  const tickOnce = useRef<TickOnce | null>(null);
  /** The box is ticked right now. */
  const [ticked, setTicked] = useState(false);
  /** What to play: nothing until a tick's answer brings it (see the note at the top). */
  const [source, setSource] = useState<PlaybackSource | null>(null);
  /** The tick's ask is on its way, so a second tick (or Try again) while it is on its way never sends a second ask. */
  const acceptInFlight = useRef(false);
  /** No answer got through: a calm line and Try again where the box was. */
  const [acceptTrouble, setAcceptTrouble] = useState(false);
  /** A stream played through hls.js arrives a moment after the answer (the library loads first); Play waits for the element to have it. */
  const [attached, setAttached] = useState(false);

  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  /** The link's time ran out while the page was open (a stream's token was not renewed). Said calmly, with no Try again. */
  const [ended, setEnded] = useState(false);
  const [slow, setSlow] = useState(false);
  /** The video is waiting for data right now (just after Play, or buffering): the spinner shows until frames do. */
  const [loading, setLoading] = useState(false);
  /** Frames have shown at least once on this page load: from then on a wait is drawn, never announced again. */
  const [everPlayed, setEverPlayed] = useState(false);
  /** The page has been asked to load again because access ended; never asked twice in one page load. */
  const reloadedForEnd = useRef(false);
  /** A printed code that cannot hand out a link right now (retired, or the clinic cannot show this video). Said calmly, with no Try again. */
  const [unavailable, setUnavailable] = useState(false);
  /** The patient link this page plays for: the one in the address, or, on a printed code's page, the one the first tap got. */
  const shareCode = useRef<string | null>(code);
  /** The request for this visit's link while it is on its way, so a second ask waits for the same answer. */
  const issuing = useRef<Promise<string | null> | null>(null);
  /** Play has been tapped on this page load. On a printed code's page, only then may this visit's link be made. */
  const playTapped = useRef(false);
  /** This visit's one-time key, made at the first tap and sent with every try. */
  const visitKey = useRef<string | null>(null);
  /** A grant for the link's new deadline, handed back when the first play moved it; used in place of asking the server at the next refresh. */
  const pendingGrant = useRef<PlaybackSource | null>(null);
  /** The video's shape, width over height, once the file says; 16:9 until then. Keeps the overlay on the picture. */
  const [ratio, setRatio] = useState(() => pictureRatio(undefined, undefined));
  /** Nothing is playing and nothing can be: the failure panel, the link's time ran out, or a printed code that cannot hand out a link. The layout treats all three alike. */
  const stopped = failed || ended || unavailable;
  const controls = usePlayerControls({ video, box: frame, enabled: started && !stopped, onPlayFailure: () => fail() });
  const { reload, captions } = useVideoSource(video, source, {
    onFailure: () => fail(),
    refresh: async () => {
      const ready = pendingGrant.current;
      pendingGrant.current = null;
      // A grant saved from the first play is used only while its own token works; a page left open for hours asks the server.
      if (grantIsUsable(ready, Date.now())) return ready;
      // Before the Play tap on a printed code's page, never through the visit's link: that would make it. Once the visit
      // has its link (after Play, or after Try again started the video), always through that link (see fresh-grant.ts).
      return freshGrant({
        printedBeforePlay: beforeVisitLink({ qrCode: qrCode ?? null, playTapped: playTapped.current, linkCode: shareCode.current }),
        acceptPrinted: () => acceptDisclaimer({ kind: "printed", code: qrCode ?? "" }, DISCLAIMER.version),
        ensureCode,
        refreshLink: refreshPlayback,
      });
    },
    onEnded: () => {
      clearSlow();
      setLoading(false);
      setEnded(true);
      // The server would now draw a different page for this link: paused (with Ask my clinic), finished, or not
      // available. Load the page again so the patient sees the right one; the panel above says "expired" meanwhile.
      // Once per page load only, and a new page starts with the box unticked and nothing playing, so this needs a
      // tick and a Play tap before it could ever happen again: it cannot loop by itself.
      if (!reloadedForEnd.current) {
        reloadedForEnd.current = true;
        window.location.reload();
      }
    },
    // A fresh address went on after a failure (a refresh in the background, or Try again): the picture comes back.
    onRecovered: () => setFailed(false),
  });
  useEffect(() => {
    if (failed) retryButton.current?.focus({ preventScroll: true });
  }, [failed]);
  // The link's time ran out, or a printed code cannot hand out a link: the controls (and the focus with them, for
  // someone using the keyboard or a screen reader) are gone. Put the focus on the panel's first sentence, the one
  // thing left to read, rather than letting it drop to the top of the page.
  useEffect(() => {
    if (!(ended || unavailable)) return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected || frame.current?.contains(active)) {
      stoppedHeading.current?.focus({ preventScroll: true });
    }
  }, [ended, unavailable]);
  // The tick's answer did not get through. The focus is on Play (where the tick put it), which can do nothing now:
  // move it to Try again, just above.
  useEffect(() => {
    if (!acceptTrouble) return;
    const active = document.activeElement;
    if (active === null || active === document.body || active === playButton.current) acceptRetryButton.current?.focus({ preventScroll: true });
  }, [acceptTrouble]);

  const clearSlow = useCallback(() => {
    window.clearTimeout(slowTimer.current);
    setSlow(false);
  }, []);

  /** Frames are showing again, or nothing is going to show: no spinner, no "still loading". */
  const doneWaiting = useCallback(() => {
    clearSlow();
    setLoading(false);
  }, [clearSlow]);

  useEffect(() => () => window.clearTimeout(slowTimer.current), []);

  // The box may have been ticked before this script arrived (a slow connection): the browser shows it ticked, but no
  // code heard it. Act on that tick now, once, exactly as a fresh tick (see tick-once.ts). Runs only when the player
  // starts; TickOnce keeps a second run, or a tap in the same moment, from sending a second request.
  useEffect(() => {
    takeTick(tickBox.current?.checked === true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, at start: later ticks come through onTick.
  }, []);

  // (Before the box existed, a file in the page's HTML could fail before this component was listening, and an
  // effect here asked the element afterwards. The HTML carries no address now: the file arrives after the tick,
  // when the listeners below are already attached.)

  /** The box was ticked: it disappears, focus goes to Play, and the video is asked for (once per page load; see the note at the top). */
  function onTick(event: React.ChangeEvent<HTMLInputElement>) {
    takeTick(event.target.checked);
  }

  /** Every tick goes through here, so the work is done once per page load however the tick arrived. */
  function takeTick(boxChecked: boolean) {
    tickOnce.current ??= new TickOnce(actOnTick);
    tickOnce.current.take(boxChecked);
  }

  /** What a tick does, run once per page load by TickOnce (see tick-once.ts). */
  function actOnTick() {
    setTicked(true);
    // The box is about to disappear with the focus in it; put the focus on Play, where the next step is.
    playButton.current?.focus({ preventScroll: true });
    // A stream on a browser that plays it through hls.js: start fetching the library now, while the tick's own
    // request is on its way, rather than one after the other. Nothing for a plain file, nothing on Safari.
    if (stream) warmUpStreamLibrary(video.current);
    if (!source) void accept();
  }

  /** Tell the server the box was ticked, and take the video it hands back. */
  async function accept() {
    if (acceptInFlight.current) return;
    const target = code ? ({ kind: "link", code } as const) : qrCode ? ({ kind: "printed", code: qrCode } as const) : null;
    if (!target) return;
    acceptInFlight.current = true;
    setAcceptTrouble(false);
    const answer = await acceptDisclaimer(target, DISCLAIMER.version);
    acceptInFlight.current = false;
    if (answer.kind === "ready") {
      setSource(answer.source);
    } else if (answer.kind === "failed") {
      setAcceptTrouble(true);
    } else if (answer.kind === "not-working" && !code) {
      // A printed code that cannot hand out the video right now: the calm panel, as for a refused Play tap.
      setUnavailable(true);
    } else {
      // A link that stopped working since the page was drawn, or words the server no longer records: the server
      // draws the right page again (the paused page has Ask my clinic; the box comes back unticked with the new words).
      window.location.reload();
    }
  }

  /** Play was tapped before it could start: take the patient to the box instead. */
  function pointToBox() {
    tickBox.current?.focus();
    // A jump, never a smooth scroll: nothing moves by itself on the patient page (Evan, 2026-12-07).
    tickBox.current?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }

  /**
   * The patient link this page plays for. On a printed code's page, the first
   * call asks the server for this visit's link (see the note at the top) and
   * every later call waits for the same answer; a request that could not get
   * through is asked again next time, with the same key. Null when there is
   * no link (yet, or at all).
   */
  function ensureCode(): Promise<string | null> {
    if (shareCode.current) return Promise.resolve(shareCode.current);
    if (!qrCode) return Promise.resolve(null);
    if (!issuing.current) {
      visitKey.current ??= newVisitKey();
      issuing.current = issueLink(qrCode, visitKey.current, DISCLAIMER.version).then((answer) => {
        if (answer.kind === "issued") {
          shareCode.current = answer.code;
          // The address bar now shows this patient's own link. Next.js keeps its router in step with this call.
          window.history.replaceState(null, "", `/watch/${answer.code}`);
          return answer.code;
        }
        if (answer.kind === "unavailable") {
          video.current?.pause();
          doneWaiting();
          setUnavailable(true);
          return null;
        }
        if (answer.kind === "stale") {
          // The words on this page are not the ones the server records any more: draw the page again.
          window.location.reload();
          return null;
        }
        // The server could not be reached: the next ask tries again, with the same key, so no second link is made.
        issuing.current = null;
        return null;
      });
    }
    return issuing.current;
  }

  function play() {
    if (!ready) {
      pointToBox();
      return;
    }
    playTapped.current = true;
    // On a printed code's page, ask for this visit's link now, alongside the play below (never before it: the play must start inside the tap).
    if (qrCode) void ensureCode();
    video.current?.play().catch((error: unknown) => {
      // Most refusals mean "not yet" and the Play button simply stays (see
      // lib/playback.ts). Only a video that cannot be played at all is a failure.
      if (playRefusalIsFailure((error as { name?: string } | null)?.name)) fail();
    });
  }

  /** The video cannot be played right now. Remember where it was, and show the calm panel. */
  function fail() {
    // Keep the furthest point reached: a second failure, straight after Try again, reports 0 and must not wipe it.
    const point = resumePoint(video.current?.currentTime);
    if (point > 0) resumeAt.current = point;
    doneWaiting();
    setFailed(true);
  }

  /** Try again: fetch the file afresh and carry on from where it stopped. Inside the tap, so sound is still allowed. */
  function retry() {
    if (!video.current) return;
    setFailed(false);
    // The hook fetches the file afresh, or a fresh signed address when the old one has run out; it starts the video too.
    void reload(resumeAt.current);
    window.requestAnimationFrame(() => frame.current?.focus({ preventScroll: true }));
  }

  /** Play was asked for: hand the patient our controls. */
  function onPlay() {
    setStarted(true);
    // Until the first frames arrive, the spinner says the tap was heard (the Play button is about to go).
    const element = video.current;
    if (element && element.readyState < 3) setLoading(true);
    // The Play button is about to disappear. If it had the keyboard's focus, that focus would be dropped on the
    // floor; put it on the player instead, so the next key press (space to pause, the arrows to seek) reaches the
    // controls. A tap on a phone shows no focus ring, so nothing changes for touch.
    if (document.activeElement === document.body || frame.current?.contains(document.activeElement)) {
      frame.current?.focus({ preventScroll: true });
    }
  }

  /** Frames are actually showing: count the play start, once per page load. */
  function onPlaying() {
    doneWaiting();
    setEverPlayed(true);
    if (counted.current) return;
    counted.current = true;
    // Recorded in the background, one attempt. If it does not get through,
    // the video still plays; the play is just not counted (see app/watch/[code]/play/route.ts).
    ensureCode()
      .then((linkCode) => (linkCode ? recordPlay(linkCode) : { recorded: false, playback: undefined }))
      .then((answer) => {
        // The first play moved the deadline: the stream's next refresh uses this grant, for the link's new window.
        if (answer.playback) pendingGrant.current = answer.playback;
      })
      .catch(() => {});
  }

  /** The video has run out of data and is waiting for more. Say so only if it goes on for a while. */
  function onWaiting() {
    setLoading(true);
    window.clearTimeout(slowTimer.current);
    slowTimer.current = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS);
  }

  /** The file's size is known: note its shape for the overlay. After Try again, go back to where the video stopped. */
  function onLoadedMetadata() {
    const element = video.current;
    if (element) setRatio(pictureRatio(element.videoWidth, element.videoHeight));
    if (element && resumeAt.current > 0) {
      element.currentTime = Math.min(resumeAt.current, element.duration || resumeAt.current);
      resumeAt.current = 0;
    }
  }

  /** Play can start the video: the box is ticked and the video is on the element (a file, or the phone's own HLS, is put on in the same moment; hls.js a moment later). */
  const ready = ticked && source !== null && (attached || source.kind !== "stream");

  return (
    <div>
      {/* The box. Large on purpose: the whole row is the tap target (at least 48px tall), the square itself is 28px, and the
          words are the page's 18px body text. Once ticked it disappears at once, with no fold or fade (Evan, 2026-12-07: no motion on the patient page),
          and is taken out of reach of the keyboard and screen readers (inert). */}
      <div
        data-education-box=""
        inert={ticked || undefined}
        className={ticked ? "hidden" : undefined}
      >
        <div>
          <div className="mb-4 rounded-2xl border-2 border-[#e3e7eb] bg-white px-3.5 py-2 sm:mb-5 sm:px-4 sm:py-3">
            <label htmlFor={tickId} className="flex min-h-12 cursor-pointer items-start gap-3 py-1 sm:gap-3.5">
              <input
                ref={tickBox}
                id={tickId}
                type="checkbox"
                checked={ticked}
                onChange={onTick}
                className="mt-0.5 h-7 w-7 shrink-0 cursor-pointer accent-[#1e5668] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#1e5668]"
              />
              {/* min-w-0 and break-words: at 200% zoom on a phone a long word wraps inside the box instead of being cut off at its edge. */}
              <span className="min-w-0 break-words text-[18px] leading-[1.45] text-[#12202a]">{DISCLAIMER.text}</span>
            </label>
          </div>
        </div>
      </div>
      {/* No answer got through: said calmly where the box was, with one way to try again. */}
      {acceptTrouble && (
        <div className="mb-4 rounded-2xl border-2 border-[#e3e7eb] bg-white px-4 py-3">
          {/* Not announced from here: the player's one status region, at the end, says it (a region that appears already
              filled is skipped by many screen readers). */}
          <div className="flex flex-col items-start gap-2">
            <p className="text-[16px] leading-[1.45] text-[#3a4c56]">We couldn&apos;t get the video ready. Check your connection, then try again.</p>
            <button
              ref={acceptRetryButton}
              type="button"
              onClick={() => void accept()}
              className="flex h-12 shrink-0 items-center rounded-full bg-[#1e5668] px-7 text-[16px] font-semibold text-white focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#1e5668]"
            >
              Try again
            </button>
          </div>
        </div>
      )}

      {/* The player: one rounded card, the video's box (16:9 while there is a picture), with the clinic's mark and our
          controls laid over the picture. It is a grid, and never shorter than what it holds (min-h-fit), so that in the
          one case where the player sits inside it rather than over it (the failure panel, below) the box grows to fit
          instead of squeezing or cutting off what is in it. */}
      <div
        className={`relative grid min-h-fit w-full rounded-[18px] shadow-[0_10px_30px_-14px_rgba(18,32,42,.4)] ${stopped ? "" : "overflow-hidden bg-black"}`}
        style={stopped ? undefined : { paddingTop: "56.25%" }}
      >
        <div
          ref={frame}
          tabIndex={started && !stopped ? 0 : -1}
          role="group"
          aria-label={`${title}, video player`}
          onKeyDown={controls.onKey}
          onKeyUp={controls.onKeyUp}
          onMouseMove={started ? controls.reveal : undefined}
          onMouseLeave={controls.hide}
          // The keyboard's focus arriving on the player or one of its buttons brings the controls back (usePlayerControls).
          onFocus={controls.onFocusIn}
          style={stopped ? undefined : ({ "--picture-ratio": ratio } as CSSProperties)}
          className={
            stopped
              ? // The failure panel holds a sentence, a button and a phone link. On a phone the video's box is only
                // about 190px tall, too short for all of that at full size, and squeezing it shrank "Try again" to
                // 26px (measured). So here the player takes its place IN the page and is as tall as it needs to be.
                // The text under it moves down a little; nothing is playing, so nothing is lost. Nothing is clipped
                // here either (no overflow-hidden): if a browser ever failed to grow the box, the phone link would
                // hang below it rather than be cut off.
                "relative flex min-w-0 flex-col rounded-[18px] bg-[#12202a] outline-none"
              : // "picture-area" lets the overlay find the picture inside the box (app/globals.css). This is also what goes
                // full screen, so the clinic's mark and the controls come with it.
                `picture-area absolute inset-0 bg-black outline-none ${PLAYER_BOX_FOCUS}`
          }
        >
          <video
            ref={video}
            // Nothing to play until the box is ticked: the page's HTML has a still at most. After the tick, a plain file
            // goes on here and the browser starts fetching at once (useVideoSource leaves it be); a stream is put on by
            // the hook. The still stays until the first frame replaces it.
            src={source?.kind === "file" ? source.src : undefined}
            poster={stillToShow(poster, source)}
            preload="auto"
            playsInline
            controlsList="nodownload"
            // The element has started taking the video (for hls.js, the moment the library is attached): Play is ready.
            onLoadStart={() => setAttached(true)}
            onPlay={onPlay}
            onPlaying={onPlaying}
            onWaiting={onWaiting}
            onCanPlay={doneWaiting}
            onPause={doneWaiting}
            onLoadedMetadata={onLoadedMetadata}
            onError={fail}
            aria-label={title}
            // When it has failed, the panel below says so in our words. Without this a screen reader also reads
            // the browser's own "Unable to play media" from the video underneath, the same news twice.
            aria-hidden={stopped || undefined}
            className={`absolute inset-0 h-full w-full object-contain ${stopped ? "invisible" : ""}`}
          />

          {/* The clinic's mark from before the first play on, and, once the video has started, our controls. */}
          {!stopped && (
            <PlayerOverlay
              controls={controls}
              title={title}
              clinicName={clinicName}
              logoUrl={logoUrl}
              senderName={senderName}
              placeholder={placeholder}
              showControls={started}
              slow={slow}
              loading={started && loading}
              captions={captions}
            />
          )}

          {!started && !stopped && (
            // The keyboard focus ring is drawn just inside the edge, because the
            // rounded card clips anything drawn outside it.
            // One plain white circle with the triangle, in the middle of the picture, and no words on screen (Evan,
            // 2026-11-17: "just the circle with the triangle"). Small enough to sit clear of the clinic's mark on a phone's
            // 184px-tall picture. Visibly not ready until the box is ticked and the video has arrived: the circle is dimmed
            // and the triangle grey. What to do is still said, to a screen reader only (the hidden line under it), and the
            // box above says "Tick" on screen. Not `disabled`, so a tap still does something useful: it takes the patient
            // to the box.
            <button
              ref={playButton}
              type="button"
              onClick={play}
              aria-label={`Play ${title}`}
              aria-disabled={ready ? undefined : true}
              aria-describedby={ready ? undefined : `${tickId}-why`}
              className="group absolute inset-0 z-20 flex items-center justify-center focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-[-4px] focus-visible:outline-white focus-visible:shadow-[inset_0_0_0_7px_#12202a]"
            >
              <span
                data-play-circle=""
                className={`flex h-[60px] w-[60px] items-center justify-center rounded-full bg-white shadow-[0_8px_28px_rgba(0,0,0,.38)] @xl:h-[72px] @xl:w-[72px] ${
                  ready ? "text-[#1e5668]" : "text-[#52616a] opacity-75"
                }`}
              >
                {/* Ticked and the video is on its way: a turning ring in place of the triangle (the hidden line says why). */}
                {ticked && !ready && !acceptTrouble ? (
                  <Spinner tone="dark" className="h-8 w-8 @xl:h-9 @xl:w-9" />
                ) : (
                  <PlayIcon className="ml-1 h-7 w-7 @xl:h-8 @xl:w-8" />
                )}
              </span>
              <span id={`${tickId}-why`} className="sr-only">
                {ready ? "Tap to play" : !ticked ? "Tick the box above to play" : acceptTrouble ? "Tap Try again above" : "Getting the video ready"}
              </span>
            </button>
          )}

          {stopped && (
            <>
              {/* No picture while the video will not load: the clinic's mark is a row of its own above the panel. */}
              <div className="px-3 pt-3">
                <ClinicMark logoUrl={logoUrl} name={clinicName} senderName={senderName} />
              </div>
              {/* Calm, like the expired page: no red, and never the word "error". Announced to a screen reader when it appears.
                  It is part of the page's flow (not laid over the video's box), so it is as tall as its words and buttons
                  need, and "shrink-0" on the two controls means they keep their full 48px whatever else happens.
                  The same panel says, in the expired page's words, that the link's time ran out while the page was open;
                  there is no Try again then, because nothing is renewed once access has ended. */}
              <div className="relative flex flex-1 flex-col items-center justify-center gap-3 px-5 py-6 text-center">
                <p ref={stoppedHeading} tabIndex={-1} className="text-[18px] leading-[1.35] font-semibold text-white outline-none">
                  {unavailable ? "This video isn't available right now." : ended ? "This link has expired." : "The video did not load."}
                </p>
                <p className="max-w-[30ch] text-[16px] leading-[1.45] text-[#e3e7eb]">
                  {unavailable
                    ? `Please ask ${clinicName} about it.`
                    : ended
                      ? `Links stay open for a set time. ${clinicName} can send you a fresh one whenever you need it.`
                      : "Check your connection, then try again."}
                </p>
                {!ended && !unavailable && (
                  <button
                    ref={retryButton}
                    type="button"
                    onClick={retry}
                    className="mt-1 flex h-12 shrink-0 items-center rounded-full bg-white px-7 text-[16px] font-semibold text-[#1e5668] focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white"
                  >
                    Try again
                  </button>
                )}
                {/* A tap-to-call link on a phone; on a computer, where it would do nothing useful, the number as plain words (see CallButton). */}
                {call && (
                  <>
                    <a
                      href={call.href}
                      className="flex min-h-12 shrink-0 items-center gap-2 rounded-full px-4 text-[16px] font-medium text-white underline underline-offset-4 focus-visible:outline-solid focus-visible:outline-[3px] focus-visible:outline-white computer:hidden"
                    >
                      <PhoneIcon className="h-5 w-5 shrink-0" />
                      {ended || unavailable ? "Call" : "Still stuck? Call"} {call.label}
                    </a>
                    <CallNumber call={call} className="min-h-12 shrink-0 px-4 text-[16px] text-white" />
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* The player's one status region for a screen reader (see player-announcement.ts): always on the page, outside the
          player (so nothing that hides the player hides it), and only its words change. Polite: it waits for the reader
          to finish what it is saying. Said once, in words: the first wait after Play; later waits are drawn only. */}
      <p role="status" className="sr-only" data-player-status="">
        {playerAnnouncement({ ticked, ready, started, loading, everPlayed, failed, ended, unavailable, acceptTrouble, clinicName })}
      </p>
    </div>
  );
}
