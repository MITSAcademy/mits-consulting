/**
 * Certificate emails: the Gmail path attaches the PDF, the system fallback does
 * not promise an attachment, learner text is HTML-escaped, the issued/rejected/
 * revoked emails are never parked for a silent later retry (their result is
 * reported to staff), and the "request received" email is parked so it is not lost.
 *
 * ./mailer and ./prisma are mocked, so nothing is sent.  Run:  npx jest studentCertificateEmail
 */

jest.mock('../lib/mailer', () => ({
  sendEmail: jest.fn(),
  safeBuildFromUser: jest.fn(),
}));

jest.mock('../lib/prisma', () => ({
  prisma: { user: { findUnique: jest.fn(), findMany: jest.fn() } },
}));

jest.mock('../lib/notify', () => ({ notifyMany: jest.fn().mockResolvedValue(undefined) }));

import { sendEmail, safeBuildFromUser } from '../lib/mailer';
import { prisma } from '../lib/prisma';
import { notifyMany } from '../lib/notify';
import {
  sendCertificateIssuedEmail,
  sendCertificateRejectedEmail,
  sendCertificateRequestAlert,
  sendCertificateRequestReceivedEmail,
  sendCertificateRevokedEmail,
} from '../lib/studentCertificateEmail';

const send = sendEmail as jest.Mock;
const buildFrom = safeBuildFromUser as jest.Mock;
const findUser = (prisma as any).user.findUnique as jest.Mock;
const findUsers = (prisma as any).user.findMany as jest.Mock;
const notifyManyMock = notifyMany as jest.Mock;

/** Every learner email shows MITS Edge as sender and replies go to info.mitsedge@. */
function expectLearnerIdentity(args: any) {
  expect(args.fromName).toBe('MITS Edge');
  expect(args.replyTo).toBe('info.mitsedge@mitssolution.com');
  if (args.fromUser) expect(args.fromUser.name).toBe('MITS Edge');
}

const PDF = Buffer.from('%PDF-1.3 test');
const FROM_USER = { id: 'u-samita', name: 'MITS Edge', gmailAddress: 'samita@example.com', appPasswordPlain: 'x' };
const issued = { to: 'learner@example.com', name: 'Ana María', courseTitle: 'AWS Cloud', number: 'ME-26-000123', pdf: PDF };

