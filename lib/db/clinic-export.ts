import { prisma } from "./client";
import { readClinicLocked } from "./clinic-lock";

/**
 * One clinic's data, gathered for Pulse staff to hand over when the clinic
 * asks for it ("Download clinic data" on its /pulse page; the file is made
 * by app/pulse/clinics/[id]/export/route.ts).
 *
 * What it holds: what OUR database keeps about the clinic. The clinic row,
 * its plans and billing record, its seats and open invitations, its links,
 * its printed QR codes, its library hearts and plays, its office requests
 * and its Notes log. Nothing about a patient, because none is stored
 * (rule 2). People are Clerk user ids plus the name patients see, when one
 * was set: names and emails live in Clerk and are not asked for here.
 *
 * What it never holds, on purpose:
 *   - a share link's code or a printed QR code's code: either would still
 *     open a video for whoever reads the file. A link or a code is named by
 *     the end of its row id, as the /pulse Links tab does;
 *   - QrCode.liveKey (it is only a lock), the old Clinic.notes box (never
 *     read, rule 4), and the Stripe customer and subscription ids;
 *   - a playback address, a key or a secret: none is stored on these rows.
 *
 * Bounded: each list is the newest EXPORT_ROW_LIMIT rows, with the full
 * count beside it and `truncated: true` when there were more, so one very
 * busy clinic can never pull a whole history into memory.
 */

/** The most rows one list in the file holds; past it the file says so. */
export const EXPORT_ROW_LIMIT = 5000;

/** The last eight characters of a row id: enough to find the row, nothing that opens anything. */
function idEnd(id: string) {
  return id.slice(-8);
}

/** A list as it goes into the file: the rows, how many there are in all, and whether the file was cut short. */
function bounded<T>(rows: T[], total: number) {
  return { total, truncated: total > rows.length, rows };
}

/** The sentence written in the clinic's Notes when its data is downloaded. The UTC day is in it, so presses on one day log once. */
export function exportNoteBody(staffName: string, now: Date) {
  return `Clinic data downloaded on /pulse by ${staffName} (${now.toISOString().slice(0, 10)} UTC).`;
}

/**
 * Read one clinic's data and record in its Notes that it was downloaded.
 * Returns null, writing nothing, when no clinic has that id.
 *
 * The Notes entry is written under the clinic's row lock, and only when the
 * newest entry is not already the same sentence for the same day, so a
 * double press, two tabs or a retried download leaves one entry. It is
 * written after every read has succeeded, in the same transaction, so a read
 * that fails leaves no entry claiming a download that never happened.
 */
