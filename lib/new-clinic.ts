import "server-only";
import { readClinicName } from "./clinic-identity";
import { logClinicCreatedOnce, upsertClinicForClerkOrg, withNewClinicLock } from "./db/clinics";
import { errorKind } from "./error-kind";
import { createOrganizationInClerk, findRecentPulseMadeOrganization } from "./people";

/**
 * "New clinic" on /pulse: Pulse staff start a clinic from nothing (decided by Evan on 2026-12-03).
 *
 *   1. Look in Clerk for an organization this staff member made with this name in the last ten minutes.
 *   2. None: make one (lib/people.ts), with nobody in it.
 *   3. Make or find our clinic row for it, with the very code a signed-up clinic's first visit uses
 *      (upsertClinicForClerkOrg): pending, no plan, no seats, and here no owner.
 *   4. Write "Clinic created on /pulse by <staff>" in its log, once.
 *
 * WHICH SYSTEM KNOWS WHAT. Clerk is the source of truth for the organization existing (and, later, for who is in
 * it); our database for the clinic, its status, plan and owner. Step 1 makes the whole thing safe to repeat:
 *   - pressed twice, or two tabs: the two presses take turns under a lock (withNewClinicLock), and the second
 *     finds the first one's organization in step 1;
 *   - Clerk fails before making it: nothing exists anywhere; press again;
 *   - Clerk makes it but our side fails or never hears back: the next press within ten minutes finds it in step 1
 *     and finishes steps 3 and 4. After that, a press makes a new one, and the leftover organization stays in Clerk
 *     with nobody in it and no clinic row, so nothing on /pulse or anywhere else looks set up;
 *   - our row is made but the log entry fails: the next press writes it, once.
 *
 * Two clinics may share a name: another staff member, or the same one after ten minutes, gets a new clinic. Inside
 * those ten minutes the same staff member pressing again with the same name lands on the same clinic, on purpose.
 */

/** How long a press looks back for an organization the same staff member made with the same name. */
export const NEW_CLINIC_WINDOW_MS = 10 * 60 * 1000;

export type NewClinicOutcome = { clinicId: string } | { error: string };

export async function startClinicFromPulse(args: { name: unknown; staffUserId: string; staffName: string }): Promise<NewClinicOutcome> {
  const read = readClinicName(typeof args.name === "string" ? args.name : "");
  if ("error" in read) return read;
  const name = read.name;

  try {
    return await withNewClinicLock(`${args.staffUserId}|${name.toLowerCase()}`, async () => {
      const org = (await findRecentPulseMadeOrganization(name, args.staffUserId, NEW_CLINIC_WINDOW_MS)) ?? (await createOrganizationInClerk(name, args.staffUserId));
      // The organization's own name, so a second press typed with other capitals does not rename the clinic.
      // No owner: nobody is in the organization, and the owner step offers the invitation.
      const clinic = await upsertClinicForClerkOrg(org.id, { name: org.name, logoUrl: null, creatorClerkUserId: null });
      await logClinicCreatedOnce(clinic.id, args.staffName);
      return { clinicId: clinic.id };
    });
  } catch (error) {
    console.error("New clinic could not be finished", errorKind(error));
    return { error: "The clinic could not be created just now. Press Create clinic again; it will not make a second one." };
  }
}
