/**
 * Mailer: the opt-in sender name and reply-to used by MITS Edge learner emails
 * reach every system path (Resend and the SMTP env-var fallback), and mail that
 * does not ask for them is unchanged.
 *
 * resend, nodemailer and ./prisma are mocked, so nothing is sent.  Run:  npx jest mailerIdentity
 */

const mockResendSend = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: mockResendSend } })),
}));

const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: jest.fn(() => ({ sendMail: mockSendMail })) },
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

jest.mock('../lib/prisma', () => ({ prisma: { auditLog: { create: jest.fn() } } }));

import { sendEmail, withDisplayName } from '../lib/mailer';

const ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV };
  delete process.env.RESEND_API_KEY;
  process.env.SMTP_HOST = 'smtp.example.com';
  process.env.SMTP_USER = 'system@example.com';
  process.env.SMTP_PASS = 'x';
  process.env.SMTP_FROM = '"MITS Consulting Portal" <system@example.com>';
  mockResendSend.mockResolvedValue({ data: { id: 'r1' }, error: null });
  mockSendMail.mockResolvedValue({ messageId: 'm1' });
});

afterAll(() => { process.env = ENV; });

const learner = {
  to: 'learner@example.com',
  subject: 's',
  body: 'b',
  fromName: 'MITS Edge',
  replyTo: 'info.mitsedge@mitssolution.com',
  skipVaibhavCc: true,
  _noPark: true,
};

describe('withDisplayName', () => {
  it('swaps the display name and keeps the address', () => {
    expect(withDisplayName('"MITS Consulting Portal" <a@b.com>', 'MITS Edge')).toBe('"MITS Edge" <a@b.com>');
    expect(withDisplayName('a@b.com', 'MITS Edge')).toBe('"MITS Edge" <a@b.com>');
    expect(withDisplayName('a@b.com', 'Bad "name"\r\n')).toBe('"Bad name" <a@b.com>');
  });
});

describe('Resend path', () => {
  it('passes replyTo when set', async () => {
    process.env.RESEND_API_KEY = 'k';
    await sendEmail(learner);
    const payload = mockResendSend.mock.calls[0][0];
    expect(payload.from).toBe('MITS Edge <info.mitsedge@mitssolution.com>');
    expect(payload.replyTo).toBe('info.mitsedge@mitssolution.com');
  });

  it('sends no replyTo when none was asked for', async () => {
    process.env.RESEND_API_KEY = 'k';
    await sendEmail({ to: 'x@example.com', subject: 's', body: 'b' });
    expect(mockResendSend.mock.calls[0][0]).not.toHaveProperty('replyTo');
  });
});

describe('SMTP env-var fallback', () => {
  it('shows MITS Edge as the sender and sets replyTo when asked', async () => {
    await sendEmail(learner);
    const opts = mockSendMail.mock.calls[0][0];
    expect(opts.from).toBe('"MITS Edge" <system@example.com>');
    expect(opts.replyTo).toBe('info.mitsedge@mitssolution.com');
  });

  it('keeps SMTP_FROM for mail that does not ask for a name', async () => {
    await sendEmail({ to: 'x@example.com', subject: 's', body: 'b', _noPark: true });
    expect(mockSendMail.mock.calls[0][0].from).toBe('"MITS Consulting Portal" <system@example.com>');
  });
});

describe('Gmail (fromUser) path', () => {
  it('uses the fromUser name and passes replyTo', async () => {
    await sendEmail({
      ...learner,
      fromUser: { id: 'u-samita', name: 'MITS Edge', gmailAddress: 'samita@example.com', appPasswordPlain: 'pw' },
    });
    const opts = mockSendMail.mock.calls[0][0];
    expect(opts.from).toBe('"MITS Edge" <samita@example.com>');
    expect(opts.replyTo).toBe('info.mitsedge@mitssolution.com');
  });
});
