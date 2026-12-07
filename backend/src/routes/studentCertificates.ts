/**
 * MITS Edge certificates of completion.
 *
 *  - studentCertificatesRouter  (/api/student/me/certificates) — the signed-in
 *    learner applies for, lists and downloads their own certificates.
 *  - publicCertificatesRouter   (/api/public/certificates) — anyone verifies a
 *    certificate number from mitsedge.com/certificate-verification. No auth.
 *  - staffCertificatesRouter    (/api/student-certificates) — staff approve,
 *    reject, revoke and resend.
 *
 * Learners apply after finishing a paid course; the Hub has no completion data,
 * so staff confirm completion before approving. Only staff approval assigns a
 * number and renders the PDF.
 */
import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole, AuthedRequest } from '../lib/auth';
import { requireStudentAuth, StudentRequest } from '../lib/studentAuth';
import { audit } from '../lib/audit';
import { findCourse } from '../lib/courseCatalog';
import {
  CERTIFICATE_STATUSES,
  PREVIEW_NUMBER,
  applySchema,
  approveSchema,
  certificateFilename,
  firstError,
  nextCertificateNumber,
  normaliseCertificateNumber,
  renderIssuedPdf,
  toStaffView,
  toStudentView,
} from '../lib/studentCertificates';
import { buildStudentCertificatePdf, verifyUrlFor } from '../lib/studentCertificatePdf';
import {
  sendCertificateIssuedEmail,
  sendCertificateRejectedEmail,
  sendCertificateRequestAlert,
} from '../lib/studentCertificateEmail';
import { z } from 'zod';

export const studentCertificatesRouter = Router();
export const publicCertificatesRouter = Router();
export const staffCertificatesRouter = Router();

const prodOnly = { skip: () => process.env.NODE_ENV !== 'production' };

const applyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again shortly.' },
  ...prodOnly,
});
const verifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
  ...prodOnly,
});

function sendPdf(res: Response, pdf: Buffer, filename: string, disposition: 'attachment' | 'inline' = 'attachment') {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
  res.setHeader('Content-Length', String(pdf.length));
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(pdf);
}

/** Returns the stored PDF, rendering and storing it first if it is missing. */
async function ensurePdf(cert: Parameters<typeof renderIssuedPdf>[0] & { id: string; pdfB64: string | null }) {
  if (cert.pdfB64) return Buffer.from(cert.pdfB64, 'base64');
  const pdf = await renderIssuedPdf(cert);
  await prisma.studentCertificate.update({ where: { id: cert.id }, data: { pdfB64: pdf.toString('base64') } });
  return pdf;
}

/* ─────────────────────────── Learner ─────────────────────────── */

studentCertificatesRouter.use(requireStudentAuth);

// GET /api/student/me/certificates
studentCertificatesRouter.get('/', async (req: StudentRequest, res) => {
  const rows = await prisma.studentCertificate.findMany({
    where: { studentId: req.student!.id },
    orderBy: { requestedAt: 'desc' },
    select: {
      id: true, purchaseId: true, courseId: true, courseTitle: true, nameOnCertificate: true,
      status: true, number: true, duration: true, completedOn: true, requestedAt: true,
      issuedAt: true, rejectionNote: true,
    },
  });
  res.json({ certificates: rows.map(toStudentView) });
});

