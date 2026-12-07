import { describe, expect, it } from "vitest";
import { judgeContentLength, MAX_STRIPE_WEBHOOK_BYTES, readBodyWithin } from "./body-size";

describe("judgeContentLength", () => {
  const MAX = 1000;

  it("lets through no header, zero, and anything up to the limit itself", () => {
    expect(judgeContentLength(null, MAX)).toBe("ok");
    expect(judgeContentLength("0", MAX)).toBe("ok");
    expect(judgeContentLength("999", MAX)).toBe("ok");
    expect(judgeContentLength("1000", MAX)).toBe("ok");
    expect(judgeContentLength(" 1000 ", MAX)).toBe("ok");
  });

  it("refuses one byte over the limit, and any absurdly long number", () => {
    expect(judgeContentLength("1001", MAX)).toBe("too-large");
    expect(judgeContentLength("9".repeat(40), MAX)).toBe("too-large");
  });

  it("calls anything that is not one whole number malformed", () => {
    for (const bad of ["", "-1", "1.5", "1e3", "abc", "100, 100", "0x10"]) {
      expect(judgeContentLength(bad, MAX), bad).toBe("malformed");
    }
  });

  it("allows Stripe 1 MiB, far above any real notification", () => {
    expect(MAX_STRIPE_WEBHOOK_BYTES).toBe(1_048_576);
    expect(judgeContentLength(String(MAX_STRIPE_WEBHOOK_BYTES), MAX_STRIPE_WEBHOOK_BYTES)).toBe("ok");
    expect(judgeContentLength(String(MAX_STRIPE_WEBHOOK_BYTES + 1), MAX_STRIPE_WEBHOOK_BYTES)).toBe("too-large");
  });
});

describe("readBodyWithin", () => {
  /** A request whose body arrives in `pieces`, counting how many were pulled. */
  function streamed(pieces: Uint8Array[]) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled < pieces.length) controller.enqueue(pieces[pulled++]);
        else controller.close();
      },
    });
    const request = new Request("https://example.test/", { method: "POST", body, duplex: "half" } as RequestInit);
    return { request, pulled: () => pulled };
  }

  it("returns the exact text up to and at the limit", async () => {
    expect(await readBodyWithin(new Request("https://example.test/", { method: "POST", body: "hello" }), 5)).toBe("hello");
    expect(await readBodyWithin(new Request("https://example.test/", { method: "POST" }), 5)).toBe("");
  });

  it("keeps a character split across two pieces whole", async () => {
    const bytes = new TextEncoder().encode("caf\u00e9");
    const { request } = streamed([bytes.slice(0, 4), bytes.slice(4)]);
    expect(await readBodyWithin(request, 100)).toBe("caf\u00e9");
  });

  it("returns null once the body passes the limit, and stops reading", async () => {
    const piece = new Uint8Array(10);
    const { request, pulled } = streamed([piece, piece, piece, piece, piece, piece]);
    expect(await readBodyWithin(request, 15)).toBeNull();
    expect(pulled()).toBeLessThan(6);
  });
});
