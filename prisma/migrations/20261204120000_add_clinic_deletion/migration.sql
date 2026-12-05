-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "deletedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ClinicDeletion" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "deletedById" TEXT NOT NULL,
    "deletedByName" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stripeSubscriptionId" TEXT,
    "stripeDoneAt" TIMESTAMP(3),
    "stripeErrorKind" TEXT,
    "clerkOrgId" TEXT,
    "clerkDoneAt" TIMESTAMP(3),
    "clerkErrorKind" TEXT,

    CONSTRAINT "ClinicDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClinicDeletion_clinicId_key" ON "ClinicDeletion"("clinicId");

-- AddForeignKey
ALTER TABLE "ClinicDeletion" ADD CONSTRAINT "ClinicDeletion_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

