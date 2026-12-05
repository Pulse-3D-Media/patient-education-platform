/**
 * The plain rules behind deleting a clinic on /pulse (Evan, 2026-12-04).
 * No server imports, so the delete form can show the same limits.
 */

/** What a deleted clinic is called everywhere its row still appears (the clinics table, the reports). */
export const DELETED_CLINIC_NAME = "Deleted clinic";

/** The longest reason a staff member may type. */
export const MAX_DELETION_REASON = 500;

/** Only a clinic Pulse staff paused or cancelled by hand may be deleted, so an open clinic cannot be removed by a slip. */
export function deletableAccess(staffAccess: string | null): boolean {
  return staffAccess === "PAUSED" || staffAccess === "CANCELED";
}

/** Spaces at the ends and runs of spaces inside do not count; letters and their case do. */
function squeeze(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** Does what was typed match the clinic's name? The confirmation that this is the clinic meant. */
export function typedNameMatches(typed: unknown, name: string): boolean {
  return typeof typed === "string" && squeeze(typed) !== "" && squeeze(typed) === squeeze(name);
}

/** The reason as it will be stored, or null when it is missing or too long. */
export function readDeletionReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const reason = squeeze(value);
  if (reason === "" || reason.length > MAX_DELETION_REASON) return null;
  return reason;
}
