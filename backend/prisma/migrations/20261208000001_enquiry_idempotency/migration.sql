-- Website enquiries are retried by the browser while the Hub restarts.
-- clientId: an id the website generates once per enquiry, so a retry finds the
-- same row instead of creating a duplicate. Existing rows keep NULL (allowed
-- many times by a unique index).
-- alertHeldAt: when the staff alert was claimed and stored in the outbox, so a
-- retry after a crash sends the alert exactly once.
ALTER TABLE "Enquiry" ADD COLUMN "clientId" TEXT;
ALTER TABLE "Enquiry" ADD COLUMN "alertHeldAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "Enquiry_clientId_key" ON "Enquiry"("clientId");
