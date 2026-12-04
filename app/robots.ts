import type { MetadataRoute } from "next";

/**
 * The note to search engines, served at /robots.txt (Next.js builds the file
 * from this function).
 *
 * The landing page at / may be listed in search results. Everything else is
 * asked to stay out: the patient's pages (/watch, /q), the staff surfaces
 * (/library, /admin, /pulse, /onboarding), sign-in and sign-up, and the API.
 *
 * This is a polite request, not protection. Well-behaved crawlers follow it;
 * anyone else can ignore it, and the file itself lists the paths for anyone
 * to read. What actually keeps pages private is the sign-in check on every
 * staff page, the expiring link codes on the patient's pages, and the
 * "noindex" header those patient pages already send (lib/security-headers.ts).
 * No address, code or host name goes in here.
 */
const DISALLOWED_PATHS = [
  "/watch/",
  "/q/",
  "/library",
  "/admin",
  "/pulse",
  "/onboarding",
  "/api/",
  "/sign-in",
  "/sign-up",
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: DISALLOWED_PATHS }],
  };
}
