import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyForm, formStep, type FormEvent, type FormState } from "./form-state";

// The forms import their Server Actions; these tests only draw the result boxes.
vi.mock("./actions", () => ({}));
const { CodeReady, LinkReady } = await import("./LinkForms");
type MadeLink = import("./LinkForms").MadeLink;

/**
 * The "Link ready" box (and the printed code's box) always matches the
 * picks: it goes the moment the procedure or the doctor changes, stays gone
 * if the next create fails, and names the procedure and the doctor.
 */

const link: MadeLink = { code: "test-code-one", senderName: "Dr. Test Doctor", doctorName: "Dr. Test Doctor", title: "Test Knee Procedure", isPlaceholder: false };

function run(events: FormEvent<MadeLink>[], start: FormState<MadeLink> = emptyForm<MadeLink>()) {
  return events.reduce(formStep<MadeLink>, start);
}

/** The box as the form draws it: only when there is a result. */
function box(state: FormState<MadeLink>) {
  return state.made ? renderToStaticMarkup(<LinkReady link={state.made} baseUrl="https://example.test" clinicName="Test Clinic" />) : "";
}

const madeOne = run([
  { type: "procedure", id: "video-a" },
  { type: "sender", id: "user-a" },
  { type: "sending" },
  { type: "made", made: link },
]);

describe("the Link ready box", () => {
  it("shows after a link is made, with Copy", () => {
    expect(box(madeOne)).toContain("Link ready");
    expect(box(madeOne)).toContain("Copy link");
  });

  it("goes when the procedure changes, Copy with it, and the picks stay", () => {
    const after = run([{ type: "procedure", id: "video-b" }], madeOne);
    expect(after.made).toBeNull();
    expect(box(after)).not.toContain("Copy link");
    expect(after).toMatchObject({ procedure: "video-b", sender: "user-a" });
  });

  it("goes when the doctor changes", () => {
    const after = run([{ type: "sender", id: "user-b" }], madeOne);
    expect(after.made).toBeNull();
    expect(box(after)).toBe("");
  });

  it("stays when the same pick is chosen again", () => {
    expect(run([{ type: "procedure", id: "video-a" }], madeOne).made).toEqual(link);
  });

  it("does not come back when the next create fails, and the picks and a sentence stay", () => {
    const after = run([{ type: "procedure", id: "video-b" }, { type: "sending" }, { type: "error", error: "We could not reach the server." }], madeOne);
    expect(after.made).toBeNull();
    expect(after.error).toBe("We could not reach the server.");
    expect(after).toMatchObject({ procedure: "video-b", sender: "user-a" });
  });

  it("is fresh when a link is made again", () => {
    const second = { ...link, code: "test-code-two", title: "Test Hip Procedure" };
    const after = run([{ type: "procedure", id: "video-b" }, { type: "sending" }, { type: "made", made: second }], madeOne);
    expect(after.made).toEqual(second);
    expect(after.error).toBeNull();
  });

  it("names the procedure and the doctor together, and the patient message is unchanged", () => {
    const html = box(madeOne);
    expect(html).toContain("For Test Knee Procedure, from Dr. Test Doctor");
    // The fixed message (lib/patient-message.ts) still names no procedure.
    expect(html).toContain("Here is a short video about your procedure from Dr. Test Doctor");
  });

  it("names the doctor by their office name when they have no name for patients", () => {
    const html = box(run([{ type: "made", made: { ...link, senderName: null, doctorName: "Test Person" } }]));
    expect(html).toContain("For Test Knee Procedure, from Test Person");
  });
});

describe("the printed code box", () => {
  const code = { id: "code-1", created: true, title: "Test Knee Procedure", doctorName: "Dr. Test Doctor", label: null, namedNow: false };

  it("goes when a pick changes, the same rule as a link", () => {
    const made = formStep(emptyForm<typeof code>(), { type: "made", made: code });
    expect(formStep(made, { type: "procedure", id: "video-b" }).made).toBeNull();
    expect(formStep(made, { type: "sender", id: "user-b" }).made).toBeNull();
  });

  it("names the procedure and the doctor", () => {
    expect(renderToStaticMarkup(<CodeReady code={code} />)).toContain("For Test Knee Procedure, from Dr. Test Doctor");
    expect(renderToStaticMarkup(<CodeReady code={{ ...code, label: "Front desk" }} />)).toContain("For Test Knee Procedure, from Dr. Test Doctor");
  });
});
