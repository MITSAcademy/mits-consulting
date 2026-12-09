-- One row per start of the backend process, so the reason for a restart can be
-- read from /api/health without the hosting dashboard. Additive: a new table only.
-- lastSeenAt and the memory columns are refreshed every minute while running.
-- stoppedAt and stopSignal are written only when the host asks the process to
-- stop (deploy, manual restart, maintenance); a run that ends without them was
-- killed or crashed, and lastRssMb shows the memory just before.
CREATE TABLE "ServerRun" (
    "id" TEXT NOT NULL,
    "bootedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRssMb" INTEGER NOT NULL DEFAULT 0,
    "peakRssMb" INTEGER NOT NULL DEFAULT 0,
    "lastHeapMb" INTEGER NOT NULL DEFAULT 0,
    "commit" TEXT,
    "stoppedAt" TIMESTAMP(3),
    "stopSignal" TEXT,

    CONSTRAINT "ServerRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ServerRun_bootedAt_idx" ON "ServerRun"("bootedAt");