export async function exportClinicData(clinicId: string, staffName: string, now = new Date()) {
  const take = EXPORT_ROW_LIMIT;
  const newest = { createdAt: "desc" } as const;

  return prisma.$transaction(
    async (tx) => {
      const clinic = await readClinicLocked(tx, clinicId, {
        id: true,
        name: true,
        clerkOrgId: true,
        status: true,
        logoUrl: true,
        createdAt: true,
        managedByPulse: true,
        statusReason: true,
        statusChangedBy: true,
        statusChangedAt: true,
        noticeText: true,
        showPlaceholders: true,
        viewDaysOverride: true,
        phone: true,
        categories: true,
        surgeonSeats: true,
        brandColor: true,
        brandFont: true,
        brandTheme: true,
        practiceType: true,
        staffAccess: true,
        graceEndsAt: true,
        ownerClerkUserId: true,
        setupStep: true,
        setupDone: true,
        setupReminder: true,
        setupReminderAt: true,
        deletedAt: true,
        pricingVersion: { select: { version: true } },
      }, { includeDeleted: true });
      if (!clinic) return null;

      const where = { clinicId };
      const billing = await tx.clinicBilling.findUnique({
        where,
        select: {
          status: true,
          currentPeriodEnd: true,
          cancelAt: true,
          paymentFailedAt: true,
          graceEndsAt: true,
          lastReconciledAt: true,
          pendingPlanId: true,
          currentPlanId: true,
          scheduledPlanId: true,
          scheduledChangeAt: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      const plans = await tx.billingPlan.findMany({
        where,
        orderBy: newest,
        take,
        select: {
          id: true,
          pricingVersion: { select: { version: true } },
          categories: true,
          entitledCategories: true,
          fullLibrary: true,
          surgeonSeats: true,
          interval: true,
          perSeatCents: true,
          extraSeatCents: true,
          totalCents: true,
          acceptedById: true,
          acceptedByName: true,
          createdAt: true,
        },
      });
      const billingEvents = await tx.billingEvent.findMany({
        where,
        orderBy: { receivedAt: "desc" },
        take,
        select: { type: true, status: true, outcome: true, attempts: true, receivedAt: true, processedAt: true, lookedAt: true, lookedByName: true },
      });
      const seats = await tx.seatAllocation.findMany({
        where,
        orderBy: newest,
        take,
        select: { clerkUserId: true, displayName: true, reservedAt: true, createdAt: true },
      });
      const invitations = await tx.seatInvitation.findMany({ where, orderBy: newest, take, select: { reservedAt: true, createdAt: true } });
      const shares = await tx.share.findMany({
        where,
        orderBy: newest,
        take,
        select: {
          id: true,
          video: { select: { title: true } },
          createdAt: true,
          expiresAt: true,
          expiryPolicy: true,
          daysAfterFirstPlay: true,
          firstPlayedAt: true,
          viewCount: true,
          lastViewedAt: true,
          senderUserId: true,
          senderName: true,
          renewalsUsed: true,
          renewalRequestedAt: true,
          lastRenewedAt: true,
          renewalRequests: true,
          disclaimerFirstAcceptedAt: true,
          disclaimerAcceptances: true,
          disclaimerVersion: true,
          qrCodeId: true,
        },
      });
      const qrCodes = await tx.qrCode.findMany({
        where,
        orderBy: newest,
        take,
        select: { id: true, video: { select: { title: true } }, senderUserId: true, senderFallbackName: true, label: true, createdAt: true, retiredAt: true },
      });
      const personalVideos = await tx.personalVideo.findMany({
        where,
        orderBy: newest,
        take,
        select: { clerkUserId: true, video: { select: { title: true } }, favoritedAt: true, playCount: true, lastPlayedAt: true, createdAt: true },
      });
      const officeRequests = await tx.officeSendRequest.findMany({
        where,
        orderBy: newest,
        take,
        select: { id: true, video: { select: { title: true } }, requesterUserId: true, requesterName: true, createdAt: true, linkMadeAt: true, dismissedAt: true },
      });
      const notes = await tx.clinicNote.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take, select: { kind: true, body: true, authorName: true, createdAt: true } });

      // The full counts, in the database, so the file can say when a list was cut short.
      const [planCount, eventCount, seatCount, invitationCount, shareCount, qrCount, personalCount, requestCount, noteCount] = await Promise.all([
        tx.billingPlan.count({ where }),
        tx.billingEvent.count({ where }),
        tx.seatAllocation.count({ where }),
        tx.seatInvitation.count({ where }),
        tx.share.count({ where }),
        tx.qrCode.count({ where }),
        tx.personalVideo.count({ where }),
        tx.officeSendRequest.count({ where }),
        tx.clinicNote.count({ where }),
      ]);

      // Record the download, once per staff member per UTC day (see above).
      const body = exportNoteBody(staffName, now);
      const latest = await tx.clinicNote.findFirst({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { body: true } });
      if (latest?.body !== body) {
        await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body, authorName: staffName } });
      }

      const { pricingVersion, ...clinicFields } = clinic;
      const plainPlan = (id: string | null) => (id ? idEnd(id) : null);
      return {
        about:
          "Everything the Pulse 3D Patient Education Platform's database holds about this clinic. It holds nothing about patients. People are named by their sign-in id; names and email addresses are kept by our sign-in provider. Links and printed QR codes are named by the end of their id; their codes are left out so this file cannot open a video.",
        exportedAt: now.toISOString(),
        exportedBy: staffName,
        rowLimitPerList: EXPORT_ROW_LIMIT,
        clinic: { ...clinicFields, pricingVersion: pricingVersion?.version ?? null },
        billing: billing
          ? { ...billing, pendingPlanId: plainPlan(billing.pendingPlanId), currentPlanId: plainPlan(billing.currentPlanId), scheduledPlanId: plainPlan(billing.scheduledPlanId) }
          : null,
        plans: bounded(
          plans.map(({ id, pricingVersion: version, ...rest }) => ({ plan: idEnd(id), pricingVersion: version.version, ...rest })),
          planCount,
        ),
        billingEvents: bounded(billingEvents, eventCount),
        seats: bounded(seats, seatCount),
        openInvitations: bounded(invitations, invitationCount),
        links: bounded(
          shares.map(({ id, video, qrCodeId, ...rest }) => ({ link: idEnd(id), video: video.title, fromPrintedCode: qrCodeId ? idEnd(qrCodeId) : null, ...rest })),
          shareCount,
        ),
        printedQrCodes: bounded(
          qrCodes.map(({ id, video, ...rest }) => ({ printedCode: idEnd(id), video: video.title, ...rest })),
          qrCount,
        ),
        libraryFavoritesAndPlays: bounded(
          personalVideos.map(({ video, ...rest }) => ({ video: video.title, ...rest })),
          personalCount,
        ),
        officeRequests: bounded(
          officeRequests.map(({ id, video, ...rest }) => ({ request: idEnd(id), video: video.title, ...rest })),
          requestCount,
        ),
        notes: bounded(notes, noteCount),
      };
    },
    { timeout: 30_000 },
  );
}

export type ClinicExport = NonNullable<Awaited<ReturnType<typeof exportClinicData>>>;
