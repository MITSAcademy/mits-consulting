/**
 * Emails for the MITS Edge certificate flow.
 *
 * Learner mail goes out from Samita's Gmail App Password where available (same
 * as the purchase receipt), falling back to system mail. Every learner email
 * shows "MITS Edge" as the sender and replies go to info.mitsedge@ on every
 * path (Gmail, SMTP fallback, Resend). Staff alerts go as system mail. Only the Gmail/SMTP
 * paths carry attachments — Resend drops them — so every learner email also
 * links to the download and verification pages and never relies on the PDF
 * being attached.
 *
 * None of these throw: a mail failure must never undo an issued certificate.
 */

import { sendEmail, safeBuildFromUser, SendEmailArgs } from './mailer';
import { prisma } from './prisma';
import { verifyUrlFor } from './studentCertificatePdf';
import { notifyMany } from './notify';
import { CERTIFICATE_STAFF_ROLES } from './studentCertificates';

const VAIBHAV_EMAIL = 'vaibhav.aggarwal@mitssolution.com';
const PORTAL_URL = process.env.PORTAL_URL || 'https://mits-frontend.onrender.com';
const CERTIFICATES_URL = 'https://mitsedge.com/certificates';
const BRAND = '#0A4A7F';

/** Sender identity for every learner certificate email, whichever path sends it. */
export const LEARNER_FROM_NAME = 'MITS Edge';
export const LEARNER_REPLY_TO = 'info.mitsedge@mitssolution.com';
const learnerIdentity = { fromName: LEARNER_FROM_NAME, replyTo: LEARNER_REPLY_TO } as const;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function samita() {
  return prisma.user.findUnique({
    where: { id: 'u-samita' },
    select: { id: true, name: true, email: true, gmailAddress: true, sendAsAddress: true, smtpAppPassword: true },
  });
}

/**
 * Learner mail: via Samita's Gmail when possible (shown as "MITS Edge"),
 * otherwise system mail, always with the MITS Edge sender name and reply-to.
 * True when a send succeeded; throws when every path failed.
 */
async function sendLearnerMail(args: SendEmailArgs, fallbackArgs: SendEmailArgs = args): Promise<boolean> {
  args = { ...args, ...learnerIdentity };
  fallbackArgs = { ...fallbackArgs, ...learnerIdentity };
  const s = await samita();
  const fromUser = s?.smtpAppPassword && s.gmailAddress
    ? safeBuildFromUser({
        id: s.id,
        name: LEARNER_FROM_NAME,
        gmailAddress: s.gmailAddress,
        smtpAppPassword: s.smtpAppPassword,
        sendAsAddress: s.sendAsAddress,
      })
    : undefined;

  if (fromUser) {
    try {
      await sendEmail({ ...args, fromUser });
      return true;
    } catch (e) {
      console.error('[certificate-email] Gmail send failed, falling back:', e);
    }
  }
  await sendEmail(fallbackArgs);
  return true;
}

