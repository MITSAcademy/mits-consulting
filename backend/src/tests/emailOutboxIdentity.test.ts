/**
 * Email outbox: a parked mail keeps its sender display name (and reply-to), so a
 * retried MITS Edge learner email still shows "MITS Edge" as the sender. Mail
 * parked without a name is retried without one, as before.
 *
 * ./prisma and ./mailer are mocked, so nothing is stored or sent.  Run:  npx jest emailOutboxIdentity
 */

jest.mock('../lib/prisma', () => ({
  prisma: {
    emailOutbox: {
      create: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: { create: jest.fn() },
  },
}));

jest.mock('../lib/mailer', () => ({ sendEmail: jest.fn() }));

import { prisma } from '../lib/prisma';
import { sendEmail } from '../lib/mailer';
import { parkEmail, drainOutbox } from '../lib/emailOutbox';

const db = (prisma as any).emailOutbox;
const send = sendEmail as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  db.create.mockResolvedValue({});
  db.update.mockResolvedValue({});
  db.updateMany.mockResolvedValue({ count: 1 });
  send.mockResolvedValue({ id: 'm1', provider: 'smtp-system' });
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 'o1', to: 'learner@example.com', cc: null, bcc: null, subject: 's', body: 'b', htmlBody: null,
  replyTo: 'info.mitsedge@mitssolution.com', fromName: 'MITS Edge', skipVaibhavCc: true,
  status: 'PENDING', attempts: 0, ...over,
});

describe('parkEmail', () => {
  it('stores the sender name and reply-to', async () => {
    await parkEmail(
      { to: 'learner@example.com', subject: 's', body: 'b', fromName: 'MITS Edge', replyTo: 'info.mitsedge@mitssolution.com' },
      new Error('down'),
    );
    expect(db.create.mock.calls[0][0].data).toMatchObject({
      fromName: 'MITS Edge',
      replyTo: 'info.mitsedge@mitssolution.com',
    });
  });

  it('stores null when no sender name was asked for', async () => {
    await parkEmail({ to: 'x@example.com', subject: 's', body: 'b' }, new Error('down'));
    expect(db.create.mock.calls[0][0].data.fromName).toBeNull();
  });
});

describe('drainOutbox', () => {
  it('retries with the stored sender name and reply-to, without re-parking', async () => {
    db.findMany.mockResolvedValue([row()]);
    await drainOutbox();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ fromName: 'MITS Edge', replyTo: 'info.mitsedge@mitssolution.com', _noPark: true }),
    );
  });

  it('retries a mail parked without a name with none', async () => {
    db.findMany.mockResolvedValue([row({ fromName: null, replyTo: null })]);
    await drainOutbox();
    expect(send.mock.calls[0][0].fromName).toBeUndefined();
  });
});
