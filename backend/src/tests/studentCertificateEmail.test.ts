/**
 * Certificate emails: the Gmail path attaches the PDF, the system fallback does
 * not promise an attachment, learner text is HTML-escaped, and learner emails
 * are never parked for a silent later retry.
 *
 * ./mailer and ./prisma are mocked, so nothing is sent.  Run:  npx jest studentCertificateEmail
 */

jest.mock('../lib/mailer', () => ({
  sendEmail: jest.fn(),
  safeBuildFromUser: jest.fn(),
}));

jest.mock('../lib/prisma', () => ({
  prisma: { user: { findUnique: jest.fn() } },
}));

import { sendEmail, safeBuildFromUser } from '../lib/mailer';
import { prisma } from '../lib/prisma';
import {
  sendCertificateIssuedEmail,
  sendCertificateRejectedEmail,
} from '../lib/studentCertificateEmail';

const send = sendEmail as jest.Mock;
const buildFrom = safeBuildFromUser as jest.Mock;
const findUser = (prisma as any).user.findUnique as jest.Mock;

const PDF = Buffer.from('%PDF-1.3 test');
const FROM_USER = { id: 'u-samita', name: 'MITS Edge', gmailAddress: 'samita@example.com', appPasswordPlain: 'x' };
const issued = { to: 'learner@example.com', name: 'Ana María', courseTitle: 'AWS Cloud', number: 'ME-26-000123', pdf: PDF };

beforeEach(() => {
  jest.clearAllMocks();
  send.mockResolvedValue({ id: 'm1', provider: 'smtp-user' });
});

function withAppPassword() {
  findUser.mockResolvedValue({
    id: 'u-samita', name: 'Samita', email: 'samita@example.com',
    gmailAddress: 'samita@example.com', sendAsAddress: null, smtpAppPassword: 'enc',
  });
  buildFrom.mockReturnValue(FROM_USER);
}

function withoutAppPassword() {
  findUser.mockResolvedValue({
    id: 'u-samita', name: 'Samita', email: 'samita@example.com',
    gmailAddress: null, sendAsAddress: null, smtpAppPassword: null,
  });
  buildFrom.mockReturnValue(undefined);
}

describe('sendCertificateIssuedEmail', () => {
  it('sends from Samita\'s Gmail with the PDF attached and says so', async () => {
    withAppPassword();
    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(true);

    expect(send).toHaveBeenCalledTimes(1);
    const args = send.mock.calls[0][0];
    expect(args.fromUser).toEqual(FROM_USER);
    expect(args.to).toBe('learner@example.com');
    expect(args.attachments).toEqual([
      { filename: 'MITS-Edge-Certificate-ME-26-000123.pdf', content: PDF, contentType: 'application/pdf' },
    ]);
    expect(args.htmlBody).toMatch(/attached/);
    expect(args.body).toMatch(/attached/);
    expect(args.skipVaibhavCc).toBe(true);
    expect(args._noPark).toBe(true);
  });

  it('falls back to system mail without promising an attachment when Gmail fails', async () => {
    withAppPassword();
    send.mockRejectedValueOnce(new Error('535 bad credentials')).mockResolvedValueOnce({ id: 'm2', provider: 'smtp-system' });
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(true);

    expect(send).toHaveBeenCalledTimes(2);
    const fallback = send.mock.calls[1][0];
    expect(fallback.fromUser).toBeUndefined();
    expect(fallback.htmlBody).not.toMatch(/attached/i);
    expect(fallback.body).not.toMatch(/attached/i);
    expect(fallback.htmlBody).toContain('https://mitsedge.com/certificates');
    expect(fallback.htmlBody).toContain('certificate-verification?no=ME-26-000123');
    expect(fallback._noPark).toBe(true);
  });

  it('uses system mail directly when no App Password is set', async () => {
    withoutAppPassword();
    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].fromUser).toBeUndefined();
    expect(send.mock.calls[0][0].htmlBody).not.toMatch(/attached/i);
  });

  it('returns false (never throws) when every path fails', async () => {
    withAppPassword();
    send.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(false);
  });

  it('HTML-escapes the learner name and course title', async () => {
    withAppPassword();
    await sendCertificateIssuedEmail({ ...issued, name: '<script>alert(1)</script>', courseTitle: 'A & B "C"' });
    const html: string = send.mock.calls[0][0].htmlBody;
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('A &amp; B &quot;C&quot;');
  });
});

describe('sendCertificateRejectedEmail', () => {
  it('escapes the reason and is not parked, so false really means not sent', async () => {
    withAppPassword();
    await expect(
      sendCertificateRejectedEmail({ to: 'l@example.com', name: 'Ana', courseTitle: 'AWS', reason: '<b>not finished</b>' }),
    ).resolves.toBe(true);
    const args = send.mock.calls[0][0];
    expect(args.htmlBody).toContain('&lt;b&gt;not finished&lt;/b&gt;');
    expect(args._noPark).toBe(true);

    send.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      sendCertificateRejectedEmail({ to: 'l@example.com', name: 'Ana', courseTitle: 'AWS', reason: 'x' }),
    ).resolves.toBe(false);
  });
});
