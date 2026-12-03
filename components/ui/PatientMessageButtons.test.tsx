import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SendPanel } from "@/app/library/[category]/SendPanel";
import { PatientMessageButtons } from "./PatientMessageButtons";

// A made-up link: a real one is a secret.
const LINK = "http://localhost:3000/watch/AbCdEfGh12";
const MESSAGE = `Hello: ${LINK}`;

describe("PatientMessageButtons", () => {
  it("draws Copy link, then Copy link with message, and no device button until the browser has been asked what it can do", () => {
    const html = renderToStaticMarkup(<PatientMessageButtons link={LINK} message={MESSAGE} buttonClass="b" doneClass="d" />);
    expect(html).toContain("Copy link");
    expect(html).toContain("Copy link with message");
    expect(html.indexOf(">Copy link<")).toBeLessThan(html.indexOf("Copy link with message"));
    expect(html).not.toContain("Share message");
    expect(html).not.toContain("sms:");
    expect(html).not.toContain("mailto:");
    // The confirmation's live region is there from the start, so it is announced.
    expect(html).toContain('role="status"');
  });

  it("shows the message under the buttons, so staff can read what will be copied (Evan, 2026-11-30)", () => {
    const html = renderToStaticMarkup(<PatientMessageButtons link={LINK} message={MESSAGE} buttonClass="b" doneClass="d" />);
    expect(html).toContain(`>${MESSAGE}</p>`);
    expect(html.indexOf("Copy link with message")).toBeLessThan(html.indexOf(`>${MESSAGE}</p>`));
  });

  it("gives Copy link its own look when asked", () => {
    const html = renderToStaticMarkup(<PatientMessageButtons link={LINK} message={MESSAGE} buttonClass="b" firstClass="first" doneClass="d" />);
    expect(html).toMatch(/class="first"[^>]*>.*Copy link</);
  });

  it("has no box for a patient's name, number or email (rule 2)", () => {
    const html = renderToStaticMarkup(<PatientMessageButtons link={LINK} message={MESSAGE} buttonClass="b" doneClass="d" />);
    expect(html).not.toMatch(/<input/);
    expect(html).not.toMatch(/<textarea/);
  });
});

describe("the Send panel", () => {
  const panel = (senderName: string | null) =>
    renderToStaticMarkup(
      <SendPanel
        videoId="video_1"
        title="Total Knee Replacement"
        clinicName="Example Orthopedics"
        result={{ ok: true, code: "AbCdEfGh12", link: LINK, qrImage: "data:image/svg+xml;utf8,", unclaimedUntil: "2027-01-01T00:00:00.000Z", daysAfterFirstPlay: 10, senderName }}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    );

  it("has Copy link and Copy link with message beside the new link, the message under them, and no explaining paragraph", () => {
    const html = panel("Dr. Jane Smith, DO");
    expect(html).toContain("Copy link");
    expect(html).toContain("Copy link with message");
    expect(html).toContain(`Here is a short video about your procedure from Dr. Jane Smith, DO: ${LINK}`);
    expect(html).not.toContain("Let the patient scan the code");
    // The QR code and the link stay.
    expect(html).toContain("QR code that opens");
    expect(html).toContain('aria-label="Patient link"');
  });

  it("offers no message while the link is still being made, or when it could not be made", () => {
    const base = { videoId: "video_1", title: "Total Knee Replacement", clinicName: "Example Orthopedics", onRetry: vi.fn(), onClose: vi.fn() };
    expect(renderToStaticMarkup(<SendPanel {...base} result={null} />)).not.toContain("Copy link with message");
    expect(renderToStaticMarkup(<SendPanel {...base} result={{ ok: false, error: "No." }} />)).not.toContain("Copy link with message");
  });
});