function learnerShell(title: string, inner: string): string {
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f5f5f5;font-family:Arial,'Helvetica Neue',sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border:1px solid #e0e0e0;border-radius:8px;overflow:hidden;">
<tr><td style="background:${BRAND};padding:20px 32px;color:#ffffff;font-size:17px;font-weight:700;">${escapeHtml(title)}</td></tr>
<tr><td style="padding:28px 32px;color:#1a1a1a;font-size:14px;line-height:1.6;">
${inner}
</td></tr></table></td></tr></table></body></html>`;
}

export interface CertificateIssuedEmail {
  to: string;
  name: string;
  courseTitle: string;
  number: string;
  pdf: Buffer;
  /** A corrected copy (same number) that replaces the PDF sent earlier. */
  corrected?: boolean;
}

/** Sends the issued certificate. Returns true only when an email actually went out. */
export async function sendCertificateIssuedEmail(c: CertificateIssuedEmail): Promise<boolean> {
  try {
    const verifyUrl = verifyUrlFor(c.number);
    const filename = `MITS-Edge-Certificate-${c.number}.pdf`;
    const subject = c.corrected
      ? `Your updated MITS Edge certificate: ${c.courseTitle}`
      : `Your MITS Edge certificate: ${c.courseTitle}`;
    // A corrected copy says so first, so the learner knows the earlier PDF is out of date.
    const replaces =
      'This copy replaces the one we sent earlier; the certificate number is unchanged. Please use this version from now on.';
    const opening = c.corrected
      ? `Your MITS Edge certificate of completion for ${c.courseTitle} has been updated. ${replaces}`
      : `Congratulations on completing ${c.courseTitle}. Your MITS Edge certificate of completion has been issued.`;
    const openingHtml = c.corrected
      ? `Your MITS Edge certificate of completion for <strong>${escapeHtml(c.courseTitle)}</strong> has been updated. ${replaces}`
      : `Congratulations on completing <strong>${escapeHtml(c.courseTitle)}</strong>. Your MITS Edge certificate of completion has been issued.`;

    const build = (attached: boolean): SendEmailArgs => {
      const pdfLine = attached
        ? 'Your certificate is attached to this email as a PDF. You can also download it any time from your account'
        : 'You can download your certificate (PDF) any time from your account';
      return {
        to: c.to,
        subject,
        body: `Hi ${c.name},\n\n${opening}\n\nCertificate number: ${c.number}\n\n${pdfLine}: ${CERTIFICATES_URL}\n\nAnyone, such as an employer, can check it at: ${verifyUrl}\n\nThank you,\nMITS Edge`,
        htmlBody: learnerShell(c.corrected ? 'Your certificate has been updated' : 'Your certificate is ready', `
<p style="margin:0 0 14px;">Hi ${escapeHtml(c.name)},</p>
<p style="margin:0 0 14px;">${openingHtml}</p>
<p style="margin:0 0 14px;">Certificate number: <strong>${escapeHtml(c.number)}</strong></p>
<p style="margin:0 0 14px;">${escapeHtml(pdfLine)} on the <a href="${CERTIFICATES_URL}" style="color:${BRAND};">My Certificates page</a>.</p>
<p style="margin:0 0 14px;">Anyone, such as an employer, can check it on our <a href="${escapeHtml(verifyUrl)}" style="color:${BRAND};">certificate verification page</a>.</p>
<p style="margin:0;">Thank you,<br/>MITS Edge</p>`),
        attachments: [{ filename, content: c.pdf, contentType: 'application/pdf' }],
        skipVaibhavCc: true,
        // Not parked for retry: emailSentAt must mean "sent", and staff can resend.
        _noPark: true,
      };
    };

    // The Gmail path always attaches. The system fallback may go via Resend,
    // which drops attachments, so its wording does not promise one.
    return await sendLearnerMail(build(true), build(false));
  } catch (e) {
    console.error('[certificate-email] Failed to send issued certificate:', e);
    return false;
  }
}

export interface CertificateRejectedEmail {
  to: string;
  name: string;
  courseTitle: string;
  reason: string;
}

/** Tells the learner why a request was not approved. Returns true when sent. */
export async function sendCertificateRejectedEmail(r: CertificateRejectedEmail): Promise<boolean> {
  try {
    const subject = `About your MITS Edge certificate request: ${r.courseTitle}`;
    return await sendLearnerMail({
      to: r.to,
      subject,
      body: `Hi ${r.name},\n\nWe could not issue your certificate for ${r.courseTitle} yet.\n\nReason: ${r.reason}\n\nOnce this is sorted out you can apply again from ${CERTIFICATES_URL}. If you have any questions, just reply to this email.\n\nThank you,\nMITS Edge`,
      htmlBody: learnerShell('About your certificate request', `
<p style="margin:0 0 14px;">Hi ${escapeHtml(r.name)},</p>
<p style="margin:0 0 14px;">We could not issue your certificate for <strong>${escapeHtml(r.courseTitle)}</strong> yet.</p>
<p style="margin:0 0 14px;padding:12px 14px;background:#f4f7fb;border-left:3px solid ${BRAND};">${escapeHtml(r.reason)}</p>
<p style="margin:0 0 14px;">Once this is sorted out you can apply again from the <a href="${CERTIFICATES_URL}" style="color:${BRAND};">My Certificates page</a>. If you have any questions, just reply to this email.</p>
<p style="margin:0;">Thank you,<br/>MITS Edge</p>`),
      skipVaibhavCc: true,
      // Not parked: the staff app says "not emailed" on false, so false must
      // mean nothing will go out later either.
      _noPark: true,
    });
  } catch (e) {
    console.error('[certificate-email] Failed to send rejection:', e);
    return false;
  }
}

export interface CertificateRequestAlert {
  studentName: string;
  studentEmail: string;
  nameOnCertificate: string;
  courseTitle: string;
  learnerNote?: string | null;
  reapplied?: boolean;
}

/**
 * Staff alert that a learner applied: system mail to Vaibhav with Samita in CC
 * (not from Samita's Gmail), plus an in-app notification for every active staff
 * member who can approve. Never throws.
 */
export async function sendCertificateRequestAlert(a: CertificateRequestAlert): Promise<void> {
  const label = a.reapplied ? 'Certificate re-requested' : 'Certificate requested';
  try {
    const approvers = await prisma.user.findMany({
      where: { active: true, role: { in: CERTIFICATE_STAFF_ROLES as any } },
      select: { id: true },
    });
    await notifyMany(approvers.map((u) => u.id), {
      kind: 'certificate_requested',
      title: `${label}: ${a.nameOnCertificate}`,
      body: a.courseTitle,
      link: '/student-certificates',
    });
  } catch (e) {
    console.error('[certificate-email] Failed to create in-app notifications:', e);
  }
  try {
    const s = await samita();
    const samitaEmail = s?.sendAsAddress || s?.gmailAddress || s?.email;
    const cc = [samitaEmail].filter((e): e is string => !!e && e !== VAIBHAV_EMAIL);
    const link = `${PORTAL_URL}/student-certificates`;

    const row = (k: string, v: string) =>
      `<tr><td style="padding:8px 12px;color:#666;font-size:13px;white-space:nowrap;vertical-align:top;">${k}</td><td style="padding:8px 12px;color:#1a1a1a;font-size:14px;">${escapeHtml(v)}</td></tr>`;

    await sendEmail({
      to: VAIBHAV_EMAIL,
      cc: cc.join(', ') || undefined,
      subject: `${label} — ${a.nameOnCertificate} (${a.courseTitle})`,
      body: `${label}\n\nName on certificate: ${a.nameOnCertificate}\nAccount: ${a.studentName} (${a.studentEmail})\nCourse: ${a.courseTitle}${a.learnerNote ? `\nNote: ${a.learnerNote}` : ''}\n\nConfirm the learner completed the course, then approve or reject: ${link}`,
      htmlBody: `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f5f5f5;font-family:Arial,'Helvetica Neue',sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e0e0e0;border-radius:8px;overflow:hidden;">
<tr><td style="background:${BRAND};padding:20px 32px;color:#ffffff;font-size:17px;font-weight:700;">${escapeHtml(label)}</td></tr>
<tr><td style="padding:24px 32px 8px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #eee;border-radius:6px;">
${row('Name on certificate', a.nameOnCertificate)}
${row('Account', `${a.studentName} (${a.studentEmail})`)}
${row('Course', a.courseTitle)}
${a.learnerNote ? row('Note', a.learnerNote) : ''}
</table>
<p style="font-size:13px;color:#444;margin:16px 0 0;">Confirm the learner completed the course before approving.</p>
</td></tr>
<tr><td align="center" style="padding:20px 0 28px;">
<a href="${link}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:700;font-size:14px;">Review in hub</a>
</td></tr></table></td></tr></table></body></html>`,
      skipVaibhavCc: true, // already the recipient
    });
  } catch (e) {
    console.error('[certificate-email] Failed to send staff alert:', e);
  }
}

export interface CertificateRequestReceivedEmail {
  to: string;
  name: string; // the name to be printed
  courseTitle: string;
}

/** Tells the learner their request arrived. No promised turnaround. Never throws. */
export async function sendCertificateRequestReceivedEmail(r: CertificateRequestReceivedEmail): Promise<boolean> {
  try {
    return await sendLearnerMail({
      to: r.to,
      subject: `We have received your certificate request: ${r.courseTitle}`,
      body: `Hello,\n\nWe have received your request for a MITS Edge certificate of completion.\n\nCourse: ${r.courseTitle}\nName to be printed: ${r.name}\n\nOur team will review it. You can see its status any time at ${CERTIFICATES_URL}. If the name is not right, just reply to this email.\n\nThank you,\nMITS Edge`,
      htmlBody: learnerShell('Certificate request received', `
<p style="margin:0 0 14px;">Hello,</p>
<p style="margin:0 0 14px;">We have received your request for a MITS Edge certificate of completion.</p>
<p style="margin:0 0 4px;">Course: <strong>${escapeHtml(r.courseTitle)}</strong></p>
<p style="margin:0 0 14px;">Name to be printed: <strong>${escapeHtml(r.name)}</strong></p>
<p style="margin:0 0 14px;">Our team will review it. You can see its status any time on the <a href="${CERTIFICATES_URL}" style="color:${BRAND};">My Certificates page</a>. If the name is not right, just reply to this email.</p>
<p style="margin:0;">Thank you,<br/>MITS Edge</p>`),
      skipVaibhavCc: true,
      // Parked for retry when every path is down (unlike the other learner
      // emails): it has no attachment, nothing records it as sent, and nobody
      // would otherwise learn it was lost. The outbox keeps the MITS Edge
      // sender name and reply-to for the retry.
    });
  } catch (e) {
    console.error('[certificate-email] Failed to send request received:', e);
    return false;
  }
}

export interface CertificateRevokedEmail {
  to: string;
  name: string;
  courseTitle: string;
  number: string;
  reason: string;
}

/** Tells the learner their certificate was revoked, with the reason. Never throws. */
export async function sendCertificateRevokedEmail(r: CertificateRevokedEmail): Promise<boolean> {
  try {
    return await sendLearnerMail({
      to: r.to,
      subject: `Your MITS Edge certificate ${r.number} has been revoked`,
      body: `Hi ${r.name},\n\nYour MITS Edge certificate ${r.number} for ${r.courseTitle} has been revoked and no longer shows as valid on our verification page.\n\nReason: ${r.reason}\n\nIf you have any questions, just reply to this email.\n\nThank you,\nMITS Edge`,
      htmlBody: learnerShell('Your certificate has been revoked', `
<p style="margin:0 0 14px;">Hi ${escapeHtml(r.name)},</p>
<p style="margin:0 0 14px;">Your MITS Edge certificate <strong>${escapeHtml(r.number)}</strong> for <strong>${escapeHtml(r.courseTitle)}</strong> has been revoked and no longer shows as valid on our verification page.</p>
<p style="margin:0 0 14px;padding:12px 14px;background:#f4f7fb;border-left:3px solid ${BRAND};">${escapeHtml(r.reason)}</p>
<p style="margin:0 0 14px;">If you have any questions, just reply to this email.</p>
<p style="margin:0;">Thank you,<br/>MITS Edge</p>`),
      skipVaibhavCc: true,
      _noPark: true,
    });
  } catch (e) {
    console.error('[certificate-email] Failed to send revocation notice:', e);
    return false;
  }
}
