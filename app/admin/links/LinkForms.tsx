"use client";

import { useReducer, useRef, useState, type FormEvent } from "react";
import { PrinterIcon } from "@/components/ui/icons";
import { PatientMessageButtons } from "@/components/ui/PatientMessageButtons";
import { patientMessage } from "@/lib/patient-message";
import { INPUT, LABEL } from "@/components/ui/styles";
import type { Sender } from "@/lib/sender-name";
import { watchLink } from "@/lib/share-link";
import { ConfirmButton } from "../people/ConfirmButton";
import { QR_LABEL_MAX, readQrLabel } from "@/lib/qr-label";
import { emptyForm, formStep, forLine, type FormState } from "./form-state";
import { createLinkAction, createQrCodeAction, renameQrCodeAction, replaceQrCodeAction, retireQrCodeAction } from "./actions";

/**
 * The forms and buttons on Shared links (/admin/links), from the approved
 * design (screen 09):
 *
 *   - NewLinkForm: "New patient link". Pick a procedure and the doctor it is
 *     from, press Create link, and the new link appears with its QR code and
 *     Copy link, Copy link with message and Share message, with the message
 *     under them (Evan, 2026-11-30: printing and downloading are for a
 *     permanent printed code only, so a temporary link has neither).
 *   - NewCodeForm: "New printed code". The same two picks and an optional
 *     name for where the code goes (Evan, 2026-11-30), then Make printed
 *     code: the permanent code for that procedure from that doctor (or the
 *     one already live for them), with Print and Download.
 *   - CodeNameForm: change or clear one printed code's name.
 *   - CodeActions: Print, Download, Replace and Retire on one printed code.
 *
 * A printed code's name is the office's own, staff side only: it never
 * reaches the patient's page, the printed sheet, the QR picture or a link
 * (lib/qr-label.ts).
 *
 * EVERY LINK IS FROM A DOCTOR, CHOSEN FOR THAT LINK, NOTHING PICKED IN
 * ADVANCE (decided by Evan on 2026-09-25; the mock-up drew a doctor already
 * chosen, and this rule wins). The dropdown lists the people holding a seat;
 * the server checks the choice again when the link is made (lib/senders.ts
 * and createShare), so the dropdown is a courtesy, not the check.
 *
 * WHEN SOMETHING GOES WRONG the picks stay as they were, a plain sentence
 * says what happened, and pressing the button again tries again. Each press
 * of Create link makes a new link; one that is never sent stops on its own.
 *
 * Client components because the picks, the waiting and the answer are state.
 */

/** One video this clinic may share, as the forms list it. */
export type ProcedureChoice = {
  id: string;
  title: string;
  categoryLabel: string; // "Knee", "Foot & Ankle"
  isPlaceholder: boolean;
};

/** What a link or code can be made from, worked out by the page. `blocked` says why nothing can be made right now, if so. */
type Choices = {
  procedures: ProcedureChoice[];
  senders: Sender[];
  blocked: string | null;
};

const BIG_PRIMARY = "inline-flex h-11 shrink-0 items-center gap-2 rounded-xl bg-brand px-5 text-[15px] font-semibold text-on-brand transition hover:bg-brand-hover disabled:cursor-wait disabled:opacity-60";
const BIG_SECONDARY = "inline-flex h-11 shrink-0 items-center gap-2 rounded-xl border border-line-strong px-4 text-[15px] font-semibold text-ink transition hover:bg-wash";
/** The same button for a moment after a copy worked. */
const BIG_SECONDARY_DONE = "inline-flex h-11 shrink-0 items-center gap-2 rounded-xl border border-transparent bg-brand/20 px-4 text-[15px] font-semibold text-brand-bright";

/**
 * What a doctor is called in the dropdown: their name for the office, and,
 * when patients will see something else, that too, so the admin knows what
 * the patient page will say before choosing.
 */
function doctorLabel(sender: Sender): string {
  if (!sender.patientName) return `${sender.name} (no name set for patients)`;
  if (sender.patientName === sender.name || sender.patientName === `Dr. ${sender.name}`) return sender.patientName;
  return `${sender.name} (patients see: ${sender.patientName})`;
}

