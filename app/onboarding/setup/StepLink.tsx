"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { usePageFade } from "@/components/ui/motion";
import { SETUP_PRIMARY, SETUP_SECONDARY } from "./SetupButtons";

/**
 * Moving between setup steps without losing what was typed by accident
 * (Evan, 2026-11-20: the steps in the list on the left are links).
 *
 * A step's boxes are only saved by its own Continue (or Finish). So once
 * something has been typed into a box on this step, a step link (the list on
 * the left, or Back) first asks, in the app's own small dialog (Evan,
 * 2026-11-30, replacing the browser's confirm pop-up): "What you typed on
 * this step is not saved. Leave it anyway?", with "Leave without saving"
 * and "Stay". Stay (or Escape) keeps everything in the boxes and puts the
 * keyboard back on the link. Nothing typed: the link just goes.
 *
 * Closing the tab or reloading can only ever get the browser's own prompt,
 * and this does not ask for one: that is left as it was.
 *
 * Choosing from a list (the test link's procedure) does not count: nothing
 * is lost by leaving it. A file chosen for the logo, or a colour, does count.
 *
 * Navigation only. Which steps may be opened is decided on the server
 * (stepIsOpen() in lib/setup.ts, asked again by every step's page).
 */

/** Whether something was typed on the step on screen and not saved yet. One step is on screen at a time. */
let typedOnThisStep = false;

/** The question before a step link leaves typed words behind. */
export const LEAVE_UNSAVED = "What you typed on this step is not saved. Leave it anyway?";

/** Boxes that hold something typed or chosen from the computer; a list (select) does not. */
function holdsTyping(target: EventTarget | null): boolean {
  if (typeof HTMLTextAreaElement !== "undefined" && target instanceof HTMLTextAreaElement) return true;
  if (typeof HTMLInputElement === "undefined" || !(target instanceof HTMLInputElement)) return false;
  return !["checkbox", "radio", "button", "submit", "hidden"].includes(target.type);
}

function noticeTyping(target: EventTarget | null) {
  if (holdsTyping(target)) typedOnThisStep = true;
}

/**
 * A save on this step went through without leaving the page (the team step
 * sends its invitations and stays when one address was refused): what was
 * typed is saved, so a step link no longer asks. Typing again asks again.
 */
export function markStepSaved() {
  typedOnThisStep = false;
}

/** Whether a step link would ask before leaving. For the tests. */
export function hasUnsavedTyping(): boolean {
  return typedOnThisStep;
}

/** Wraps a step's page and notices typing in it. A new step (a new address) starts with nothing typed. */
export function StepTypingWatch({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  useEffect(() => {
    typedOnThisStep = false;
  }, [pathname]);
  // The step itself fades in briefly after Back, Continue or the step list (components/ui/motion.ts).
  // This wrapper draws no box of its own, so the fade goes on the step's <main>, the box around it in SetupFrame.
  const watch = useRef<HTMLDivElement>(null);
  const step = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    step.current = watch.current?.parentElement ?? null;
  });
  usePageFade(step);
  return (
    <div ref={watch} className="contents" onInput={(event) => noticeTyping(event.target)} onChange={(event) => noticeTyping(event.target)}>
      {children}
    </div>
  );
}

/**
 * A link to another setup step that asks first when something typed here would be left behind.
 *
 * The question is a native <dialog> opened with showModal(), like the welcome dialog (app/library/WelcomeDialog.tsx):
 * the browser keeps the keyboard inside it, Escape closes it, and the focus goes back to the link when it closes.
 * "Stay" has the focus first, so an Enter pressed by habit never throws the typing away.
 */
export function StepLink({ href, className, ariaLabel, children }: { href: string; className?: string; ariaLabel?: string; children: ReactNode }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  // Each link has its own dialog (Back and the step list can point at the same step), so each heading has its own id.
  const titleId = useId();

  const leave = () => {
    typedOnThisStep = false;
    dialog.current?.close();
    router.push(href);
  };

  return (
    <>
      <Link
        href={href}
        aria-label={ariaLabel}
        className={className}
        onClick={(event) => {
          if (!typedOnThisStep) return;
          event.preventDefault();
          dialog.current?.showModal();
        }}
      >
        {children}
      </Link>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        className="m-auto w-[calc(100%-2rem)] max-w-[440px] rounded-2xl border border-line bg-surface p-6 text-ink-soft shadow-lift backdrop:bg-black/40"
      >
        <h2 id={titleId} className="text-lg font-semibold text-ink">
          {LEAVE_UNSAVED}
        </h2>
        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button type="button" onClick={leave} className={SETUP_SECONDARY}>
            Leave without saving
          </button>
          {/* autoFocus inside a dialog is where showModal() puts the keyboard. */}
          <button type="button" autoFocus onClick={() => dialog.current?.close()} className={SETUP_PRIMARY}>
            Stay
          </button>
        </div>
      </dialog>
    </>
  );
}
