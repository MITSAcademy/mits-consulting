-- MITS Edge certificates of completion, requested from mitsedge.com and issued
-- from the Hub. Entirely additive: one new table, one new sequence, and one new
-- nullable column on EmailOutbox (no existing data or column is changed).
--
-- purchaseId is unique: one certificate per paid purchase. Foreign keys use
-- RESTRICT so an issued certificate can never vanish with its student/purchase.

-- Sequence values are never reused, so gaps in certificate numbers are expected
-- (e.g. a failed issue after nextval). Numbers are unique, not contiguous.
CREATE SEQUENCE "StudentCertificate_number_seq" START WITH 1 INCREMENT BY 1 NO CYCLE;

CREATE TABLE "StudentCertificate" (
    "id" TEXT NOT NULL,
    "number" TEXT,
    "studentId" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "courseId" INTEGER NOT NULL,
    "courseTitle" TEXT NOT NULL,
    "nameOnCertificate" TEXT NOT NULL,
    "requestedName" TEXT,
    "duration" TEXT,
    "grade" TEXT,
    "completedOn" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "learnerNote" TEXT,
    "rejectionNote" TEXT,
    "completionNote" TEXT,
    "revokedReason" TEXT,
    "revokedById" TEXT,
    "revokedByName" TEXT,
    "revokedAt" TIMESTAMP(3),
    "reviewedById" TEXT,
    "reviewedByName" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3),
    "emailSentAt" TIMESTAMP(3),
    "pdfB64" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudentCertificate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StudentCertificate_number_key" ON "StudentCertificate"("number");
CREATE UNIQUE INDEX "StudentCertificate_purchaseId_key" ON "StudentCertificate"("purchaseId");
CREATE INDEX "StudentCertificate_status_idx" ON "StudentCertificate"("status");
CREATE INDEX "StudentCertificate_studentId_idx" ON "StudentCertificate"("studentId");

ALTER TABLE "StudentCertificate" ADD CONSTRAINT "StudentCertificate_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StudentCertificate" ADD CONSTRAINT "StudentCertificate_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "StudentPurchase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A parked learner certificate email keeps its "MITS Edge" sender name when it
-- is retried. Nullable; existing rows and other callers are unaffected.
ALTER TABLE "EmailOutbox" ADD COLUMN "fromName" TEXT;
