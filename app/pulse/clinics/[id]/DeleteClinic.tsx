"use client";

import { INPUT, LABEL, SECONDARY_BUTTON, TEXTAREA } from "@/components/ui/styles";
import { MAX_DELETION_REASON } from "@/lib/clinic-deletion-rules";
import { Outcome, SaveButton, useKeptForm } from "../../FormBits";
import { deleteClinicAction, retryClinicDeletionAction } from "./delete-actions";

/**
 * "Delete this clinic" on a clinic's Overview, shown only while the clinic is
 * paused or cancelled by hand (the server checks that again). The download
 * of the clinic's data is offered first, the clinic's name must be typed,
 * and a reason given. What was typed stays if the server refuses.
 */
export function DeleteClinicForm({ clinicId, clinicName }: { clinicId: string; clinicName: string }) {
  const { state, pending, form } = useKeptForm(deleteClinicAction);
  return (
    <form {...form} className="space-y-4">
      <input type="hidden" name="clinicId" value={clinicId} />
      <p className="text-sm text-ink-soft">
        This cannot be undone. The clinic&apos;s name, phone, logo, branding, notes and people are blanked, its links and printed QR codes stop working now, its Stripe subscription is cancelled with no refund, and its Clerk organization is deleted. Its counts stay in the reports, as a deleted clinic.
      </p>
      <p className="text-sm">
        <a href={`/pulse/clinics/${clinicId}/export`} download className={`${SECONDARY_BUTTON} h-10`}>
          Download clinic data first
        </a>
      </p>
      <div>
        <label htmlFor="typedName" className={LABEL}>
          Type the clinic&apos;s name to confirm: {clinicName}
        </label>
        <input id="typedName" name="typedName" required autoComplete="off" className={INPUT} />
      </div>
      <div>
        <label htmlFor="reason" className={LABEL}>
          Why (kept with the record of the deletion)
        </label>
        <textarea id="reason" name="reason" required maxLength={MAX_DELETION_REASON} rows={2} className={TEXTAREA} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SaveButton pending={pending} label="Delete this clinic" />
        <Outcome state={state} />
      </div>
    </form>
  );
}

/** "Try again" on a deleted clinic whose Stripe or Clerk step is not done yet. */
export function RetryDeletionForm({ clinicId }: { clinicId: string }) {
  const { state, pending, form } = useKeptForm(retryClinicDeletionAction);
  return (
    <form {...form} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="clinicId" value={clinicId} />
      <SaveButton pending={pending} label="Try again" />
      <Outcome state={state} />
    </form>
  );
}
