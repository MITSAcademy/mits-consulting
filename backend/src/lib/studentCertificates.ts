/**
 * Shared helpers for MITS Edge certificates: numbering, lookup normalisation,
 * validation and the shapes sent to learners and staff.
 */
import { z } from 'zod';
import { prisma } from './prisma';
import { courseLengthAtPurchase } from './courseCatalog';
import { buildStudentCertificatePdf, verifyUrlFor } from './studentCertificatePdf';

export const CERTIFICATE_STATUSES = ['REQUESTED', 'ISSUED', 'REJECTED', 'REVOKED'] as const;
export type CertificateStatus = (typeof CERTIFICATE_STATUSES)[number];

export const PREVIEW_NUMBER = 'ME-PREVIEW';

/**
 * Staff roles that may open, approve, reject, correct and revoke certificates.
 * demo_lead is Samita, the signatory printed on the certificate.
 */
export const CERTIFICATE_STAFF_ROLES = ['founder', 'manager', 'lead', 'account_manager', 'sales_closer', 'demo_lead'];

/** "ME-26-000123" from the issue year and a sequence value. */
export function formatCertificateNumber(seq: number | bigint, issuedAt: Date = new Date()): string {
  const yy = String(issuedAt.getUTCFullYear() % 100).padStart(2, '0');
  return `ME-${yy}-${String(seq).padStart(6, '0')}`;
}

/**
 * Takes the next value from the Postgres sequence created in the migration.
 * Gaps in the numbering are expected: Postgres never hands a sequence value out
 * twice, even when the transaction that took it fails or is rolled back, and a
 * number is never reused. Numbers are unique, not contiguous.
 */
export async function nextCertificateNumber(issuedAt: Date = new Date()): Promise<string> {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`SELECT nextval('"StudentCertificate_number_seq"') AS n`;
  return formatCertificateNumber(rows[0].n, issuedAt);
}

/**
 * Canonical form of a number typed by a person: trimmed, upper case, and the
 * dashes optional ("me26000123" -> "ME-26-000123"). Anything not shaped like a
 * certificate number is returned trimmed and upper-cased, and simply won't match.
 */
export function normaliseCertificateNumber(input: string): string {
  const upper = input.trim().toUpperCase();
  const compact = upper.replace(/[\s\-–—]/g, '');
  const m = /^ME(\d{2})(\d{6,})$/.exec(compact);
  return m ? `ME-${m[1]}-${m[2]}` : upper;
}

// Name rule, identical on the Hub and mitsedge.com: A–Z/a–z plus the Latin-1
// accented letters the built-in PDF fonts (Helvetica/Times) can print
// (À-Ö Ø-ö ø-ÿ), spaces, and . ' - , ; 2–80 characters; at least one letter.
const NAME_LETTER = "A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF";
export const NAME_RE = new RegExp(`^[${NAME_LETTER} .',-]+$`);
const HAS_LETTER_RE = new RegExp(`[${NAME_LETTER}]`);
export const NAME_RULE_MESSAGE = 'Please write your name in English letters, as it should appear on the certificate.';

/**
 * Same clean-up as mitsedge.com (lib/certificates.ts normalizeCertificateName) and
 * the Hub staff page: NFC (so "é" typed as e + accent is one letter), trim, collapse
 * spaces, and curly apostrophes made straight ("O’Brien" -> "O'Brien").
 */
export function normaliseCertificateName(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ').replace(/[‘’]/g, "'");
}

export const nameOnCertificateField = z
  .string({ required_error: 'Please enter the name to print on the certificate' })
  .transform(normaliseCertificateName)
  .pipe(
    z
      .string()
      // Every failure, length included, uses the one rule message (as the staff page does).
      .min(2, NAME_RULE_MESSAGE)
      .max(80, NAME_RULE_MESSAGE)
      .regex(NAME_RE, NAME_RULE_MESSAGE)
      .refine((s) => HAS_LETTER_RE.test(s), NAME_RULE_MESSAGE),
  );

export const applySchema = z.object({
  purchaseId: z.string({ required_error: 'purchaseId is required' }).trim().min(1, 'purchaseId is required').max(64),
  nameOnCertificate: nameOnCertificateField,
  note: z
    .string()
    .trim()
    .max(500, 'The note must be 500 characters or fewer')
    .optional()
    .nullable()
    .transform((s) => (s ? s : null)),
});

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "YYYY-MM-DD" -> UTC midnight Date, or null when it is not a real calendar date. */
export function parseIsoDate(s: string): Date | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return null;
  }
  return d;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Today's calendar date in India (UTC midnight Date). IST is ahead of UTC, so this is the later of the two. */
export function todayIst(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

/** The UTC calendar date of a timestamp (UTC midnight Date). */
export function utcDateOf(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const completedOnField = z
  .string({ required_error: 'Completion date is required', invalid_type_error: 'Completion date is required' })
  .trim()
  .min(1, 'Completion date is required')
  .transform((s, ctx) => {
    const d = parseIsoDate(s);
    if (!d) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date must be a valid date (YYYY-MM-DD)' });
      return z.NEVER;
    }
    if (d.getTime() > todayIst().getTime()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date cannot be in the future' });
      return z.NEVER;
    }
    if (d.getUTCFullYear() < 2015) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date looks wrong' });
      return z.NEVER;
    }
    return d;
  });

