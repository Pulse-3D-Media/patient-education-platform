/**
 * What the two forms on Shared links remember between presses: the two
 * picks, the sentence about what went wrong, and the result just made (a
 * patient link, or a printed code).
 *
 * The rule this file exists for: THE RESULT ON SCREEN ALWAYS MATCHES THE
 * PICKS. The moment the procedure or the doctor changes, the result goes
 * away, so nobody can pick a second procedure for the next patient and copy
 * the first one's link. A create that then fails leaves it gone, with the
 * picks kept and a plain sentence; a create that works shows a fresh result.
 *
 * Plain functions with no React, so the tests can walk through every step.
 * Nothing here changes a link: links already made keep working.
 */

export type FormState<Made> = {
  procedure: string;
  sender: string;
  error: string | null;
  made: Made | null;
};

export type FormEvent<Made> =
  | { type: "procedure"; id: string }
  | { type: "sender"; id: string }
  | { type: "error"; error: string }
  | { type: "made"; made: Made }
  | { type: "sending" };

export function emptyForm<Made>(): FormState<Made> {
  return { procedure: "", sender: "", error: null, made: null };
}

export function formStep<Made>(state: FormState<Made>, event: FormEvent<Made>): FormState<Made> {
  switch (event.type) {
    // A pick changed: the result on screen was for the old picks, so it goes.
    case "procedure":
      return event.id === state.procedure ? state : { ...state, procedure: event.id, made: null };
    case "sender":
      return event.id === state.sender ? state : { ...state, sender: event.id, made: null };
    // Something went wrong: the picks stay, and so does whatever result is still on screen (it still matches them).
    case "error":
      return { ...state, error: event.error };
    case "sending":
      return { ...state, error: null };
    case "made":
      return { ...state, error: null, made: event.made };
  }
}

/** The staff-side line naming what a result is for: "Total Knee Replacement, from Dr. Jane Smith". Never sent to a patient. */
export function forLine(title: string, doctorName: string | null): string {
  return doctorName ? `${title}, from ${doctorName}` : title;
}