// POST /api/student/me/certificates — apply for a certificate for a paid purchase.
studentCertificatesRouter.post('/', applyLimiter, async (req: StudentRequest, res) => {
  const parsed = applySchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
  const { purchaseId, nameOnCertificate, note } = parsed.data;
  const studentId = req.student!.id;

  // Scoped to the caller, so someone else's purchase id reads as not found.
  const purchase = await prisma.studentPurchase.findFirst({
    where: { id: purchaseId, studentId },
    select: { id: true, courseId: true, courseTitle: true, status: true },
  });
  if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
  if (purchase.status !== 'PAID') {
    return res.status(400).json({ error: 'A certificate can only be requested for a paid course.' });
  }

  const existing = await prisma.studentCertificate.findUnique({
    where: { purchaseId },
    select: { id: true, status: true },
  });
  let cert;
  let reapplied = false;
  if (existing) {
    if (existing.status === 'REQUESTED') {
      return res.status(409).json({ error: 'You have already requested this certificate. Our team is reviewing it.' });
    }
    if (existing.status === 'ISSUED') {
      return res.status(409).json({ error: 'This certificate has already been issued.' });
    }
    if (existing.status !== 'REJECTED') {
      return res.status(409).json({ error: 'This certificate cannot be requested again. Please contact us.' });
    }
    // Rejected before: the learner may apply again.
    const claimed = await prisma.studentCertificate.updateMany({
      where: { id: existing.id, status: 'REJECTED' },
      data: {
        status: 'REQUESTED',
        nameOnCertificate,
        learnerNote: note,
        rejectionNote: null,
        reviewedById: null,
        reviewedByName: null,
        reviewedAt: null,
        requestedAt: new Date(),
      },
    });
    if (claimed.count === 0) {
      return res.status(409).json({ error: 'This certificate request has changed. Please refresh and try again.' });
    }
    cert = await prisma.studentCertificate.findUniqueOrThrow({ where: { id: existing.id } });
    reapplied = true;
  } else {
    try {
      cert = await prisma.studentCertificate.create({
        data: {
          studentId,
          purchaseId,
          courseId: purchase.courseId,
          courseTitle: purchase.courseTitle,
          nameOnCertificate,
          learnerNote: note,
          duration: findCourse(purchase.courseId)?.duration ?? null,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return res.status(409).json({ error: 'You have already requested this certificate.' });
      }
      throw e;
    }
  }

  // Never awaited into the response and never throws.
  void sendCertificateRequestAlert({
    studentName: req.student!.name,
    studentEmail: req.student!.email,
    nameOnCertificate,
    courseTitle: cert.courseTitle,
    learnerNote: note,
    reapplied,
  });

  res.status(201).json({ certificate: toStudentView(cert) });
});

// GET /api/student/me/certificates/:id/pdf — own, issued certificates only.
studentCertificatesRouter.get('/:id/pdf', async (req: StudentRequest, res) => {
  const cert = await prisma.studentCertificate.findFirst({
    where: { id: req.params.id, studentId: req.student!.id, status: 'ISSUED' },
  });
  if (!cert || !cert.number) return res.status(404).json({ error: 'Certificate not found' });
  const pdf = await ensurePdf(cert);
  sendPdf(res, pdf, certificateFilename(cert.number));
});

/* ─────────────────────────── Public verification ─────────────────────────── */

publicCertificatesRouter.use(verifyLimiter);

publicCertificatesRouter.get('/', (_req, res) => {
  res.status(400).json({ error: 'Please enter a certificate number.' });
});

// GET /api/public/certificates/:number
publicCertificatesRouter.get('/:number', async (req, res) => {
  const raw = String(req.params.number ?? '').trim();
  if (!raw || raw.length > 40) return res.status(400).json({ error: 'Please enter a valid certificate number.' });

  const certificateNo = normaliseCertificateNumber(raw);
  res.setHeader('Cache-Control', 'no-store');

  const cert = await prisma.studentCertificate.findUnique({
    where: { number: certificateNo },
    select: {
      number: true, status: true, nameOnCertificate: true, courseTitle: true,
      duration: true, completedOn: true, issuedAt: true,
    },
  });
  // Revoked and unknown numbers look the same from outside.
  if (!cert || cert.status !== 'ISSUED') return res.json({ valid: false, certificateNo });

  const date = cert.completedOn ?? cert.issuedAt;
  res.json({
    valid: true,
    certificateNo: cert.number,
    studentName: cert.nameOnCertificate,
    courseName: cert.courseTitle,
    duration: cert.duration ?? undefined,
    academyLocation: 'MITS Edge (live online)',
    issuedDate: date ? date.toISOString().slice(0, 10) : undefined,
    issuedBy: 'MITS Edge',
  });
});

/* ─────────────────────────── Staff ─────────────────────────── */

export const CERTIFICATE_STAFF_ROLES = ['founder', 'manager', 'lead', 'account_manager', 'sales_closer'];

staffCertificatesRouter.use(requireAuth, requireRole(...CERTIFICATE_STAFF_ROLES));

// Every column the staff view needs, and deliberately not pdfB64: the stored
// PDF is ~95 KB of base64 per row and is loaded only by the routes that send it.
const staffSelect = {
  id: true, purchaseId: true, courseId: true, courseTitle: true, nameOnCertificate: true,
  status: true, number: true, duration: true, grade: true, completedOn: true,
  requestedAt: true, issuedAt: true, rejectionNote: true, studentId: true, learnerNote: true,
  reviewedByName: true, reviewedAt: true, emailSentAt: true, revokedReason: true,
  student: { select: { email: true, name: true } },
  purchase: { select: { paidAt: true } },
} satisfies Prisma.StudentCertificateSelect;

async function loadStaff(id: string) {
  return prisma.studentCertificate.findUnique({ where: { id }, select: staffSelect });
}

async function loadPdfB64(id: string): Promise<string | null> {
  const row = await prisma.studentCertificate.findUnique({ where: { id }, select: { pdfB64: true } });
  return row?.pdfB64 ?? null;
}

// GET /api/student-certificates?status=REQUESTED|ISSUED|REJECTED|REVOKED|all
staffCertificatesRouter.get('/', async (req: AuthedRequest, res) => {
  const status = String(req.query.status ?? 'REQUESTED').toUpperCase();
  if (status !== 'ALL' && !(CERTIFICATE_STATUSES as readonly string[]).includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const rows = await prisma.studentCertificate.findMany({
    where: status === 'ALL' ? {} : { status },
    orderBy: { requestedAt: status === 'REQUESTED' ? 'asc' : 'desc' },
    take: 500,
    select: staffSelect,
  });
  // The PDF is never listed.
  res.json({ certificates: rows.map((r) => toStaffView(r)) });
});

// POST /api/student-certificates/:id/preview — renders without saving.
staffCertificatesRouter.post('/:id/preview', async (req: AuthedRequest, res) => {
  const cert = await prisma.studentCertificate.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!cert) return res.status(404).json({ error: 'Certificate request not found' });
  const parsed = approveSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
  const b = parsed.data;
  const pdf = await buildStudentCertificatePdf({
    number: PREVIEW_NUMBER,
    name: b.nameOnCertificate,
    courseTitle: b.courseTitle,
    duration: b.duration,
    grade: b.grade,
    completedOn: b.completedOn,
    verifyUrl: verifyUrlFor(PREVIEW_NUMBER),
  });
  sendPdf(res, pdf, 'MITS-Edge-Certificate-PREVIEW.pdf', 'inline');
});

// POST /api/student-certificates/:id/approve — issue: number, PDF, email.
staffCertificatesRouter.post('/:id/approve', async (req: AuthedRequest, res) => {
  const cert = await loadStaff(req.params.id);
  if (!cert) return res.status(404).json({ error: 'Certificate request not found' });
  if (cert.status !== 'REQUESTED') {
    return res.status(409).json({ error: `This request is already ${cert.status.toLowerCase()}.` });
  }
  const parsed = approveSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
  const b = parsed.data;

  const now = new Date();
  const number = await nextCertificateNumber(now);
  const pdf = await buildStudentCertificatePdf({
    number,
    name: b.nameOnCertificate,
    courseTitle: b.courseTitle,
    duration: b.duration,
    grade: b.grade,
    completedOn: b.completedOn,
    verifyUrl: verifyUrlFor(number),
  });

  // Conditional on still being REQUESTED, so two approvers cannot both issue.
  const claimed = await prisma.studentCertificate.updateMany({
    where: { id: cert.id, status: 'REQUESTED' },
    data: {
      status: 'ISSUED',
      number,
      nameOnCertificate: b.nameOnCertificate,
      courseTitle: b.courseTitle,
      duration: b.duration,
      grade: b.grade,
      completedOn: b.completedOn,
      pdfB64: pdf.toString('base64'),
      issuedAt: now,
      reviewedById: req.user!.id,
      reviewedByName: req.user!.name,
      reviewedAt: now,
      rejectionNote: null,
    },
  });
  if (claimed.count === 0) {
    return res.status(409).json({ error: 'This request was just handled by someone else. Please refresh.' });
  }

  await audit(
    req.user!.id,
    req.user!.name,
    'STUDENT_CERTIFICATE_ISSUED',
    `${number} — ${b.nameOnCertificate} — ${b.courseTitle} (request ${cert.id})`,
  ).catch((e) => console.error('[certificates] audit failed:', e));

  // The certificate is issued whatever happens to the email.
  let emailSentAt: Date | null = null;
  if (cert.student?.email) {
    const sent = await sendCertificateIssuedEmail({
      to: cert.student.email,
      name: b.nameOnCertificate,
      courseTitle: b.courseTitle,
      number,
      pdf,
    });
    if (sent) {
      emailSentAt = new Date();
      await prisma.studentCertificate
        .update({ where: { id: cert.id }, data: { emailSentAt } })
        .catch((e) => console.error('[certificates] could not record emailSentAt:', e));
    }
  }

  const fresh = await loadStaff(cert.id);
  res.json({ certificate: toStaffView(fresh!), emailSent: !!emailSentAt });
});

const rejectSchema = z.object({
  rejectionNote: z
    .string({ required_error: 'Please give a reason' })
    .trim()
    .min(3, 'Please give a reason (at least 3 characters)')
    .max(500, 'The reason must be 500 characters or fewer'),
});

// POST /api/student-certificates/:id/reject
staffCertificatesRouter.post('/:id/reject', async (req: AuthedRequest, res) => {
  const cert = await loadStaff(req.params.id);
  if (!cert) return res.status(404).json({ error: 'Certificate request not found' });
  if (cert.status !== 'REQUESTED') {
    return res.status(409).json({ error: `This request is already ${cert.status.toLowerCase()}.` });
  }
  const parsed = rejectSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });
  const { rejectionNote } = parsed.data;

  const now = new Date();
  const claimed = await prisma.studentCertificate.updateMany({
    where: { id: cert.id, status: 'REQUESTED' },
    data: {
      status: 'REJECTED',
      rejectionNote,
      reviewedById: req.user!.id,
      reviewedByName: req.user!.name,
      reviewedAt: now,
    },
  });
  if (claimed.count === 0) {
    return res.status(409).json({ error: 'This request was just handled by someone else. Please refresh.' });
  }

  await audit(
    req.user!.id,
    req.user!.name,
    'STUDENT_CERTIFICATE_REJECTED',
    `${cert.nameOnCertificate} — ${cert.courseTitle} (request ${cert.id}): ${rejectionNote}`,
  ).catch((e) => console.error('[certificates] audit failed:', e));

  let emailSent = false;
  if (cert.student?.email) {
    emailSent = await sendCertificateRejectedEmail({
      to: cert.student.email,
      name: cert.nameOnCertificate,
      courseTitle: cert.courseTitle,
      reason: rejectionNote,
    });
  }

  const fresh = await loadStaff(cert.id);
  res.json({ certificate: toStaffView(fresh!), emailSent });
});

