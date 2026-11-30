"use client";

import { useRef, useState, useTransition } from "react";
import { CopyButton } from "@/components/ui/CopyButton";
import { PatientPhonePreview } from "@/components/ui/PatientPhonePreview";
import { INPUT, LABEL } from "@/components/ui/styles";
import { SAVE_NOT_CONFIRMED, safeSave } from "@/lib/form-save";
import { finishTestStepAction, makeTestLinkAction } from "../actions";
import { SETUP_PRIMARY, StepProblem } from "../SetupButtons";
import { StepBody, StepHeading } from "../SetupFrame";
import type { PreviewFacts } from "../setup-view";
import { finishMakesCodeFirst } from "@/lib/setup";

/**
 * Step 4's form: a procedure to pick, "Generate QR code", and the link it
 * made, as a QR code to scan, its address and Copy. The box above it says
 * "Test link", so nobody takes it for a patient's.
 *
 * FINISH (Evan, 2026-11-30): with a procedure picked and no code made yet,
 * the first press of Finish makes the code and shows it, rather than leaving
 * the page before the admin has seen it; the next press of Finish ends setup.
 * With nothing to pick (no procedure, or a reason no link can be made), Finish
 * ends setup at once, as before. "Finish later" in the top bar still leaves
 * without making one. A press while a code is being made does nothing, and
 * once a code is on screen Finish never makes another, so a double press
 * makes one link at most.
 */
export function TestStepForm({
  procedures,
  blocked,
  preview,
  welcomeBack,
}: {
  /** Each with its still, or null when it has none (the picture then shows the still the other steps show). */
  procedures: { id: string; title: string; posterUrl: string | null }[];
  /** Why no link can be made here right now, or null. */
  blocked: string | null;
  preview: PreviewFacts;
  welcomeBack: boolean;
}) {
  const [videoId, setVideoId] = useState(procedures[0]?.id ?? "");
  const [made, setMade] = useState<{ url: string; qr: string; title: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Set the moment a press starts, before React has redrawn the disabled button, so a fast double press does one thing.
  const busy = useRef(false);
  const picked = procedures.find((procedure) => procedure.id === videoId);
  const title = picked?.title ?? preview.title;
  // The picture follows the procedure picked: its own still, else the one the other steps show (Evan, 2026-11-20).
  const posterUrl = picked?.posterUrl ?? preview.posterUrl;

  function generate() {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    start(async () => {
      // A lost connection or a server fault becomes the plain sentence, never an error page.
      const answer = await makeTestLinkAction(videoId).catch(() => null);
      if (answer?.ok) setMade({ url: answer.url, qr: answer.qr, title });
      else setError(answer?.error ?? SAVE_NOT_CONFIRMED);
      busy.current = false;
    });
  }

  function finish() {
    if (busy.current) return;
    // A procedure is picked and no code made yet: make it and show it first (see the top of this file).
    if (finishMakesCodeFirst({ blocked, videoId, made: made !== null })) {
      generate();
      return;
    }
    busy.current = true;
    setError(null);
    start(async () => {
      const outcome = await safeSave(() => finishTestStepAction());
      if (outcome?.error) setError(outcome.error);
      busy.current = false;
    });
  }

  return (
    <StepBody
      step="test"
      welcomeBack={welcomeBack}
      preview={<PatientPhonePreview {...preview} title={made?.title ?? title} posterUrl={posterUrl} />}
      actions={
        <button type="button" onClick={finish} disabled={pending} className={SETUP_PRIMARY}>
          Finish
        </button>
      }
    >
      <StepHeading sub="This is exactly what patients see.">Make a test link and try it</StepHeading>

      {blocked ? (
        <StepProblem message={blocked} />
      ) : (
        <div className="mt-8">
          <label htmlFor="setup-procedure" className={`${LABEL} text-[15px] font-semibold text-ink`}>
            Procedure
          </label>
          <div className="flex flex-col gap-3 sm:flex-row">
            <select id="setup-procedure" value={videoId} onChange={(event) => setVideoId(event.target.value)} className={`${INPUT} h-12 text-base sm:flex-1`}>
              {procedures.map((procedure) => (
                <option key={procedure.id} value={procedure.id}>
                  {procedure.title}
                </option>
              ))}
            </select>
            <button type="button" onClick={generate} disabled={pending || !videoId} className={SETUP_PRIMARY}>
              {pending ? "Making..." : "Generate QR code"}
            </button>
          </div>
        </div>
      )}

      {made && (
        <>
          <div className="mt-6 flex flex-col items-start gap-5 rounded-2xl border border-line bg-surface p-5 sm:flex-row sm:items-center">
            {/* The QR code is drawn on the server from the link alone (lib/qr.ts), never from anything typed. */}
            <div aria-hidden="true" className="h-[120px] w-[120px] shrink-0 bg-white [&_svg]:h-full [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: made.qr }} />
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-semibold text-ink-soft">
                <span aria-hidden="true" className="h-2 w-2 rounded-sm bg-warn" />
                Test link · {made.title}
              </p>
              <p className="mt-1 break-all text-[17px] font-semibold text-ink">{made.url.replace(/^https?:\/\//, "")}</p>
              <div className="mt-3">
                <CopyButton text={made.url} />
              </div>
            </div>
          </div>
          <p role="status" className="mt-2 text-sm text-ink-soft">
            Scan the code with your phone, then press Finish.
          </p>
        </>
      )}

      <StepProblem message={error} />
    </StepBody>
  );
}
