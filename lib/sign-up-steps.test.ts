import { describe, expect, it } from "vitest";
import { CARD_FORM_PATH } from "./security-headers";
import { arrivedWithoutPageLoad, planHref, readPlanFromAddress, SIGN_UP_PATHS, stepState, stepsDone } from "./sign-up-steps";

/** The sign-up steps' progress list and the plan carried in the address between the plan and payment steps. */

const KNOWN = ["SPINE", "COMPLEX_SPINE", "KNEE", "SHOULDER", "HIP", "FOOT_ANKLE"];

describe("the progress list", () => {
  it("on the plan step: Email done, Plan current, Payment later, and 1 of 3 done (as drawn)", () => {
    expect(stepState("email", "plan")).toBe("done");
    expect(stepState("plan", "plan")).toBe("current");
    expect(stepState("payment", "plan")).toBe("later");
    expect(stepsDone("plan")).toBe(1);
    expect(stepsDone("payment")).toBe(2);
  });
});

describe("the plan in the address", () => {
  it("goes there and comes back the same, in library order", () => {
    const href = planHref({ categories: ["KNEE", "HIP"], seats: 3, interval: "YEAR" });
    expect(href).toBe("/onboarding/payment?categories=KNEE%2CHIP&seats=3&interval=YEAR");
    const params = Object.fromEntries(new URL(href, "https://example.test").searchParams);
    expect(readPlanFromAddress(params, KNOWN)).toEqual({ categories: ["KNEE", "HIP"], seats: 3, interval: "YEAR" });
    expect(readPlanFromAddress({ categories: "HIP,KNEE", seats: "3", interval: "MONTH" }, KNOWN)?.categories).toEqual(["KNEE", "HIP"]);
    expect(planHref({ categories: ["KNEE"], seats: 1, interval: "MONTH" }, "plan")).toMatch(/^\/onboarding\/plan\?/);
  });

  it("refuses anything it does not recognise rather than guessing", () => {
    const good = { categories: "KNEE", seats: "3", interval: "MONTH" };
    expect(readPlanFromAddress({}, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, categories: "KNEE,ELBOW" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, categories: "KNEE,KNEE" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, categories: "" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, seats: "0" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, seats: "2.5" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, seats: "-1" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, interval: "WEEK" }, KNOWN)).toBeNull();
    expect(readPlanFromAddress({ ...good, categories: ["KNEE", "HIP"] }, KNOWN)).toBeNull();
  });
});

describe("the payment step must be loaded as a page of its own (the card form fix, 2026-12-02)", () => {
  it("is the one page whose content policy lets Stripe in", () => {
    expect(SIGN_UP_PATHS.payment).toBe(CARD_FORM_PATH);
  });

  it("says to load the page again when the browser's loaded page was another one (an in-app move)", () => {
    expect(arrivedWithoutPageLoad("https://example.test/onboarding/plan?categories=KNEE&seats=1&interval=MONTH")).toBe(true);
    expect(arrivedWithoutPageLoad("https://example.test/sign-in")).toBe(true);
    expect(arrivedWithoutPageLoad("https://example.test/onboarding/done")).toBe(true);
  });

  it("never when the payment page itself was loaded, whatever its address asks, and never with nothing to go by (no reload loop)", () => {
    expect(arrivedWithoutPageLoad("https://example.test/onboarding/payment?categories=KNEE&seats=1&interval=MONTH")).toBe(false);
    expect(arrivedWithoutPageLoad("https://example.test/onboarding/payment?stopped=1")).toBe(false);
    expect(arrivedWithoutPageLoad(undefined)).toBe(false);
    expect(arrivedWithoutPageLoad("")).toBe(false);
    expect(arrivedWithoutPageLoad("not an address")).toBe(false);
  });
});
