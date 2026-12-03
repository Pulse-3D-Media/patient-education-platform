-- Adds one new table, OfficeSendRequest: a surgeon asking the office to send a patient a link.
-- Additive only: no existing table or column is changed. Nothing about the patient is stored.

-- CreateTable
CREATE TABLE "OfficeSendRequest" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "requesterUserId" TEXT NOT NULL,
    "requesterName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "linkMadeAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),

    CONSTRAINT "OfficeSendRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OfficeSendRequest_clinicId_createdAt_idx" ON "OfficeSendRequest"("clinicId", "createdAt");

-- AddForeignKey
ALTER TABLE "OfficeSendRequest" ADD CONSTRAINT "OfficeSendRequest_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OfficeSendRequest" ADD CONSTRAINT "OfficeSendRequest_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "Video"("id") ON DELETE CASCADE ON UPDATE CASCADE;

