/**
 * The office's own name for a printed QR code: where it will go ("Front desk
 * pamphlet", "Waiting room wall"), so the list of printed codes on
 * /admin/links can be told apart by more than the procedure (Evan,
 * 2026-11-30). Stored in QrCode.label.
 *
 * STAFF SIDE ONLY. The name is shown on /admin and nowhere else: never on
 * the patient's /q page, the printed sheet, the QR picture, a link the code
 * hands out, or an email. It is never patient information, and the box says
 * so ("Never a patient's name.").
 *
 * Pure and safe for the browser: the form and the server use the same rule,
 * and the server always checks again (rule 8).
 */

/** The longest name kept, in characters. */
export const QR_LABEL_MAX = 60;

/** A line break, a tab or another control character. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Characters that take up no space or change the direction text is drawn in
 * (the soft hyphen, zero-width spaces and joiners, the byte-order mark, the
 * direction marks and overrides). They arrive by copying and pasting, and
 * can make a name read differently from what it holds.
 */
const HIDDEN_CHARACTERS = /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/;

/**
 * A name as typed, tidied (spaces at the ends trimmed, runs of spaces inside
 * made one), or the sentence saying what to fix. Nothing typed, or only
 * spaces, means no name (null). Anything that is not text is refused.
 */
export function readQrLabel(input: unknown): { label: string | null } | { error: string } {
  if (input === undefined || input === null) return { label: null };
  if (typeof input !== "string") return { error: "That name could not be read. Type it again." };
  if (CONTROL_CHARACTERS.test(input)) return { error: "Keep the name on one line." };
  if (HIDDEN_CHARACTERS.test(input)) return { error: "The name has a hidden character in it, often from copying and pasting. Type it again." };
  const label = input.trim().replace(/ {2,}/g, " ");
  if (!label) return { label: null };
  if (label.length > QR_LABEL_MAX) return { error: `Keep the name to ${QR_LABEL_MAX} characters or fewer.` };
  return { label };
}
