/**
 * One row per start of this process, so the reason for a restart can be read
 * from /api/health without the hosting dashboard.
 *
 * - startRun() at boot, beatRun() every minute (last seen time and memory).
 * - stopRun() when the host sends SIGTERM (deploy, manual restart, maintenance).
 * - A run that ended with no stop recorded was killed (for example out of
 *   memory) or crashed; lastRssMb is the memory about a minute before.
 *
 * Nothing here may throw: a failed write must never affect the server.
 */
import { prisma } from './prisma';

const KEEP = 60; // rows kept; older ones are deleted at boot
const ALIVE_MS = 3 * 60 * 1000; // beat is every minute; 3 missed beats = gone

let runId: string | null = null;
let peakRssMb = 0;

const mb = (n: number) => Math.round(n / 1024 / 1024);

function memNow() {
  const m = process.memoryUsage();
  const rss = mb(m.rss);
  if (rss > peakRssMb) peakRssMb = rss;
  return { lastRssMb: rss, peakRssMb, lastHeapMb: mb(m.heapUsed) };
}

export async function startRun(): Promise<void> {
  try {
    const run = await prisma.serverRun.create({
      data: { ...memNow(), commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null },
    });
    runId = run.id;
    const old = await prisma.serverRun.findMany({ orderBy: { bootedAt: 'desc' }, skip: KEEP, select: { id: true } });
    if (old.length) await prisma.serverRun.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
  } catch (e: any) {
    console.error('[server-run] start not recorded:', e?.message);
  }
}

export async function beatRun(): Promise<void> {
  if (!runId) return;
  try {
    await prisma.serverRun.update({ where: { id: runId }, data: { ...memNow(), lastSeenAt: new Date() } });
  } catch (e: any) {
    console.error('[server-run] beat not recorded:', e?.message);
  }
}

export async function stopRun(signal: string): Promise<void> {
  if (!runId) return;
  try {
    await prisma.serverRun.update({
      where: { id: runId },
      data: { ...memNow(), lastSeenAt: new Date(), stoppedAt: new Date(), stopSignal: signal },
    });
  } catch (e: any) {
    console.error('[server-run] stop not recorded:', e?.message);
  }
}

export type RunRow = {
  id: string;
  bootedAt: Date;
  lastSeenAt: Date;
  lastRssMb: number;
  peakRssMb: number;
  lastHeapMb: number;
  commit: string | null;
  stoppedAt: Date | null;
  stopSignal: string | null;
};

export type RunSummary = {
  bootedAt: string;
  lastSeenAt: string;
  upHours: number;
  lastRssMb: number;
  peakRssMb: number;
  commit: string | null;
  ended: string;
};

/**
 * How each run ended. `rows` are newest first. Pure, so it can be tested.
 * - stop recorded: the host stopped it; a different commit on the next run means a deploy.
 * - no stop recorded and still beating: running (the newest run, or the old
 *   instance during a deploy, which overlaps the new one for a short time).
 * - no stop recorded and silent: killed or crashed.
 */
export function describeRuns(rows: RunRow[], now: Date = new Date()): RunSummary[] {
  return rows.map((r, i) => {
    const next = i > 0 ? rows[i - 1] : null; // the run that started after this one
    const alive = now.getTime() - r.lastSeenAt.getTime() < ALIVE_MS;
    let ended: string;
    if (r.stoppedAt) {
      const deploy = !!next && !!next.commit && !!r.commit && next.commit !== r.commit;
      ended = deploy
        ? `stopped by the host for a deploy (${r.stopSignal})`
        : `stopped by the host: restart, settings change or maintenance (${r.stopSignal})`;
    } else if (alive) {
      ended = 'running';
    } else {
      ended = `killed or crashed: no stop signal recorded; memory about a minute before was ${r.lastRssMb} MB`;
    }
    const end = r.stoppedAt ?? r.lastSeenAt;
    return {
      bootedAt: r.bootedAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      upHours: Math.round(((end.getTime() - r.bootedAt.getTime()) / 3_600_000) * 10) / 10,
      lastRssMb: r.lastRssMb,
      peakRssMb: r.peakRssMb,
      commit: r.commit,
      ended,
    };
  });
}

/** The last few runs, newest first, for /api/health. */
export async function recentRuns(limit = 6): Promise<RunSummary[]> {
  const rows = await prisma.serverRun.findMany({ orderBy: { bootedAt: 'desc' }, take: limit });
  return describeRuns(rows);
}