const revokeSchema = z.object({
  reason: z
    .string({ required_error: 'Please give a reason' })
    .trim()
    .min(3, 'Please give a reason (at least 3 characters)')
    .max(500, 'The reason must be 500 characters or fewer'),
});

// POST /api/student-certificates/:id/revoke — verification then reports not valid.
staffCertificatesRouter.post('/:id/revoke', async (req: AuthedRequest, res) => {
  const cert = await loadStaff(req.params.id);
  if (!cert) return res.status(404).json({ error: 'Certificate not found' });
  if (cert.status !== 'ISSUED') {
    return res.status(409).json({ error: 'Only an issued certificate can be revoked.' });
  }
  const parsed = revokeSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: firstError(parsed.error) });

  const claimed = await prisma.studentCertificate.updateMany({
    where: { id: cert.id, status: 'ISSUED' },
    data: { status: 'REVOKED', revokedReason: parsed.data.reason },
  });
  if (claimed.count === 0) {
    return res.status(409).json({ error: 'This certificate was just changed by someone else. Please refresh.' });
  }

  await audit(
    req.user!.id,
    req.user!.name,
    'STUDENT_CERTIFICATE_REVOKED',
    `${cert.number} — ${cert.nameOnCertificate} — ${cert.courseTitle}: ${parsed.data.reason}`,
  ).catch((e) => console.error('[certificates] audit failed:', e));

  const fresh = await loadStaff(cert.id);
  res.json({ certificate: toStaffView(fresh!) });
});

