import { describe, expect, it } from "vitest";
import robots from "./robots";

/** The note to search engines (app/robots.ts): the landing page allowed, every private surface asked to stay out. */
describe("robots.txt", () => {
  const rules = robots().rules;
  const rule = Array.isArray(rules) ? rules[0] : rules;

  it("lets crawlers list the landing page", () => {
    expect(rule.userAgent).toBe("*");
    expect(rule.allow).toBe("/");
  });

  it("asks crawlers to stay out of every patient, staff, sign-in and API path", () => {
    for (const path of ["/watch/", "/q/", "/library", "/admin", "/pulse", "/onboarding", "/api/", "/sign-in", "/sign-up"]) {
      expect(rule.disallow, path).toContain(path);
    }
    expect(rule.disallow).toHaveLength(9);
  });

  it("names no sitemap or host, so no address is published", () => {
    const result = robots();
    expect(result.sitemap).toBeUndefined();
    expect(result.host).toBeUndefined();
  });
});
