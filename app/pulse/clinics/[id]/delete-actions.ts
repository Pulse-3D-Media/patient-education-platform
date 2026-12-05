"use server";

import { revalidatePath } from "next/cache";
import { deleteClinic, finishClinicDeletion, type OutsideSteps } from "@/lib/clinic-deletion";
import { MAX_DELETION_REASON } from "@/lib/clinic-deletion-rules";
import { requirePulseStaff } from "@/lib/pulse";
import type { FormState } from "../../actions";

/**
 * Deleting a clinic from its /pulse page, and trying its outside steps again
 * (lib/clinic-deletion.ts has the rules). Pulse staff only, checked first in
 * each. The clinic id comes from the form but is only a choice of clinic:
 * every rule (closed first, the typed name) is checked again on the server,
 * under the clinic's row lock.
 */

const REFUSALS = {
  "not-found": "That clinic no longer exists.",
  "already-deleted": "This clinic has already been deleted.",
  "not-closed": "Only a clinic paused or cancelled by hand can be deleted. Pause it on the Overview first.",
  "wrong-name": "The name typed does not match the clinic's name, so nothing was deleted.",
  "no-reason": `Say why the clinic is being deleted, in ${MAX_DELETION_REASON} characters or fewer.`,
} as const;

function stepsSentence(steps: OutsideSteps): string {
  if (steps.stripeDone && steps.clerkDone) return "Stripe and Clerk are done too.";
  const left = [!steps.stripeDone && "cancelling the Stripe subscription", !steps.clerkDone && "deleting the Clerk organization"].filter(Boolean).join(" and ");
  return `Still to do: ${left}. Use Try again on this page.`;
}

function refresh(clinicId: string) {
  revalidatePath(`/pulse/clinics/${clinicId}`);
  revalidatePath("/pulse");
  revalidatePath("/pulse/attention");
}

export async function deleteClinicAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();
  const clinicId = String(formData.get("clinicId") ?? "").trim();
  if (!clinicId) return { error: REFUSALS["not-found"] };

  const result = await deleteClinic(clinicId, {
    typedName: formData.get("typedName"),
    reason: formData.get("reason"),
    staffUserId: staff.userId,
    staffName: staff.name,
  });
  if (result.kind === "refused") return { error: REFUSALS[result.reason] };

  console.info("Clinic deleted on /pulse", { clinicId, by: staff.name });
  refresh(clinicId);
  return { ok: `Clinic deleted. ${stepsSentence(result)}` };
}

export async function retryClinicDeletionAction(_previous: FormState, formData: FormData): Promise<FormState> {
  await requirePulseStaff();
  const clinicId = String(formData.get("clinicId") ?? "").trim();
  if (!clinicId) return { error: REFUSALS["not-found"] };
  const steps = await finishClinicDeletion(clinicId);
  refresh(clinicId);
  return steps.stripeDone && steps.clerkDone ? { ok: "Done: Stripe and Clerk are finished." } : { error: stepsSentence(steps) };
}
