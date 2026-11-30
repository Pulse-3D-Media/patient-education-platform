"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CopyIcon, MailIcon, MessageIcon, ShareIcon } from "./icons";
import {
  copyMessage,
  mailtoHref,
  messageNotice,
  sendWaysFor,
  shareMessage,
  smsHref,
  type SendWays,
} from "@/lib/patient-message";

/**
 * The one row of actions under a new patient link, used in two places: the
 * library's Send panel and the Temporary patient link tab on Shared links
 * (Evan, 2026-11-30, after his walkthrough of the review-fixes preview).
 * In this order:
 *
 *   1. Copy link: the bare address.
 *   2. Copy link with message: the ready-made message with the link in it.
 *   3. Share message: the device's own share sheet with the message. Where
 *      the device has no share sheet, Text message (touch-first devices
 *      only) and Email take its place, opening the device's own app.
 *
 * Under them, the message itself, so staff can read what will be copied or
 * shared. The words and the rules are in lib/patient-message.ts.
 *
 * Everything happens on the device. The clipboard, the share sheet and the
 * device's own texting or email app are asked directly; nothing is sent to
 * our server, nothing is counted, and there is no box for a patient's name,
 * number or email (rule 2). A text or an email opens with NO recipient: the
 * person sending picks the patient in their own app.
 *
 * WHEN SOMETHING GOES WRONG: a refused clipboard or a share sheet that will
 * not open says so in one sentence and selects the message (or, for Copy
 * link, the link is on screen above) to copy by hand. A share sheet the
 * person closes does nothing at all.
 *
 * `buttonClass`, `firstClass` (Copy link's look, when it should stand out)
 * and `doneClass` let each page keep its own button look; all must be at
 * least 44px tall.
 */
export function PatientMessageButtons({
  link,
  message,
  buttonClass,
  firstClass,
  doneClass,
}: {
  link: string;
  message: string;
  buttonClass: string;
  firstClass?: string;
  doneClass: string;
}) {
  // What this device can do. Asked of the browser, never guessed from the screen width; "none" while drawn on the server.
  const ways = useSyncExternalStore(subscribeNever, readSendWays, () => "none" as SendWays);
  // Which button says "Copied" for a moment, if any.
  const [copied, setCopied] = useState<"link" | "message" | null>(null);
  // The words after a press, and a count of presses: the count is the key of the span the words sit in, so a second
  // "Message copied." is announced again by a screen reader.
  const [notice, setNotice] = useState({ text: "", press: 0 });
  const shown = useRef<HTMLParagraphElement>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function say(text: string) {
    setNotice((last) => ({ text, press: last.press + 1 }));
  }

  /** Select the message shown under the buttons, ready to copy by hand. */
  function selectMessage() {
    const node = shown.current;
    if (!node) return;
    node.focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function flash(which: "link" | "message") {
    setCopied(which);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 2000);
  }

  async function copyLink() {
    const outcome = await copyMessage(navigator, link);
    say(messageNotice("copy-link", outcome));
    if (outcome === "copied") flash("link");
  }

  async function copyWithMessage() {
    const outcome = await copyMessage(navigator, message);
    say(messageNotice("copy", outcome));
    if (outcome === "copied") flash("message");
    else selectMessage();
  }

  async function share() {
    const outcome = await shareMessage(navigator, message);
    say(messageNotice("share", outcome));
    if (outcome === "refused") selectMessage();
  }

  return (
    <div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void copyLink()} className={copied === "link" ? doneClass : (firstClass ?? buttonClass)}>
          <CopyIcon className="h-5 w-5 shrink-0" />
          {copied === "link" ? "Copied" : "Copy link"}
        </button>
        <button type="button" onClick={() => void copyWithMessage()} className={copied === "message" ? doneClass : buttonClass}>
          <CopyIcon className="h-5 w-5 shrink-0" />
          {copied === "message" ? "Copied" : "Copy link with message"}
        </button>
        {ways === "share" && (
          <button type="button" onClick={() => void share()} className={buttonClass}>
            <ShareIcon className="h-5 w-5 shrink-0" />
            Share message
          </button>
        )}
        {ways === "text-and-email" && (
          // A plain link to the device's own texting app, the message filled in and no number.
          <a href={smsHref(message)} className={buttonClass}>
            <MessageIcon className="h-5 w-5 shrink-0" />
            Text message
          </a>
        )}
        {(ways === "text-and-email" || ways === "email") && (
          <a href={mailtoHref(message)} className={buttonClass}>
            <MailIcon className="h-5 w-5 shrink-0" />
            Email
          </a>
        )}
      </div>
      {/* Always here, so a screen reader hears the words when they arrive. */}
      <p role="status" className="mt-2 text-sm text-ink-soft empty:mt-0">
        {notice.text && <span key={notice.press}>{notice.text}</span>}
      </p>
      {/* The message as it will be copied or shared. Focusable only so it can be selected for copying by hand. */}
      <p
        ref={shown}
        tabIndex={-1}
        aria-label="The message that is copied or shared"
        className="mt-3 break-words rounded-lg border border-line bg-sunken px-4 py-3 text-[15px] leading-relaxed text-ink-soft outline-none focus-visible:ring-2 focus-visible:ring-brand"
      >
        {message}
      </p>
    </div>
  );
}

/** What the device can do never changes while the panel is open, so there is nothing to listen to. */
function subscribeNever() {
  return () => undefined;
}

/** Ask the browser what it can do. The share sheet's own check is called on navigator, where it belongs. */
function readSendWays(): SendWays {
  const nav = navigator as Navigator & { canShare?: (data: { text?: string }) => boolean };
  return sendWaysFor({
    share: nav.share,
    canShare: typeof nav.canShare === "function" ? (data) => nav.canShare!(data) : undefined,
    touchFirst: typeof window.matchMedia === "function" && window.matchMedia("(hover: none) and (pointer: coarse)").matches,
  });
}