/**
 * Checked in the route (it needs the purchase): a course cannot be completed
 * before it was paid for. Compared by UTC calendar date, the earlier reading of
 * the payment day, so an evening payment in India is never rejected.
 */
export function completedBeforePaidError(completedOn: Date, paidAt: Date | null | undefined): string | null {
  if (!paidAt) return null;
  const paidDay = utcDateOf(paidAt);
  if (completedOn.getTime() >= paidDay.getTime()) return null;
  return `Completion date cannot be before the course was paid for (${paidDay.toISOString().slice(0, 10)}).`;
}

export const approveSchema = z.object({
  nameOnCertificate: nameOnCertificateField,
  courseTitle: z
    .string({ required_error: 'Course title is required' })
    .trim()
    .min(2, 'Course title is required')
    .max(160, 'Course title must be 160 characters or fewer'),
  duration: z
    .string({ required_error: 'Course duration is required', invalid_type_error: 'Course duration is required' })
    .trim()
    .min(1, 'Course duration is required')
    .max(60, 'Duration must be 60 characters or fewer'),
  completedOn: completedOnField,
  completionNote: z
    .string({
      required_error: 'Please say how completion was confirmed',
      invalid_type_error: 'Please say how completion was confirmed',
    })
    .trim()
    .min(3, 'Please say how completion was confirmed (at least 3 characters)')
    .max(300, 'How completion was confirmed must be 300 characters or fewer'),
  // Grade: the column is kept, but no grade is accepted or printed until
  // management defines grading. z.object strips unknown keys, so a `grade` sent
  // by an older client is silently ignored.
});
export type ApproveInput = z.infer<typeof approveSchema>;

/** Correcting an issued certificate: the approve fields plus why, and whether to email it again. */
export const correctSchema = approveSchema.extend({
  reason: z
    .string({ required_error: 'Please give a reason for the correction' })
    .trim()
    .min(3, 'Please give a reason for the correction (at least 3 characters)')
    .max(300, 'The reason must be 300 characters or fewer'),
  resendEmail: z.boolean().optional().default(false),
});
export type CorrectInput = z.infer<typeof correctSchema>;

export function firstError(err: z.ZodError): string {
  return err.errors[0]?.message || 'Invalid request';
}

interface CertRow {
  id: string;
  purchaseId: string;
  courseId: number;
  courseTitle: string;
  nameOnCertificate: string;
  status: string;
  number: string | null;
  duration: string | null;
  grade?: string | null;
  completedOn: Date | null;
  requestedAt: Date;
  issuedAt: Date | null;
  rejectionNote: string | null;
  revokedReason?: string | null;
}

/** What a learner sees. Never includes the PDF or staff-only notes. */
export function toStudentView(c: CertRow) {
  return {
    id: c.id,
    purchaseId: c.purchaseId,
    courseId: c.courseId,
    courseTitle: c.courseTitle,
    nameOnCertificate: c.nameOnCertificate,
    status: c.status,
    number: c.number ?? null,
    duration: c.duration ?? null,
    completedOn: c.completedOn ? c.completedOn.toISOString() : null,
    requestedAt: c.requestedAt.toISOString(),
    issuedAt: c.issuedAt ? c.issuedAt.toISOString() : null,
    rejectionNote: c.rejectionNote ?? null,
    revokedReason: c.status === 'REVOKED' ? c.revokedReason ?? null : null,
  };
}

interface StaffRow extends CertRow {
  studentId: string;
  learnerNote: string | null;
  reviewedByName: string | null;
  reviewedAt: Date | null;
  emailSentAt: Date | null;
  revokedReason: string | null;
  completionNote?: string | null;
  requestedName?: string | null;
  revokedByName?: string | null;
  revokedAt?: Date | null;
  student?: { email: string; name: string } | null;
  purchase?: { paidAt: Date | null } | null;
}

export function toStaffView(c: StaffRow) {
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  return {
    ...toStudentView(c),
    grade: c.grade ?? null,
    studentId: c.studentId,
    studentEmail: c.student?.email ?? null,
    studentName: c.student?.name ?? null,
    learnerNote: c.learnerNote ?? null,
    paidAt: iso(c.purchase?.paidAt),
    defaultDuration: courseLengthAtPurchase(c.courseId, c.purchase?.paidAt),
    reviewedByName: c.reviewedByName ?? null,
    reviewedAt: iso(c.reviewedAt),
    emailSentAt: iso(c.emailSentAt),
    revokedReason: c.revokedReason ?? null,
    revokedByName: c.revokedByName ?? null,
    revokedAt: iso(c.revokedAt),
    completionNote: c.completionNote ?? null,
    requestedName: c.requestedName ?? null,
  };
}

/** Renders the stored PDF for an issued (or revoked) certificate. */
export async function renderIssuedPdf(c: {
  number: string | null;
  nameOnCertificate: string;
  courseTitle: string;
  duration: string | null;
  completedOn: Date | null;
  issuedAt: Date | null;
}): Promise<Buffer> {
  if (!c.number) throw new Error('Certificate has no number');
  return buildStudentCertificatePdf({
    number: c.number,
    name: c.nameOnCertificate,
    courseTitle: c.courseTitle,
    duration: c.duration,
    completedOn: c.completedOn ?? c.issuedAt ?? new Date(),
    verifyUrl: verifyUrlFor(c.number),
  });
}

export function certificateFilename(number: string): string {
  return `MITS-Edge-Certificate-${number.replace(/[^A-Za-z0-9-]/g, '')}.pdf`;
}
