/**
 * Shared helpers for MITS Edge certificates: numbering, lookup normalisation,
 * validation and the shapes sent to learners and staff.
 */
import { z } from 'zod';
import { prisma } from './prisma';
import { findCourse } from './courseCatalog';
import { buildStudentCertificatePdf, verifyUrlFor } from './studentCertificatePdf';

export const CERTIFICATE_STATUSES = ['REQUESTED', 'ISSUED', 'REJECTED', 'REVOKED'] as const;
export type CertificateStatus = (typeof CERTIFICATE_STATUSES)[number];

export const PREVIEW_NUMBER = 'ME-PREVIEW';

/** "ME-26-000123" from the issue year and a sequence value. */
export function formatCertificateNumber(seq: number | bigint, issuedAt: Date = new Date()): string {
  const yy = String(issuedAt.getUTCFullYear() % 100).padStart(2, '0');
  return `ME-${yy}-${String(seq).padStart(6, '0')}`;
}

/** Takes the next value from the Postgres sequence created in the migration. */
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

// Names: unicode letters (with combining marks), spaces, and . ' -
const NAME_RE = /^[\p{L}\p{M} .'-]+$/u;

export const nameOnCertificateField = z
  .string({ required_error: 'Please enter the name to print on the certificate' })
  .transform((s) => s.trim().replace(/\s+/g, ' '))
  .pipe(
    z
      .string()
      .min(2, 'The name must be at least 2 characters')
      .max(80, 'The name must be 80 characters or fewer')
      .regex(NAME_RE, 'The name can only contain letters, spaces, full stops, apostrophes and hyphens')
      .refine((s) => /\p{L}/u.test(s), 'Please enter your name'),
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

export const approveSchema = z.object({
  nameOnCertificate: nameOnCertificateField,
  courseTitle: z
    .string({ required_error: 'Course title is required' })
    .trim()
    .min(2, 'Course title is required')
    .max(160, 'Course title must be 160 characters or fewer'),
  duration: z
    .string()
    .trim()
    .max(60, 'Duration must be 60 characters or fewer')
    .optional()
    .nullable()
    .transform((s) => (s ? s : null)),
  completedOn: z
    .string({ required_error: 'Completion date is required' })
    .trim()
    .transform((s, ctx) => {
      const d = parseIsoDate(s);
      if (!d) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date must be a valid date (YYYY-MM-DD)' });
        return z.NEVER;
      }
      // A day of slack for time zones; anything later is a typo.
      if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date cannot be in the future' });
        return z.NEVER;
      }
      if (d.getUTCFullYear() < 2015) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Completion date looks wrong' });
        return z.NEVER;
      }
      return d;
    }),
  grade: z
    .string()
    .trim()
    .max(40, 'Grade must be 40 characters or fewer')
    .optional()
    .nullable()
    .transform((s) => (s ? s : null)),
});
export type ApproveInput = z.infer<typeof approveSchema>;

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
}

/** What a learner sees. Never includes the PDF. */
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
  };
}

interface StaffRow extends CertRow {
  studentId: string;
  learnerNote: string | null;
  reviewedByName: string | null;
  reviewedAt: Date | null;
  emailSentAt: Date | null;
  revokedReason: string | null;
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
    defaultDuration: findCourse(c.courseId)?.duration ?? null,
    reviewedByName: c.reviewedByName ?? null,
    reviewedAt: iso(c.reviewedAt),
    emailSentAt: iso(c.emailSentAt),
    revokedReason: c.revokedReason ?? null,
  };
}

/** Renders the stored PDF for an issued (or revoked) certificate. */
export async function renderIssuedPdf(c: {
  number: string | null;
  nameOnCertificate: string;
  courseTitle: string;
  duration: string | null;
  grade: string | null;
  completedOn: Date | null;
  issuedAt: Date | null;
}): Promise<Buffer> {
  if (!c.number) throw new Error('Certificate has no number');
  return buildStudentCertificatePdf({
    number: c.number,
    name: c.nameOnCertificate,
    courseTitle: c.courseTitle,
    duration: c.duration,
    grade: c.grade,
    completedOn: c.completedOn ?? c.issuedAt ?? new Date(),
    verifyUrl: verifyUrlFor(c.number),
  });
}

export function certificateFilename(number: string): string {
  return `MITS-Edge-Certificate-${number.replace(/[^A-Za-z0-9-]/g, '')}.pdf`;
}
