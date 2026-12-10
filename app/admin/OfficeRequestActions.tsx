"use client";

import { useRef, useState } from "react";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "@/components/ui/styles";
import { LinkReady, type MadeLink } from "./links/LinkForms";
import { dismissOfficeRequestAction, makeOfficeLinkAction } from "./office-actions";

/**
 * The two buttons under a surgeon's request on the overview: Make the link,
 * and Dismiss. After Make the link, the new link shows here with the same
 * Copy link, Copy link with message and Share message as Shared links, and
 * the request leaves the list (the overview keeps this detail on screen
 * until the admin chooses something else, SplitView's keepGone). A press
 * while one is on its way is ignored here; the server makes one link even
 * if two admins press at once.
 */
export function OfficeRequestActions({ requestId, baseUrl, clinicName }: { requestId: string; baseUrl: string; clinicName: string }) {
  const [made, setMade] = useState<MadeLink | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [pending, setPending] = useState<"make" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  async function run(which: "make" | "dismiss") {
    if (busy.current) return;
    busy.current = true;
    setPending(which);
    setError(null);
    try {
      if (which === "make") {
        const result = await makeOfficeLinkAction(requestId);
        if (result.ok) setMade({ code: result.code, senderName: result.senderName, doctorName: result.senderName, title: result.title, isPlaceholder: result.isPlaceholder });
        else setError(result.error);
      } else {
        const result = await dismissOfficeRequestAction(requestId);
        if (result.ok) setDismissed(true);
        else setError(result.error);
      }
    } catch {
      setError("We could not reach the server. Check the connection, then try again.");
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  if (made) return <LinkReady link={made} baseUrl={baseUrl} clinicName={clinicName} />;
  if (dismissed) {
    return (
      <p role="status" className="mt-5 text-[15px] text-ink-soft">
        Dismissed.
      </p>
    );
  }
  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => run("make")} disabled={pending !== null} className={`${PRIMARY_BUTTON} h-11`}>
          {pending === "make" ? "Making the link..." : "Make the link"}
        </button>
        <button type="button" onClick={() => run("dismiss")} disabled={pending !== null} className={`${SECONDARY_BUTTON} h-11 px-5 text-[15px]`}>
          {pending === "dismiss" ? "Dismissing..." : "Dismiss"}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-problem">
          {error}
        </p>
      )}
    </div>
  );
}
