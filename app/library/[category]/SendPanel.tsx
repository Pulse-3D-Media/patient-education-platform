"use client";

import { useRef, useState } from "react";
import { useModalFocus } from "@/components/ui/useModalFocus";
import { CloseIcon } from "@/components/ui/icons";
import { SenderNameForm } from "@/components/ui/SenderNameForm";
import { PatientMessageButtons } from "@/components/ui/PatientMessageButtons";
import { SECONDARY_BUTTON } from "@/components/ui/styles";
import { patientMessage } from "@/lib/patient-message";
import { askOfficeAction, setMyPatientNameAction, type SendResult } from "./actions";

/** Copy link, Copy link with message, Share message (or Text message and Email): 48px tall, for a thumb on a tablet held in one hand. */
const MESSAGE_BUTTON =
  "inline-flex min-h-12 shrink-0 items-center gap-2 rounded-lg border border-line-strong px-4 text-base font-medium text-ink transition hover:border-brand hover:bg-wash active:scale-[0.97]";
const MESSAGE_BUTTON_DONE = "inline-flex min-h-12 shrink-0 items-center gap-2 rounded-lg border border-transparent bg-brand/20 px-4 text-base font-medium text-brand-bright";

/**
 * The panel that opens when a surgeon taps Send on a procedure card.
 *
 * It floats over the library (the grid stays underneath, nothing navigates
 * away) and shows the new patient link, a QR code big enough for a patient
 * to scan straight off the tablet screen, and one row of actions: Copy link,
 * Copy link with message and Share message, with the message shown under
 * them (Evan, 2026-11-30; PatientMessageButtons, shared with Shared links).
 *
 * It opens the instant Send is tapped, in a "Creating link..." state, and
 * fills in when the server answers. That keeps the tap feeling immediate
 * even on slow clinic Wi-Fi. If the server says no, the message is shown
 * with a Try again button.
 *
 * On phones it slides up as a sheet from the bottom; on tablets and up it
 * sits in the middle of the screen.
 */
