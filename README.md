# Patient Education Platform

Surgical patient education animations, delivered to patients on their own phones.

A clinic creates a share link. The patient scans a QR code or opens the link, watches an animation explaining their upcoming procedure, and the link stops working seven days after the patient first plays it (or after ninety days if nobody ever does). No account, no app to install.

Built by [Pulse 3D Media](https://www.pulse3dmedia.com).

## Status

**Phase 1 done, Phase 2 in development.** Create a link, watch a video, link expires. Staff sign in with Clerk, a new sign-up sets up their own clinic (a Clerk organization), admins invite their team and mark who is a surgeon. Billing (Stripe test mode only) and video hosting on Mux are built; what is still to come is in `docs/areas/product-scope.md`.

## Four surfaces

| Route | Who it is for |
|---|---|
| `/watch/[code]` | The patient, on their own phone. No login, ever. |
| `/library` | The surgeon, mid-consult. Browse and play on a tablet. |
| `/admin` | The office manager (clinic admin). Create share links and QR codes, manage people, billing and branding. |
| `/pulse` | Pulse 3D staff only. The master dashboard. |

## Stack

Next.js (App Router) and TypeScript on Vercel, Postgres on Neon, Prisma for data access, Tailwind for styling.

## Running it locally

Read `CLAUDE.md` first. Rule 3 in it decides how the database is touched, and the steps below follow it.

1. **Install the packages:** `npm install` (or `npm ci` for exactly what `package-lock.json` lists).
2. **Make your `.env`:** copy `.env.example` to `.env` and fill in the values. `.env` is ignored by git and never committed. The two database strings in it are the Neon **`testing`** branch, never production. Production's strings live only in a separate file, `.env.release`, which nothing reads except `npm run on-production -- <command>`, and only Evan runs that, after reviewing a pull request.
3. **Bring the testing database up to date:** `npx prisma migrate deploy`. This only applies migrations already committed in `prisma/migrations`. Never run `prisma migrate dev`, `prisma migrate reset` or `prisma db push` against any shared database: they can rewrite or wipe it. How a new migration is written (with `prisma migrate diff`, without connecting to anything) is in `docs/areas/database-and-migrations.md`.
4. **Start the app:** `npm run dev`, then open http://localhost:3000.

Most settings are optional on your own computer: with the Stripe, Mux, Resend or alert values empty, the matching feature stays off and the rest of the app still runs. Stripe is test mode only, and the app refuses a live key.

### Tests

`npm test` runs the tests against a separate test database, named by `TEST_DATABASE_URL` in a file of its own, `.env.test` (also ignored by git): a local PostgreSQL copy for everyday runs, or the Neon `testing` branch for a last run before a release. The test setup refuses to start if that address could be production, and that refusal is never worked around. Setting up the local copy is described in `docs/areas/tests.md`.

Before calling a change done: `npm run lint`, `npx tsc --noEmit`, `npm test` and `npm run build`.

## Conventions

`CLAUDE.md` in the root holds the project rules and is the single source of truth for how this is built. Read it before changing anything.

Two worth knowing up front:

- **No patient-identifying information is ever stored.** A share link is tied to a procedure and a clinic, never to a person.
- **All database access happens on the server, through `lib/db`.** Pages never call Prisma directly.
