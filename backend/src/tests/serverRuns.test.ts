/**
 * /api/health "runs": how each start of the server ended.
 * ./prisma is mocked: nothing is stored.  Run:  npx jest serverRuns
 */
jest.mock('../lib/prisma', () => ({
  prisma: { serverRun: { create: jest.fn(), update: jest.fn(), findMany: jest.fn(), deleteMany: jest.fn() } },
}));

import { prisma } from '../lib/prisma';
import { describeRuns, startRun, beatRun, stopRun, type RunRow } from '../lib/serverRuns';

const now = new Date('2026-12-09T12:00:00Z');
const at = (iso: string) => new Date(iso);
const row = (o: Partial<RunRow>): RunRow => ({
  id: 'r', bootedAt: at('2026-12-08T00:00:00Z'), lastSeenAt: at('2026-12-08T06:00:00Z'),
  lastRssMb: 300, peakRssMb: 310, lastHeapMb: 35, commit: 'aaaaaaa', stoppedAt: null, stopSignal: null, ...o,
});

describe('describeRuns', () => {
  it('the newest run that is still beating is running', () => {
    const [r] = describeRuns([row({ bootedAt: at('2026-12-09T04:00:00Z'), lastSeenAt: at('2026-12-09T11:59:30Z') })], now);
    expect(r.ended).toBe('running');
    expect(r.upHours).toBe(8);
  });

  it('a run with no stop recorded that went silent was killed or crashed, with its last memory', () => {
    const rows = [
      row({ bootedAt: at('2026-12-09T04:00:00Z'), lastSeenAt: at('2026-12-09T11:59:30Z') }),
      row({ lastRssMb: 498, lastSeenAt: at('2026-12-09T03:59:00Z') }),
    ];
    expect(describeRuns(rows, now)[1].ended).toMatch(/^killed or crashed: .* 498 MB$/);
  });

  it('a recorded stop followed by a different commit is a deploy', () => {
    const rows = [
      row({ commit: 'bbbbbbb', bootedAt: at('2026-12-09T04:00:00Z'), lastSeenAt: at('2026-12-09T11:59:30Z') }),
      row({ stoppedAt: at('2026-12-09T04:01:00Z'), stopSignal: 'SIGTERM' }),
    ];
    expect(describeRuns(rows, now)[1].ended).toBe('stopped by the host for a deploy (SIGTERM)');
  });

  it('a recorded stop followed by the same commit is a restart, not a deploy', () => {
    const rows = [
      row({ bootedAt: at('2026-12-09T04:00:00Z'), lastSeenAt: at('2026-12-09T11:59:30Z') }),
      row({ stoppedAt: at('2026-12-09T04:01:00Z'), stopSignal: 'SIGTERM' }),
    ];
    expect(describeRuns(rows, now)[1].ended).toMatch(/^stopped by the host: restart/);
  });

  it('the old instance still beating during a deploy is not called killed', () => {
    const rows = [
      row({ commit: 'bbbbbbb', bootedAt: at('2026-12-09T11:58:00Z'), lastSeenAt: at('2026-12-09T11:59:30Z') }),
      row({ lastSeenAt: at('2026-12-09T11:59:00Z') }),
    ];
    expect(describeRuns(rows, now)[1].ended).toBe('running');
  });
});

describe('recording a run', () => {
  const run = prisma.serverRun as unknown as Record<'create' | 'update' | 'findMany' | 'deleteMany', jest.Mock>;

  it('never throws when the database is down, and writes nothing before a start is recorded', async () => {
    run.create.mockRejectedValueOnce(new Error('db down'));
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(startRun()).resolves.toBeUndefined();
    await beatRun();
    await stopRun('SIGTERM');
    expect(run.update).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('records the start, the beat and the stop signal', async () => {
    run.create.mockResolvedValueOnce({ id: 'run1' });
    run.findMany.mockResolvedValueOnce([]);
    await startRun();
    run.update.mockResolvedValue({});
    await beatRun();
    await stopRun('SIGTERM');
    expect(run.update).toHaveBeenCalledTimes(2);
    const last = run.update.mock.calls[1][0];
    expect(last.where).toEqual({ id: 'run1' });
    expect(last.data.stopSignal).toBe('SIGTERM');
    expect(last.data.stoppedAt).toBeInstanceOf(Date);
    expect(last.data.lastRssMb).toBeGreaterThan(0);
  });
});
