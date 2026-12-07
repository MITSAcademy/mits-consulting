-- MITS Edge certificates of completion, requested from mitsedge.com and issued
-- from the Hub. Entirely additive: one new table, one new sequence; no existing
-- table is touched.
--
-- purchaseId is unique: one certificate per paid purchase. Foreign keys use
-- RESTRICT so an issued certificate can never vanish with its student/purchase.

CREATE SEQUENCE "StudentCertificate_number_seq" START WITH 1 INCREMENT BY 1 NO CYCLE;

CREATE TABLE "StudentCertificate" (
    "id" TEXT NOT NULL,
    "number" TEXT,
    "studentId" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "courseId" INTEGER NOT NULL,
    "courseTitle" TEXT NOT NULL,
    "nameOnCertificate" TEXT NOT NULL,
    "duration" TEXT,
    "grade" TEXT,
    "completedOn" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "learnerNote" TEXT,
    "rejectionNote" TEXT,
    "revokedReason" TEXT,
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