export function SendPanel({
  videoId,
  title,
  placeholder = false,
  result,
  clinicName,
  onRetry,
  onClose,
}: {
  /** Which video, for "Ask the office to send it". */
  videoId: string;
  title: string;
  placeholder?: boolean;
  /** The clinic's name, for the ready-made message when the link names only the clinic. */
  clinicName: string;
  /** null while the link is still being created. */
  result: SendResult | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(panel, true);

  return (
    <div
      ref={panel}
      className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-scrim pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:items-center sm:p-6"
      // A tap on the dark backdrop (not on the panel itself) closes it.
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="send-panel-title"
        className="w-full max-w-2xl rounded-t-3xl border border-line bg-surface p-6 shadow-panel outline-none sm:rounded-2xl sm:p-8"
      >
        {placeholder && <p role="note" className="mb-4 text-base text-warn-bright">Placeholder animation. This plays a sample, not this procedure.</p>}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium uppercase tracking-wider text-ink-muted">Send to a patient</p>
            <h2 id="send-panel-title" className="mt-1 text-2xl font-semibold leading-tight">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-ink-soft transition hover:bg-wash hover:text-ink"
          >
            <CloseIcon className="h-5 w-5" />
          </button>
        </div>

        {result === null ? (
          <Creating />
        ) : result.ok ? (
          <Ready
            link={result.link}
            qrImage={result.qrImage}
            unclaimedUntil={result.unclaimedUntil}
            daysAfterFirstPlay={result.daysAfterFirstPlay}
            senderName={result.senderName}
            clinicName={clinicName}
            onRemake={onRetry}
          />
        ) : (
          <Failed error={result.error} onRetry={onRetry} />
        )}

        {result?.ok && <AskOffice videoId={videoId} />}

        <div className="mt-8 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-12 items-center rounded-lg bg-brand px-6 text-base font-medium text-on-brand transition hover:bg-brand-hover"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * What a new link will do, in one line for the surgeon: the same numbers
 * createShare copied onto it. Shared with the "Show QR on screen" panel.
 */
export function linkTermsSentence(daysAfterFirstPlay: number, unclaimedUntil: string): string {
  // With the year, because a link made in the autumn runs into the next one.
  const until = new Date(unclaimedUntil).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return `Once the patient plays it, it works for ${daysAfterFirstPlay} ${daysAfterFirstPlay === 1 ? "day" : "days"}. If nobody plays it, it stops on ${until}.`;
}

/** Shown while the server is making the link: usually well under a second. */
export function Creating() {
  return (
    <div className="mt-8 flex flex-col items-center gap-4 py-10" role="status" aria-live="polite">
      <span
        aria-hidden="true"
        className="h-10 w-10 animate-spin rounded-full border-4 border-line-strong border-t-brand-bright"
      />
      <p className="text-lg text-ink-soft">Creating link...</p>
    </div>
  );
}

/** The link, its actions and the QR code, side by side on wide screens. */
function Ready({
  link,
  qrImage,
  unclaimedUntil,
  daysAfterFirstPlay,
  senderName,
  clinicName,
  onRemake,
}: {
  link: string;
  qrImage: string;
  unclaimedUntil: string;
  daysAfterFirstPlay: number;
  senderName: string | null;
  clinicName: string;
  /** Make the link again, after the surgeon has changed their name. */
  onRemake: () => void;
}) {
  return (
    <div className="mt-6 flex flex-col items-center gap-6 sm:flex-row sm:items-start">
      {/* White box behind the QR code: phone cameras read dark modules on white best. */}
      <div className="shrink-0 rounded-2xl bg-white p-4">
        {/* eslint-disable-next-line @next/next/no-img-element -- a drawn QR code, not a photo to resize */}
        <img src={qrImage} alt={`QR code that opens ${link}`} className="h-52 w-52 sm:h-56 sm:w-56" />
      </div>

      <div className="min-w-0 w-full flex-1">
        {/* break-all lets the address wrap anywhere instead of widening the panel */}
        <p
          className="break-all rounded-lg border border-brand/50 bg-brand/10 px-4 py-3 text-base text-ink"
          aria-label="Patient link"
        >
          {link}
        </p>

        {/* Copy link, Copy link with message, Share message, and the message under them.
            Made here in the browser from what the panel already has; nothing about it goes to the server (lib/patient-message.ts). */}
        <div className="mt-3">
          <PatientMessageButtons link={link} message={patientMessage({ link, senderName, clinicName })} buttonClass={MESSAGE_BUTTON} doneClass={MESSAGE_BUTTON_DONE} />
        </div>

        {/* The same numbers createShare copied onto this link, so this says what the link will actually do. */}
        <p className="mt-5 text-sm text-ink-muted">{linkTermsSentence(daysAfterFirstPlay, unclaimedUntil)}</p>

        <SentAs senderName={senderName} onRemake={onRemake} />
      </div>
    </div>
  );
}

/**
 * "Sent as Dr. Jane Smith, DO · Change": the name on this link, and the
 * surgeon's own way to change it for the links they send. Change opens the
 * same name and credential editor an office admin has on People. The server
 * changes only the signed-in person's own name (setMyPatientNameAction).
 *
 * This link was already made, with the name it shows, and keeps it. After a
 * change the panel says so and offers to make the link again with the new
 * name. The first link is left as it is: nothing on the clinic side cancels
 * a link, and an unsent link reaches nobody.
 */
function SentAs({ senderName, onRemake }: { senderName: string | null; onRemake: () => void }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  if (editing) {
    return (
      <div className="mt-4 rounded-xl border border-line bg-sunken px-4 py-3">
        <SenderNameForm
          idPrefix="my-name"
          current={senderName}
          heading="Your name as patients see it on the links you send"
          onSave={(choice) => setMyPatientNameAction(choice)}
          onSaved={(message) => {
            setSaved(message ?? "Saved.");
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className="mt-4 text-sm">
      <p className="text-ink-soft">
        {senderName ? (
          <>
            Sent as <span className="font-medium text-ink">{senderName}</span>
          </>
        ) : (
          <>This link names only your clinic, because you have no name for patients yet.</>
        )}{" "}
        <button
          type="button"
          onClick={() => {
            setSaved(null);
            setEditing(true);
          }}
          aria-label="Change the name patients see on links you send"
          className="ml-1 inline-flex min-h-11 items-center font-medium text-brand-bright underline underline-offset-2 hover:text-ink"
        >
          Change
        </button>
      </p>
      {saved && (
        <div role="status" className="mt-2">
          <p className="text-ink-soft">{saved} This link was made before the change and keeps the old name.</p>
          <button type="button" onClick={onRemake} className={`${SECONDARY_BUTTON} mt-2`}>
            Make this link again with the new name
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * "Ask the office to send it": for when the office, not the surgeon, has
 * the patient's number or email. One tap records a request for the office
 * (askOfficeAction); it makes no link and sends nothing about the patient.
 * The office sees it on its overview and gets an email. A second tap while
 * the first is on its way is ignored here, and the server treats a repeat
 * within a few seconds as the same request.
 */
function AskOffice({ videoId }: { videoId: string }) {
  const [state, setState] = useState<"idle" | "asking" | { done: string } | { error: string }>("idle");
  const busy = useRef(false);

  async function ask() {
    if (busy.current) return;
    busy.current = true;
    setState("asking");
    try {
      const result = await askOfficeAction(videoId);
      setState(result.ok ? { done: result.message } : { error: result.error });
    } catch {
      setState({ error: "We could not reach the server. Check the connection, then try again." });
    } finally {
      busy.current = false;
    }
  }

  if (typeof state === "object" && "done" in state) {
    return (
      <p role="status" className="mt-6 rounded-xl border border-brand/50 bg-brand/15 px-4 py-3 text-base text-ink">
        {state.done}
      </p>
    );
  }
  return (
    <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-line pt-5">
      <button
        type="button"
        onClick={ask}
        disabled={state === "asking"}
        className="inline-flex min-h-12 items-center rounded-lg border border-line-strong px-5 text-base font-medium text-ink transition hover:border-brand hover:bg-wash disabled:opacity-60"
      >
        {state === "asking" ? "Asking..." : "Ask the office to send it"}
      </button>
      {typeof state === "object" && "error" in state && (
        <p role="alert" className="text-base text-problem">
          {state.error}
        </p>
      )}
    </div>
  );
}

/** The server could not make the link. Plain message, one button. */
export function Failed({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="mt-8 py-6 text-center" role="alert">
      <p className="text-lg text-problem">{error}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-5 inline-flex h-12 items-center rounded-lg border border-line-strong px-6 text-base font-medium text-ink-soft transition hover:border-brand hover:text-ink"
      >
        Try again
      </button>
    </div>
  );
}
