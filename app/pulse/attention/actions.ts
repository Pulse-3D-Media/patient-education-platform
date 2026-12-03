"use server";

import { revalidatePath } from "next/cache";
import { markBillingEventLooked } from "@/lib/db/attention";
import { errorKind } from "@/lib/error-kind";
import { requirePulseStaff } from "@/lib/pulse";

export type DealtWithState = { ok?: string; error?: string } | null;

/**
 * "Dealt with" on one "Needs a look" billing notification, from Needs
 * attention on /pulse. Pulse staff only (not-found for anyone else, before a
 * value is read). Safe to press twice or from two tabs: only the first press
 * records who and when; a later one changes nothing and says so. Nothing is
 * deleted: /pulse/billing goes on showing the notification, marked dealt with.
 */
export async function markDealtWithAction(_previous: DealtWithState, formData: FormData): Promise<DealtWithState> {
  const staff = await requirePulseStaff();

  const id = String(formData.get("eventId") ?? "").trim();
  if (!id || id.length > 100) return { error: "That notification no longer exists." };

  try {
    const marked = await markBillingEventLooked(id, staff.name);
    revalidatePath("/pulse", "layout");
    return { ok: marked ? "Marked dealt with." : "Already dealt with." };
  } catch (error) {
    console.error(`Marking a billing notification dealt with failed (${errorKind(error)})`);
    return { error: "We could not confirm that. Try again." };
  }
}
