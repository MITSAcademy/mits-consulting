/**
 * Notifies Vaibhav + Samita + sales whenever a new website enquiry arrives.
 *
 * Delivery, in order, so an alert is never silently lost:
 *   1. The mail is written to the EmailOutbox BEFORE any send (write-ahead), so a
 *      Render restart (deploy, memory full) cannot drop it: the retry worker
 *      picks the row up after 10 minutes.
 *   2. Sent from Samita's Gmail App Password when she has one (off the Resend quota).
 *   3. If that fails for ANY reason (revoked/changed App Password, Gmail limit),
 *      sent through the system path (Resend, then SMTP) instead.
 *   4. If every path fails, the row is queued for retry (visible in
 *      /api/health mail.pending) and an ENQUIRY_NOTIFY_FAILED audit row is written.
 */

import { sendEmail, safeBuildFromUser, type SendEmailArgs } from './mailer';
import { holdEmail, markOutboxSent, markOutboxRetry } from './emailOutbox';
import { prisma } from './prisma';

const SALES_EMAIL = process.env.ENQUIRY_NOTIFY_EMAIL || 'mc.sales@mitssolution.com';
const VAIBHAV_EMAIL = 'vaibhav.aggarwal@mitssolution.com';
const PORTAL_URL = process.env.PORTAL_URL || 'https://mits-frontend.onrender.com';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildHtml(enquiry: { name: string; email: string | null; phone: string | null; message: string | null; course: string | null }): string {
  const row = (label: string, value: string | null) => value
    ? `<tr><td style="padding:8px 12px;color:#666;font-size:13px;white-space:nowrap;vertical-align:top;">${label}</td><td style="padding:8px 12px;color:#1a1a1a;font-size:14px;">${escapeHtml(value)}</td></tr>`
    : '';

  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,'Helvetica Neue',sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0;">
  <tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e0e0e0;border-radius:8px;overflow:hidden;">

      <tr><td style="background:#1a1a2e;padding:20px 32px;">
        <span style="color:#ffffff;font-size:17px;font-weight:700;">New Website Enquiry</span>
      </td></tr>

      <tr><td style="padding:28px 32px 8px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #eee;border-radius:6px;">
          ${row('Name', enquiry.name)}
          ${row('Email', enquiry.email)}
          ${row('Phone', enquiry.phone)}
          ${row('Course', enquiry.course)}
          ${row('Message', enquiry.message)}
        </table>
      </td></tr>

      <tr><td style="padding:20px 32px 4px;">
        <p style="margin:0 0 8px;color:#1a1a1a;font-size:14px;font-weight:700;">Next steps</p>
        <ol style="margin:0;padding-left:18px;color:#333;font-size:14px;line-height:1.8;">
          <li>Call/WhatsApp the lead within 24 hours.</li>
          <li>Log the enquiry outcome and schedule a demo if interested.</li>
          <li>Update status in the portal enquiry inbox.</li>
        </ol>
      </td></tr>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td align="center" style="padding:20px 0 28px;">
          <a href="${PORTAL_URL}/demo-intake" style="display:inline-block;background:#1a1a2e;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:700;font-size:14px;">Open enquiry inbox</a>
        </td></tr>
      </table>

    </table>
  </td></tr>
</table>
</body></html>`;
}

type EnquiryForEmail = {
  id?: string; name: string; email: string | null; phone: string | null; message: string | null; course: string | null;
};

export type EnquiryNotifyResult = { ok: boolean; provider?: string; fellBack?: boolean; queued?: boolean; error?: string };

export type PreparedEnquiryNotification = {
  args: SendEmailArgs;
  fromUser?: SendEmailArgs['fromUser'];
  outboxId: string | null;
  label: string;
};

function errText(e: unknown): string {
  const err = e as any;
  return [err?.code, err?.responseCode, err?.message || String(e)].filter(Boolean).join(' ').slice(0, 300);
}

async function auditNotify(action: string, details: string): Promise<void> {
  try {
    await prisma.auditLog.create({ data: { byName: 'System', action, details: details.slice(0, 1000) } });
  } catch { /* audit failure is non-fatal */ }
}

/**
 * Builds the alert and stores it in the outbox before anything is sent.
 * Called before the webhook answers, so the alert survives a restart. Never throws.
 */
export async function prepareEnquiryNotification(enquiry: EnquiryForEmail): Promise<PreparedEnquiryNotification> {
  let samita: { id: string; name: string; gmailAddress: string | null; sendAsAddress: string | null; smtpAppPassword: string | null; email: string } | null = null;
  try {
    samita = await prisma.user.findUnique({
      where: { id: 'u-samita' },
      select: { id: true, name: true, gmailAddress: true, sendAsAddress: true, smtpAppPassword: true, email: true },
    });
  } catch (e) {
    console.error('[enquiry-email] could not load Samita, using the system sender:', errText(e));
  }

  const fromUser = samita?.smtpAppPassword && samita.gmailAddress
    ? safeBuildFromUser({ id: samita.id, name: samita.name, gmailAddress: samita.gmailAddress, smtpAppPassword: samita.smtpAppPassword, sendAsAddress: samita.sendAsAddress })
    : undefined;

  const samitaEmail = samita?.sendAsAddress || samita?.gmailAddress || samita?.email;
  const ccAddresses = [samitaEmail, SALES_EMAIL].filter((e): e is string => !!e && e !== VAIBHAV_EMAIL);

  const args: SendEmailArgs = {
    to: VAIBHAV_EMAIL,
    cc: ccAddresses.join(', ') || undefined,
    // Reply goes straight to the person who enquired.
    replyTo: enquiry.email || undefined,
    subject: `New website enquiry — ${enquiry.name}${enquiry.course ? ` (${enquiry.course})` : ''}`,
    body: `New website enquiry\n\nName: ${enquiry.name}\nEmail: ${enquiry.email || '—'}\nPhone: ${enquiry.phone || '—'}\nCourse: ${enquiry.course || '—'}\nMessage: ${enquiry.message || '—'}\n\nNext steps: call/WhatsApp within 24 hours, log the outcome, schedule a demo if interested.`,
    htmlBody: buildHtml(enquiry),
    skipVaibhavCc: true, // already in to:
  };

  const outboxId = await holdEmail(args);
  return { args, fromUser, outboxId, label: `${enquiry.name}${enquiry.id ? ` (${enquiry.id})` : ''}` };
}

/** Sends a prepared alert: Samita's Gmail, then the system path, then the retry queue. Never throws. */
export async function deliverEnquiryNotification(p: PreparedEnquiryNotification): Promise<EnquiryNotifyResult> {
  let samitaError: string | undefined;

  if (p.fromUser) {
    try {
      const r = await sendEmail({ ...p.args, fromUser: p.fromUser });
      await markOutboxSent(p.outboxId);
      console.log(`[enquiry-email] Sent via Samita Gmail for enquiry: ${p.label}`);
      return { ok: true, provider: r.provider };
    } catch (e) {
      samitaError = errText(e);
      console.error(`[enquiry-email] Samita Gmail failed, falling back to the system sender: ${samitaError}`);
      await auditNotify('ENQUIRY_NOTIFY_FALLBACK', `Enquiry: ${p.label} | Samita Gmail failed: ${samitaError}`);
    }
  }

  try {
    // _noPark: the held outbox row is the retry record; parking would duplicate it.
    const r = await sendEmail({ ...p.args, _noPark: true });
    await markOutboxSent(p.outboxId);
    console.log(`[enquiry-email] Sent via ${r.provider} for enquiry: ${p.label}`);
    return { ok: true, provider: r.provider, fellBack: !!p.fromUser };
  } catch (e) {
    const error = [samitaError && `Samita Gmail: ${samitaError}`, `System: ${errText(e)}`].filter(Boolean).join(' | ');
    console.error(`[enquiry-email] ALL paths failed for enquiry ${p.label}: ${error}`);
    await markOutboxRetry(p.outboxId, error);
    await auditNotify('ENQUIRY_NOTIFY_FAILED', `Enquiry: ${p.label} | ${error} | ${p.outboxId ? 'queued for retry' : 'NOT queued'}`);
    return { ok: false, queued: !!p.outboxId, error };
  }
}

export async function sendEnquiryNotification(enquiry: EnquiryForEmail): Promise<EnquiryNotifyResult> {
  return deliverEnquiryNotification(await prepareEnquiryNotification(enquiry));
}