// POST /api/student-certificates/:id/resend — email the issued certificate again.
staffCertificatesRouter.post('/:id/resend', async (req: AuthedRequest, res) => {
  const cert = await loadStaff(req.params.id);
  if (!cert) return res.status(404).json({ error: 'Certificate not found' });
  if (cert.status !== 'ISSUED' || !cert.number) {
    return res.status(409).json({ error: 'Only an issued certificate can be emailed.' });
  }
  if (!cert.student?.email) return res.status(400).json({ error: 'The learner has no email address.' });

  const pdf = await ensurePdf({ ...cert, pdfB64: await loadPdfB64(cert.id) });
  const sent = await sendCertificateIssuedEmail({
    to: cert.student.email,
    name: cert.nameOnCertificate,
    courseTitle: cert.courseTitle,
    number: cert.number,
    pdf,
  });
  if (!sent) {
    return res.status(502).json({
      ok: false,
      emailSentAt: cert.emailSentAt ? cert.emailSentAt.toISOString() : null,
      error: 'The email could not be sent. Please try again later.',
    });
  }

  const emailSentAt = new Date();
  await prisma.studentCertificate.update({ where: { id: cert.id }, data: { emailSentAt } });
  await audit(
    req.user!.id,
    req.user!.name,
    'STUDENT_CERTIFICATE_RESENT',
    `${cert.number} to ${cert.student.email}`,
  ).catch((e) => console.error('[certificates] audit failed:', e));

  res.json({ ok: true, emailSentAt: emailSentAt.toISOString() });
});

// GET /api/student-certificates/:id/pdf — staff download (issued or revoked).
staffCertificatesRouter.get('/:id/pdf', async (req: AuthedRequest, res) => {
  const cert = await prisma.studentCertificate.findUnique({ where: { id: req.params.id } });
  if (!cert || !cert.number || (cert.status !== 'ISSUED' && cert.status !== 'REVOKED')) {
    return res.status(404).json({ error: 'Certificate not found' });
  }
  const pdf = await ensurePdf(cert);
  sendPdf(res, pdf, certificateFilename(cert.number));
});