/** The procedure and doctor dropdowns, side by side on a computer. Grouped by category, in the order the page gives. */
function Picks({
  idPrefix,
  procedures,
  senders,
  procedure,
  sender,
  onProcedure,
  onSender,
  disabled,
}: {
  idPrefix: string;
  procedures: ProcedureChoice[];
  senders: Sender[];
  procedure: string;
  sender: string;
  onProcedure: (id: string) => void;
  onSender: (id: string) => void;
  disabled: boolean;
}) {
  const groups: { label: string; items: ProcedureChoice[] }[] = [];
  for (const item of procedures) {
    const last = groups[groups.length - 1];
    if (last && last.label === item.categoryLabel) last.items.push(item);
    else groups.push({ label: item.categoryLabel, items: [item] });
  }
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div>
        <label htmlFor={`${idPrefix}-procedure`} className={LABEL}>
          Procedure
        </label>
        <select id={`${idPrefix}-procedure`} value={procedure} onChange={(event) => onProcedure(event.target.value)} disabled={disabled} className={`${INPUT} disabled:opacity-60`}>
          <option value="" disabled>
            Choose a procedure...
          </option>
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                  {item.isPlaceholder ? " (placeholder)" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={`${idPrefix}-from`} className={LABEL}>
          From
        </label>
        <select id={`${idPrefix}-from`} value={sender} onChange={(event) => onSender(event.target.value)} disabled={disabled} className={`${INPUT} disabled:opacity-60`}>
          <option value="" disabled>
            Choose a doctor...
          </option>
          {senders.map((person) => (
            <option key={person.userId} value={person.userId}>
              {doctorLabel(person)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** The link the form just made. */
export type MadeLink = {
  code: string;
  /** The name patients see, used in the ready-made message. Null when the doctor has none set. */
  senderName: string | null;
  /** The doctor as staff know them, for the staff-side line only: the patient name, else the office name. */
  doctorName: string | null;
  title: string;
  isPlaceholder: boolean;
};

/** What staff call the chosen doctor on the result: the name patients see, else their name for the office. */
function doctorNameFor(senders: Sender[], userId: string): string | null {
  const person = senders.find((entry) => entry.userId === userId);
  return person ? (person.patientName ?? person.name) : null;
}

export function NewLinkForm({ procedures, senders, blocked, baseUrl, clinicName }: Choices & { baseUrl: string; clinicName: string }) {
  // The picks, the error and the link just made live together (form-state.ts): changing a pick takes the old link off screen.
  const [state, dispatch] = useReducer(formStep<MadeLink>, undefined, () => emptyForm<MadeLink>() as FormState<MadeLink>);
  const { procedure, sender, error, made } = state;
  const setError = (text: string) => dispatch({ type: "error", error: text });
  const [pending, setPending] = useState(false);
  // Set the moment the button is pressed, before React has redrawn it as disabled, so a double press makes one link.
  const busy = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    if (blocked) return setError(blocked);
    if (!procedure) return setError("Choose a procedure first.");
    if (!sender) return setError("Choose the doctor this link is from.");
    busy.current = true;
    setPending(true);
    dispatch({ type: "sending" });
    try {
      const result = await createLinkAction(procedure, sender);
      if (result.ok) {
        const item = procedures.find((entry) => entry.id === procedure);
        dispatch({
          type: "made",
          made: {
            code: result.code,
            senderName: result.senderName,
            doctorName: result.senderName ?? doctorNameFor(senders, sender),
            title: item?.title ?? "",
            isPlaceholder: item?.isPlaceholder ?? false,
          },
        });
      } else {
        setError(result.error);
      }
    } catch {
      // The request itself failed (the connection dropped). A link may or may not have been made; an unused one stops on its own.
      setError("We could not reach the server. Check the connection, then try again.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-8 max-w-2xl">
      <Picks
        idPrefix="link"
        procedures={procedures}
        senders={senders}
        procedure={procedure}
        sender={sender}
        onProcedure={(id) => dispatch({ type: "procedure", id })}
        onSender={(id) => dispatch({ type: "sender", id })}
        disabled={pending}
      />
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={BIG_PRIMARY}>
          {pending ? "Creating..." : "Create link"}
        </button>
        {error && (
          <p role="alert" className="text-sm text-problem">
            {error}
          </p>
        )}
      </div>
      {made && <LinkReady key={made.code} link={made} baseUrl={baseUrl} clinicName={clinicName} />}
    </form>
  );
}

/**
 * The new link: its QR code, its address, and what can be done with it. Making another link replaces it here; this one keeps working.
 * It names the procedure and the doctor for staff, and goes away the moment either pick changes (form-state.ts).
 */
export function LinkReady({ link, baseUrl, clinicName }: { link: MadeLink; baseUrl: string; clinicName: string }) {
  const address = watchLink(baseUrl, link.code);

  return (
    <div className="mt-6 flex flex-col gap-5 rounded-2xl border border-line bg-surface p-5 sm:flex-row sm:items-center">
      <div className="shrink-0 self-center rounded-lg bg-white p-1.5">
        {/* eslint-disable-next-line @next/next/no-img-element -- a drawn QR code, not a photo to resize */}
        <img src={`/admin/qr/${link.code}`} alt="" width={112} height={112} className="h-28 w-28" />
      </div>
      <div className="min-w-0">
        <p role="status" className="flex items-center gap-2 text-sm font-semibold text-brand-bright">
          <span aria-hidden="true" className="h-2 w-2 rounded-sm bg-brand" />
          Link ready
        </p>
        {/* Staff side only: which procedure and which doctor this link is for. The patient's message below is unchanged. */}
        <p className="mt-1 text-[15px] font-semibold text-ink">For {forLine(link.title, link.doctorName)}</p>
        <p className="mt-1 break-all text-[17px] font-semibold text-ink">{address}</p>
        {link.isPlaceholder && <p className="mt-1 text-sm text-warn">This plays a placeholder animation, not this procedure.</p>}
        {/* Copy link, Copy link with message, Share message, and the message under them: the same row as the library's Send panel.
            Made here in the browser; nothing about it goes to the server, and there is no box for the patient (lib/patient-message.ts).
            No QR on screen, Print or Download QR on a temporary link (Evan, 2026-11-30): those belong to a permanent printed code. */}
        <div className="mt-3">
          <PatientMessageButtons
            link={address}
            message={patientMessage({ link: address, senderName: link.senderName, clinicName })}
            firstClass={BIG_PRIMARY}
            buttonClass={BIG_SECONDARY}
            doneClass={BIG_SECONDARY_DONE}
          />
        </div>
      </div>
    </div>
  );
}

/** The box for a printed code's name: "Name (optional)", with the hint under it. Used when making a code and on a code's detail. */
function NameBox({ id, value, onChange, disabled }: { id: string; value: string; onChange: (text: string) => void; disabled: boolean }) {
  return (
    <div>
      <label htmlFor={id} className={LABEL}>
        Name (optional)
      </label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={QR_LABEL_MAX}
        autoComplete="off"
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        className={`${INPUT} disabled:opacity-60`}
      />
      <p id={`${id}-hint`} className="mt-1 text-sm text-ink-muted">
        Where it will go, for example Front desk pamphlet. Never a patient&apos;s name.
      </p>
    </div>
  );
}

/** The printed code the form just made, or found already live for that doctor, with its name as the server now has it. */
export type MadeCode = { id: string; created: boolean; title: string; doctorName: string | null; label: string | null; namedNow: boolean };

export function NewCodeForm({ procedures, senders, blocked }: Choices) {
  // The same rule as NewLinkForm: changing a pick takes the code just made off screen, so Print never prints the wrong one.
  const [state, dispatch] = useReducer(formStep<MadeCode>, undefined, () => emptyForm<MadeCode>() as FormState<MadeCode>);
  const { procedure, sender, error, made } = state;
  const setError = (text: string) => dispatch({ type: "error", error: text });
  // The optional name for where the code goes (lib/qr-label.ts). Kept as typed when something goes wrong.
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    if (blocked) return setError(blocked);
    if (!procedure) return setError("Choose a procedure first.");
    if (!sender) return setError("Choose the doctor this code is from.");
    // The same check the server makes, so a mistake is said at once; the server checks again.
    const name = readQrLabel(label);
    if ("error" in name) return setError(name.error);
    busy.current = true;
    setPending(true);
    dispatch({ type: "sending" });
    try {
      const result = await createQrCodeAction(procedure, sender, label);
      if (result.ok) {
        dispatch({
          type: "made",
          made: {
            id: result.id,
            created: result.created,
            title: procedures.find((entry) => entry.id === procedure)?.title ?? "",
            doctorName: doctorNameFor(senders, sender),
            label: result.label,
            namedNow: !result.created && name.label !== null,
          },
        });
      } else setError(result.error);
    } catch {
      setError("We could not reach the server. Check the connection, then try again.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-8 max-w-2xl">
      <Picks
        idPrefix="code"
        procedures={procedures}
        senders={senders}
        procedure={procedure}
        sender={sender}
        onProcedure={(id) => dispatch({ type: "procedure", id })}
        onSender={(id) => dispatch({ type: "sender", id })}
        disabled={pending}
      />
      <div className="mt-4 sm:max-w-[calc(50%-0.5rem)]">
        <NameBox id="code-name" value={label} onChange={setLabel} disabled={pending} />
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={BIG_PRIMARY}>
          {pending ? "Making..." : "Make printed code"}
        </button>
        {error && (
          <p role="alert" className="text-sm text-problem">
            {error}
          </p>
        )}
      </div>
      {made && <CodeReady key={made.id} code={made} />}
    </form>
  );
}

/** The printed code just made, or found: its picture, its name or procedure, the doctor, Print and Download. Goes away the moment a pick changes. */
export function CodeReady({ code }: { code: MadeCode }) {
  const made = code;
  return (
    <div className="mt-6 flex flex-col gap-5 rounded-2xl border border-line bg-surface p-5 sm:flex-row sm:items-center">
      <div className="shrink-0 self-center rounded-lg bg-white p-1.5">
        {/* eslint-disable-next-line @next/next/no-img-element -- a drawn QR code, not a photo to resize */}
        <img src={`/admin/qr-codes/${made.id}/image`} alt="" width={112} height={112} className="h-28 w-28" />
      </div>
      <div className="min-w-0">
        <p role="status" className="text-sm font-semibold text-brand-bright">
          {made.created ? "Printed code made" : "This doctor already has a printed code for this procedure"}
          {made.namedNow ? ". It now has the name you typed." : ""}
        </p>
        {/* The office's name first when there is one, with the procedure under it. Staff side only. */}
        <p className="mt-1 break-words text-[17px] font-semibold text-ink">{made.label ?? `For ${forLine(made.title, made.doctorName)}`}</p>
        {made.label && <p className="text-[15px] text-ink-soft">For {forLine(made.title, made.doctorName)}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <a href={`/admin/qr-codes/${made.id}`} target="_blank" rel="noopener" className={BIG_PRIMARY}>
            <PrinterIcon className="h-5 w-5" />
            Print
          </a>
          <a href={`/admin/qr-codes/${made.id}/image`} download className={BIG_SECONDARY}>
            Download QR
          </a>
        </div>
      </div>
    </div>
  );
}

/**
 * The name of one live printed code, on its detail: change it or clear it
 * and press Save name. What was typed stays when the save fails, with a
 * plain sentence; the server checks the name and the code again
 * (renameQrCodeAction). A retired code is never shown here, and the server
 * refuses to rename one.
 */
export function CodeNameForm({ id, label }: { id: string; label: string | null }) {
  const [text, setText] = useState(label ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const busy = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    const name = readQrLabel(text);
    if ("error" in name) {
      setMessage(null);
      return setError(name.error);
    }
    busy.current = true;
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      const result = await renameQrCodeAction(id, text);
      if (result.error) setError(result.error);
      else {
        // Show the name as it was saved (spaces tidied), so the box matches the list.
        setText(name.label ?? "");
        setMessage(result.message ?? "Saved.");
      }
    } catch {
      setError("We could not reach the server. Your entry is still here. Try again.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="max-w-md">
      <NameBox id={`code-name-${id}`} value={text} onChange={setText} disabled={pending} />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={BIG_SECONDARY}>
          {pending ? "Saving..." : "Save name"}
        </button>
        {error && (
          <p role="alert" className="text-sm text-problem">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="text-sm text-ink-soft">
            {message}
          </p>
        )}
      </div>
    </form>
  );
}

/**
 * Print, Download, Replace and Retire on one printed code. Retire and
 * Replace each ask first, because every printed copy of the code stops
 * working at once. Replace is not offered when the code's surgeon no longer
 * holds a seat, since a new code would be in that surgeon's name.
 */
export function CodeActions({ id, title, surgeonName, surgeonSeated }: { id: string; title: string; surgeonName: string | null; surgeonSeated: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      <a href={`/admin/qr-codes/${id}`} target="_blank" rel="noopener" className={BIG_PRIMARY}>
        <PrinterIcon className="h-5 w-5" />
        Print
      </a>
      <a href={`/admin/qr-codes/${id}/image`} download className={BIG_SECONDARY}>
        Download QR
      </a>
      {surgeonSeated && (
        <ConfirmButton
          label="Replace"
          title="Replace this printed code?"
          body={
            <>
              <p>
                A new code is made for {title}
                {surgeonName ? `, from ${surgeonName}` : ""}, and the old one stops working on every copy that was printed or downloaded.
              </p>
              <p className="mt-3">Links it already gave patients keep working. You will need to print the new code.</p>
            </>
          }
          yes="Yes, replace it"
          action={() => replaceQrCodeAction(id)}
        />
      )}
      <ConfirmButton
        label="Retire"
        title="Retire this printed code?"
        body={
          <>
            <p>The code for {title} stops working on every copy that was printed or downloaded. This cannot be undone; you can make a new code instead.</p>
            <p className="mt-3">Links it already gave patients keep working.</p>
          </>
        }
        yes="Yes, retire it"
        danger
        action={() => retireQrCodeAction(id)}
      />
    </div>
  );
}
