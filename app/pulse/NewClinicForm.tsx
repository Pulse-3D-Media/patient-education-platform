"use client";

import { INPUT, LABEL, SECONDARY_BUTTON } from "@/components/ui/styles";
import { CLINIC_NAME_MAX } from "@/lib/clinic-identity";
import { createClinicAction } from "./actions";
import { Outcome, SaveButton, useKeptForm } from "./FormBits";

/**
 * "New clinic" on the clinics page: a button that opens one box, the clinic's name. Creating it lands on the
 * clinic's "Set up by hand" page. The server checks the name again (readClinicName) and decides everything else.
 */
export function NewClinicForm() {
  const { state, pending, form } = useKeptForm(createClinicAction);
  return (
    <details className="group w-full sm:w-auto">
      <summary className={`${SECONDARY_BUTTON} h-10 cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>New clinic</summary>
      <form {...form} className="mt-3 flex flex-col gap-3 rounded-2xl border border-white/10 bg-[#0d1113] p-4 sm:w-[28rem]">
        <div>
          <label htmlFor="newClinicName" className={LABEL}>
            Clinic name
          </label>
          <input id="newClinicName" name="name" type="text" required maxLength={CLINIC_NAME_MAX} autoComplete="off" className={INPUT} />
        </div>
        <div className="flex min-w-0 flex-col items-start gap-2">
          <SaveButton pending={pending} label="Create clinic" />
          <Outcome state={state} />
        </div>
      </form>
    </details>
  );
}
