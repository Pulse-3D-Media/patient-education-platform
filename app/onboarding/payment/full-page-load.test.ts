import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every way into the sign-up payment step must be a FULL page load (the card form fix, 2026-12-02).
 *
 * Why: only /onboarding/payment's content policy lets Stripe's card form in, and a browser keeps the policy
 * of the page it first loaded. The plan step used to move there with Next.js's router (an in-app move), so
 * the payment page ran under the plan page's policy and the browser blocked Stripe's script: "The card form
 * could not be loaded" on the demo site. See arrivedWithoutPageLoad in lib/sign-up-steps.ts.
 *
 * What this checks: no file in app, components or lib moves to the payment step with Next.js's router
 * (router.push or router.replace), a <Link>, or a redirect() whose address is written as the payment step
 * (SIGN_UP_PATHS.payment, the address "/onboarding/payment", or planHref(...) without "plan").
 *
 * What it does NOT prove, honestly: it reads the source text, so an address built some other way (a
 * variable, a server redirect from a Server Action reached by a form) would slip past it. That is why the
 * card form also checks, in the browser, which page was really loaded and loads itself again if it was not
 * (the unit tests beside arrivedWithoutPageLoad). Neither proves Stripe's real script draws the form: that
 * was checked in a real browser on a production build, and is in the pull request.
 */

const root = process.cwd();

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(full);
    }
  };
  for (const dir of ["app", "components", "lib"]) walk(path.join(root, dir));
  return files;
}

/** Does this piece of code name the payment step as where to go? */
function namesPaymentStep(code: string): boolean {
  if (code.includes("SIGN_UP_PATHS.payment") || code.includes("/onboarding/payment")) return true;
  // planHref(plan) goes to the payment step; planHref(plan, "plan") goes back to the plan step.
  return /planHref\((?![^)]*"plan")/.test(code);
}

/** The in-app moves: Next.js's router, a <Link> element, and redirect(). Each match is the code that says where to. */
// redirect() and permanentRedirect() are read to the end of their line, with or without a semicolon.
const IN_APP_MOVES = [/router\.(?:push|replace)\(([^)]*\)?)\)/g, /<Link\b[\s\S]*?>/g, /\b(?:permanentRedirect|redirect)\([^\n]*/g];

function inAppMovesToPayment(source: string): string[] {
  const found: string[] = [];
  for (const pattern of IN_APP_MOVES) {
    for (const match of source.matchAll(pattern)) {
      // A redirect() on the payment page itself is a move AWAY from it (back to the plan step), which is fine.
      if (namesPaymentStep(match[0])) found.push(match[0].replace(/\s+/g, " ").slice(0, 120));
    }
  }
  return found;
}

describe("every way into the sign-up payment step is a full page load", () => {
  it("no router.push, <Link> or redirect() to the payment step anywhere in app, components or lib", () => {
    const files = sourceFiles();
    // A scan of nothing would pass: make sure it really read the code, including the places that matter.
    const names = files.map((file) => path.relative(root, file).split(path.sep).join("/"));
    expect(names.length).toBeGreaterThan(100);
    expect(names).toContain("components/sign-up/SignUpPlanForm.tsx");
    expect(names).toContain("app/onboarding/done/page.tsx");
    expect(names).toContain("components/sign-up/CardForm.tsx");
    const offenders = files.flatMap((file) =>
      inAppMovesToPayment(readFileSync(file, "utf8")).map((code) => `${path.relative(root, file).split(path.sep).join("/")}: ${code}`),
    );
    expect(offenders).toEqual([]);
  });

  it("the check itself catches what it is meant to catch (so a green result means something)", () => {
    expect(inAppMovesToPayment(`router.push(planHref(plan));`)).toHaveLength(1);
    expect(inAppMovesToPayment(`router.replace(SIGN_UP_PATHS.payment);`)).toHaveLength(1);
    expect(inAppMovesToPayment(`<Link\n  href={\`\${SIGN_UP_PATHS.payment}?stopped=1\`}\n  className="x">`)).toHaveLength(1);
    expect(inAppMovesToPayment(`redirect("/onboarding/payment?stopped=1");`)).toHaveLength(1);
    expect(inAppMovesToPayment(`redirect(SIGN_UP_PATHS.payment)\n`)).toHaveLength(1);
    expect(inAppMovesToPayment(`permanentRedirect(planHref(plan));`)).toHaveLength(1);
    // Fine: plain links and full loads into the payment step, and moves back to the plan step.
    expect(inAppMovesToPayment(`window.location.assign(planHref(plan));`)).toEqual([]);
    expect(inAppMovesToPayment(`<a href={\`\${SIGN_UP_PATHS.payment}?stopped=1\`}>`)).toEqual([]);
    expect(inAppMovesToPayment(`redirect(planHref(plan, "plan"));`)).toEqual([]);
    expect(inAppMovesToPayment(`<Link href={planHref(plan, "plan")}>`)).toEqual([]);
  });

  it("the plan step's Continue and the confirming page's 'Go back to payment' are the full loads they must be", () => {
    const planForm = readFileSync(path.join(root, "components/sign-up/SignUpPlanForm.tsx"), "utf8");
    expect(planForm).toContain("window.location.assign(planHref(plan))");
    const done = readFileSync(path.join(root, "app/onboarding/done/page.tsx"), "utf8");
    expect(done).toMatch(/<a href=\{SIGN_UP_PATHS\.payment\}/);
    // Pressing it is not coming back from Stripe unpaid, so it never claims so (?stopped=1 is Stripe's cancel address only).
    expect(done).not.toMatch(/href=\{[^}]*stopped=1/);
  });

  it("the card form loads its page again before anything else when it was reached by an in-app move", () => {
    const cardForm = readFileSync(path.join(root, "components/sign-up/CardForm.tsx"), "utf8");
    const check = cardForm.indexOf("arrivedWithoutPageLoad(");
    expect(check).toBeGreaterThan(-1);
    // Before the server is asked for a payment page, so nothing is started on a page that will reload.
    expect(check).toBeLessThan(cardForm.indexOf("startSignUpCardAction(form)"));
  });
});
