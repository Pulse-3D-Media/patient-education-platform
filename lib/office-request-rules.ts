/**
 * The numbers behind "Ask the office to send it" (lib/db/office-requests.ts).
 * A plain module with no server imports, so the tests and any page can read
 * them. Constants on purpose, like the renewal email limit: changing one is
 * a decision, not a setting.
 */

/** An open request nobody acts on drops off the overview after this many days. */
export const OFFICE_REQUEST_OPEN_DAYS = 7;

/**
 * The same person asking for the same video again within this many
 * milliseconds is the same request (a double tap, a resent request). Longer
 * apart, it is a new one: a surgeon can see two patients for the same
 * procedure in one morning.
 */
export const OFFICE_REQUEST_REPEAT_MS = 10_000;

/** The most open requests one clinic can have at once. Past it, asking is refused with a plain sentence until the office catches up. */
export const OFFICE_REQUEST_OPEN_CAP = 50;

/** At most this many emails to the office per clinic per UTC day, the same limit as the paused-link emails. Past it, requests are still recorded and listed. */
export const OFFICE_REQUEST_EMAILS_PER_DAY = 10;