beforeEach(() => {
  jest.clearAllMocks();
  send.mockResolvedValue({ id: 'm1', provider: 'smtp-user' });
  findUsers.mockResolvedValue([]);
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
    expectLearnerIdentity(send.mock.calls[0][0]);
    expectLearnerIdentity(fallback);
  });

  it('uses system mail directly when no App Password is set', async () => {
    withoutAppPassword();
    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].fromUser).toBeUndefined();
    expect(send.mock.calls[0][0].htmlBody).not.toMatch(/attached/i);
    expectLearnerIdentity(send.mock.calls[0][0]);
  });

  it('builds the Gmail sender as "MITS Edge"', async () => {
    withAppPassword();
    await sendCertificateIssuedEmail(issued);
    expect(buildFrom).toHaveBeenCalledWith(expect.objectContaining({ name: 'MITS Edge' }));
    expectLearnerIdentity(send.mock.calls[0][0]);
  });

  it('returns false (never throws) when every path fails', async () => {
    withAppPassword();
    send.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendCertificateIssuedEmail(issued)).resolves.toBe(false);
  });

  it('says a corrected copy replaces the earlier one (same number)', async () => {
    withAppPassword();
    await expect(sendCertificateIssuedEmail({ ...issued, corrected: true })).resolves.toBe(true);
    const args = send.mock.calls[0][0];
    expect(args.subject).toBe('Your updated MITS Edge certificate: AWS Cloud');
    for (const text of [args.body, args.htmlBody]) {
      expect(text).toMatch(/has been updated/);
      expect(text).toMatch(/replaces the one we sent earlier/);
      expect(text).toMatch(/certificate number is unchanged/);
      expect(text).not.toMatch(/Congratulations/);
      expect(text).toContain('ME-26-000123');
    }
    expect(args.attachments[0].filename).toBe('MITS-Edge-Certificate-ME-26-000123.pdf');
    expectLearnerIdentity(args);
  });

  it('a first issue keeps the congratulations wording', async () => {
    withAppPassword();
    await sendCertificateIssuedEmail(issued);
    const args = send.mock.calls[0][0];
    expect(args.subject).toBe('Your MITS Edge certificate: AWS Cloud');
    expect(args.body).toMatch(/Congratulations on completing AWS Cloud/);
    expect(args.body).not.toMatch(/replaces/);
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

describe('sendCertificateRequestReceivedEmail', () => {
  const r = { to: 'l@example.com', name: 'Ana <María>', courseTitle: 'AWS & Cloud' };

  it('confirms the request with the name to be printed, no turnaround promise, MITS Edge identity', async () => {
    withoutAppPassword();
    await expect(sendCertificateRequestReceivedEmail(r)).resolves.toBe(true);
    const args = send.mock.calls[0][0];
    expect(args.to).toBe('l@example.com');
    expectLearnerIdentity(args);
    expect(args.htmlBody).toContain('Ana &lt;María&gt;');
    expect(args.htmlBody).toContain('AWS &amp; Cloud');
    expect(args.htmlBody).toContain('https://mitsedge.com/certificates');
    expect(args.body).toMatch(/our team will review it/i);
    expect(`${args.body} ${args.htmlBody}`).not.toMatch(/(days?|hours?|within|soon)/i);
    expect(args.skipVaibhavCc).toBe(true);
    // Parked for retry when every path is down: nothing else reports it lost.
    expect(args._noPark).toBeUndefined();
  });

  it('never throws', async () => {
    withAppPassword();
    send.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendCertificateRequestReceivedEmail(r)).resolves.toBe(false);
  });
});

describe('sendCertificateRevokedEmail', () => {
  const r = { to: 'l@example.com', name: 'Ana', courseTitle: 'AWS', number: 'ME-26-000123', reason: '<i>issued in error</i>' };

  it('tells the learner, escapes the reason, MITS Edge identity', async () => {
    withAppPassword();
    await expect(sendCertificateRevokedEmail(r)).resolves.toBe(true);
    const args = send.mock.calls[0][0];
    expectLearnerIdentity(args);
    expect(args.subject).toContain('ME-26-000123');
    expect(args.htmlBody).toContain('&lt;i&gt;issued in error&lt;/i&gt;');
    expect(args.htmlBody).not.toContain('<i>');
    expect(args._noPark).toBe(true);
  });

  it('never throws', async () => {
    withAppPassword();
    send.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendCertificateRevokedEmail(r)).resolves.toBe(false);
  });
});

describe('sendCertificateRequestAlert', () => {
  const a = {
    studentName: 'Learner', studentEmail: 'l@example.com', nameOnCertificate: 'Ana <b>',
    courseTitle: 'AWS', learnerNote: null,
  };

  it('goes as system mail to Vaibhav with Samita in CC, and pings approvers in the app', async () => {
    withAppPassword();
    findUser.mockResolvedValue({
      id: 'u-samita', name: 'Samita', email: 'samita@example.com',
      gmailAddress: 'samita@example.com', sendAsAddress: 'samita.sendas@example.com', smtpAppPassword: 'enc',
    });
    findUsers.mockResolvedValue([{ id: 'u1' }, { id: 'u2' }]);

    await sendCertificateRequestAlert(a);

    expect(send).toHaveBeenCalledTimes(1);
    const args = send.mock.calls[0][0];
    expect(args.fromUser).toBeUndefined(); // not from Samita's Gmail
    expect(buildFrom).not.toHaveBeenCalled();
    expect(args.to).toBe('vaibhav.aggarwal@mitssolution.com');
    expect(args.cc).toBe('samita.sendas@example.com');
    expect(args.htmlBody).toContain('Ana &lt;b&gt;');

    const where = findUsers.mock.calls[0][0].where;
    expect(where.active).toBe(true);
    expect(where.role.in).toEqual(expect.arrayContaining(['founder', 'demo_lead']));
    expect(notifyManyMock).toHaveBeenCalledWith(['u1', 'u2'], expect.objectContaining({
      kind: 'certificate_requested',
      link: '/student-certificates',
    }));
  });

  it('never throws, even when notifications and mail both fail', async () => {
    withAppPassword();
    findUsers.mockRejectedValue(new Error('db down'));
    send.mockRejectedValue(new Error('mail down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sendCertificateRequestAlert(a)).resolves.toBeUndefined();
  });
});
