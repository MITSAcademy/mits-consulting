/**
 * Website enquiry alert: never silently lost.
 *  - held in the outbox before any send (survives a restart)
 *  - Samita's Gmail first; ANY failure there falls back to the system sender
 *  - every path failing leaves the row queued for retry + an audit row
 *
 * ./prisma and ./mailer are mocked, so nothing is stored or sent.  Run:  npx jest enquiryNotify
 */

jest.mock('../lib/prisma', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    emailOutbox: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}));

jest.mock('../lib/mailer', () => ({
  sendEmail: jest.fn(),
  safeBuildFromUser: jest.fn(),
}));

import { prisma } from '../lib/prisma';
import { sendEmail, safeBuildFromUser } from '../lib/mailer';
import { sendEnquiryNotification, prepareEnquiryNotification } from '../lib/enquiryEmail';

const db = prisma as any;
const send = sendEmail as jest.Mock;
const buildFrom = safeBuildFromUser as jest.Mock;

const SAMITA_FROM = { id: 'u-samita', name: 'Samita Gupta', gmailAddress: 'samita@example.test', appPasswordPlain: 'x' };
const enquiry = { id: 'e1', name: 'Test Lead', email: 'lead@example.com', phone: '+14165550123', message: null, course: 'Python' };

beforeEach(() => {
  jest.clearAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  db.user.findUnique.mockResolvedValue({
    id: 'u-samita', name: 'Samita Gupta', gmailAddress: 'samita@example.test', sendAsAddress: null,
    smtpAppPassword: 'enc', email: 'samita@example.test',
  });
  buildFrom.mockReturnValue(SAMITA_FROM);
  db.emailOutbox.create.mockResolvedValue({ id: 'o1' });
  db.emailOutbox.update.mockResolvedValue({});
  db.auditLog.create.mockResolvedValue({});
});

const outboxStatuses = () => db.emailOutbox.update.mock.calls.map((c: any[]) => c[0].data.status);
const auditActions = () => db.auditLog.create.mock.calls.map((c: any[]) => c[0].data.action);

describe('enquiry alert', () => {
  it('is stored in the outbox as SENDING before any send', async () => {
    const order: string[] = [];
    db.emailOutbox.create.mockImplementation(async () => { order.push('hold'); return { id: 'o1' }; });
    send.mockImplementation(async () => { order.push('send'); return { id: 'm', provider: 'smtp-user' }; });

    await sendEnquiryNotification(enquiry);

    expect(order).toEqual(['hold', 'send']);
    expect(db.emailOutbox.create.mock.calls[0][0].data).toMatchObject({
      status: 'SENDING', to: 'vaibhav.aggarwal@mitssolution.com', replyTo: 'lead@example.com', skipVaibhavCc: true,
    });
  });

  it('prepare alone holds the mail and sends nothing (the route answers after this)', async () => {
    const p = await prepareEnquiryNotification(enquiry);
    expect(p.outboxId).toBe('o1');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends from Samita when her Gmail works, and closes the outbox row', async () => {
    send.mockResolvedValue({ id: 'm', provider: 'smtp-user' });

    const r = await sendEnquiryNotification(enquiry);

    expect(r).toEqual({ ok: true, provider: 'smtp-user' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].fromUser).toBe(SAMITA_FROM);
    expect(send.mock.calls[0][0].replyTo).toBe('lead@example.com');
    expect(outboxStatuses()).toEqual(['SENT']);
    expect(auditActions()).toEqual([]);
  });

  it('falls back to the system sender when Samita Gmail fails (e.g. revoked App Password)', async () => {
    send
      .mockRejectedValueOnce(Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 }))
      .mockResolvedValueOnce({ id: 'm2', provider: 'resend' });

    const r = await sendEnquiryNotification(enquiry);

    expect(r).toEqual({ ok: true, provider: 'resend', fellBack: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].fromUser).toBeUndefined();
    expect(send.mock.calls[1][0]._noPark).toBe(true); // the held row is the retry record
    expect(outboxStatuses()).toEqual(['SENT']);
    expect(auditActions()).toEqual(['ENQUIRY_NOTIFY_FALLBACK']);
    expect(db.auditLog.create.mock.calls[0][0].data.details).toContain('EAUTH');
  });

  it('queues the held row for retry and audits when every path fails', async () => {
    send.mockRejectedValueOnce(new Error('Invalid login')).mockRejectedValueOnce(new Error('resend and smtp down'));

    const r = await sendEnquiryNotification(enquiry);

    expect(r.ok).toBe(false);
    expect(r.queued).toBe(true);
    expect(r.error).toContain('Samita Gmail: Invalid login');
    expect(r.error).toContain('System: resend and smtp down');
    const retry = db.emailOutbox.update.mock.calls[0][0];
    expect(retry.where).toEqual({ id: 'o1' });
    expect(retry.data).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(auditActions()).toEqual(['ENQUIRY_NOTIFY_FALLBACK', 'ENQUIRY_NOTIFY_FAILED']);
  });

  it('uses only the system sender when Samita has no App Password', async () => {
    buildFrom.mockReturnValue(undefined);
    db.user.findUnique.mockResolvedValue({ id: 'u-samita', name: 'Samita', gmailAddress: null, sendAsAddress: null, smtpAppPassword: null, email: 'samita@example.test' });
    send.mockResolvedValue({ id: 'm', provider: 'resend' });

    const r = await sendEnquiryNotification(enquiry);

    expect(r).toEqual({ ok: true, provider: 'resend', fellBack: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].fromUser).toBeUndefined();
    expect(send.mock.calls[0][0].cc).toContain('samita@example.test');
  });

  it('still sends when the outbox cannot be written', async () => {
    db.emailOutbox.create.mockRejectedValue(new Error('db down'));
    send.mockResolvedValue({ id: 'm', provider: 'smtp-user' });

    const r = await sendEnquiryNotification(enquiry);

    expect(r.ok).toBe(true);
    expect(db.emailOutbox.update).not.toHaveBeenCalled();
  });

  it('still sends when Samita cannot be loaded', async () => {
    db.user.findUnique.mockRejectedValue(new Error('db blip'));
    buildFrom.mockReturnValue(undefined);
    send.mockResolvedValue({ id: 'm', provider: 'resend' });

    const r = await sendEnquiryNotification(enquiry);

    expect(r.ok).toBe(true);
    expect(send.mock.calls[0][0].cc).toContain('mc.sales@mitssolution.com');
  });

  it('never throws, even if the audit write fails', async () => {
    send.mockRejectedValue(new Error('down'));
    db.auditLog.create.mockRejectedValue(new Error('audit down'));
    await expect(sendEnquiryNotification(enquiry)).resolves.toMatchObject({ ok: false });
  });
});
