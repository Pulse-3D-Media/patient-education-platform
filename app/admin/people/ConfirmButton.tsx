"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, useTransition, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { SECONDARY_BUTTON } from "@/components/ui/styles";
import type { ActionResult } from "./actions";

/**
 * A button that opens an "Are you sure?" popup, and only runs its action when
 * Yes is pressed. The same popup as "Cancel link" on the Shared links page:
 * No, the dark backdrop and Escape all close it and change nothing, and focus
 * lands on No when it opens, so a stray Enter cannot do anything by accident.
 * For the keyboard, the same as the dashboard's popup (app/pulse/ConfirmPopup.tsx):
 * Tab stays inside the popup while it is open, and when it closes, by any way,
 * focus goes back to what opened it (the button, or the Admin switch).
 *
 * The action runs on the server. A failure keeps the popup open with the
 * server's sentence and a way to try again; success closes it (the page
 * refreshes itself from the server).
 */
export function ConfirmButton({
  label,
  title,
  body,
  yes,
  danger = false,
  action,
  onDone,
}: {
  label: string;
  title: string;
  body: ReactNode;
  yes: string;
  danger?: boolean;
  action: () => Promise<ActionResult>;
  onDone?: (result: ActionResult) => void;
}) {
  const [open, setOpen] = useState(false);
  // A new key each time it opens, so the popup starts without an old sentence in it.
  const [opened, setOpened] = useState(0);

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpened((count) => count + 1);
          setOpen(true);
        }}
        className={danger ? `${SECONDARY_BUTTON} hover:border-danger-line hover:text-danger` : SECONDARY_BUTTON}
      >
        {label}
      </button>
      {open && <ConfirmDialog key={opened} title={title} body={body} yes={yes} danger={danger} action={action} onClose={() => setOpen(false)} onDone={onDone} />}
    </>
  );
}

/**
 * The "Are you sure?" popup on its own, for a control that is not a button
 * (the Admin switch asks with it before someone turns off their own admin).
 * Drawn while open; No, the backdrop and Escape call onClose and change
 * nothing; Yes runs the action, and success calls onDone and then onClose.
 */
export function ConfirmDialog({
  title,
  body,
  yes,
  danger = false,
  action,
  onClose,
  onDone,
}: {
  title: string;
  body: ReactNode;
  yes: string;
  danger?: boolean;
  action: () => Promise<ActionResult>;
  onClose: () => void;
  onDone?: (result: ActionResult) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const noButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const bodyId = useId();

  // Escape closes it; an effect event, so the popup is set up once while it is open, whatever the page around it does.
  const closeOnEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Escape") onClose();
  });
  useEffect(() => {
    // What had the focus when the popup opened (the button that opened it), to hand the focus back to on close.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const box = panel.current;
    noButton.current?.focus();
    window.addEventListener("keydown", closeOnEscape);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      document.body.style.overflow = "";
      // Back to the opener, unless the person has already put the focus somewhere else on the page.
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body || box?.contains(now))) opener.focus();
    };
  }, []);

  // Tab and Shift+Tab go round the popup's own buttons and never out behind it.
  function keepFocusInside(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !panel.current) return;
    const stops = Array.from(panel.current.querySelectorAll<HTMLElement>("button:not([disabled])"));
    if (stops.length === 0) {
      // Both buttons are disabled while the server works: keep the focus where it is rather than let it leave.
      event.preventDefault();
      return;
    }
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function confirm() {
    setError(null);
    startTransition(async () => {
      let result: ActionResult;
      try {
        result = await action();
      } catch {
        // A lost connection: a plain sentence and the same Yes to try again, never an exception on screen.
        result = { error: "We could not confirm the change. Check the connection, then try again." };
      }
      if (result.error) setError(result.error);
      else {
        onDone?.(result);
        onClose();
      }
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-5" onClick={(e) => e.target === e.currentTarget && !pending && onClose()}>
      <div
        ref={panel}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={bodyId}
        onKeyDown={keepFocusInside}
        className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-panel sm:p-8"
      >
        <h2 id={headingId} className="text-xl font-semibold">
          {title}
        </h2>
        <div id={bodyId} className="mt-4 text-base leading-relaxed text-ink-soft">
          {body}
        </div>

        {error && (
          <p role="alert" className="mt-4 text-sm text-problem">
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button
            ref={noButton}
            type="button"
            onClick={onClose}
            disabled={pending}
            className="inline-flex h-11 items-center rounded-lg border border-line-strong px-5 text-base font-medium text-ink-soft transition hover:border-brand hover:text-ink disabled:opacity-60"
          >
            No
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={pending}
            className={`inline-flex h-11 items-center rounded-lg px-5 text-base font-medium transition disabled:cursor-wait disabled:opacity-60 ${
              danger ? "bg-danger-fill text-white hover:bg-danger-fill-hover" : "bg-brand text-on-brand hover:bg-brand-hover"
            }`}
          >
            {pending ? "Saving..." : yes}
          </button>
        </div>
      </div>
    </div>
  );
}
