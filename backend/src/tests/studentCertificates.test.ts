/**
 * MITS Edge certificate flow: learner apply rules, staff approve/reject/revoke
 * state rules and roles, public verification, and the PDF builder.
 *
 * Pure unit tests: prisma, both auth layers, audit and email are mocked, so no
 * database, server or mail provider is needed.   Run:  npx jest studentCertificates
 */

import express from 'express';
import supertest from 'supertest';

// -- Staff auth mock --------------------------------------------------------
const mockCurrentUser = { id: 'u-staff', role: 'founder', name: 'Staff Person', email: 's@example.com' };
jest.mock('../lib/auth', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { ...mockCurrentUser }; next(); },
  requireRole: (...roles: string[]) => (req: any, res: any, next: any) =>
    roles.includes(req.user?.role) ? next() : res.status(403).json({ error: 'Forbidden' }),
}));

// -- Student auth mock ------------------------------------------------------
const mockStudent = { id: 'stu-1', email: 'learner@example.com', name: 'Learner One' };
jest.mock('../lib/studentAuth', () => ({
  requireStudentAuth: (req: any, _res: any, next: any) => { req.student = { ...mockStudent }; next(); },
}));

// -- Prisma mock ------------------------------------------------------------
jest.mock('../lib/prisma', () => ({
  prisma: {
    studentPurchase: { findFirst: jest.fn() },
    studentCertificate: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  },
}));

jest.mock('../lib/audit', () => ({ audit: jest.fn().mockResolvedValue(undefined) }));

jest.mock('../lib/studentCertificateEmail', () => ({
  sendCertificateIssuedEmail: jest.fn().mockResolvedValue(true),
  sendCertificateRejectedEmail: jest.fn().mockResolvedValue(true),
  sendCertificateRequestAlert: jest.fn().mockResolvedValue(undefined),
  sendCertificateRequestReceivedEmail: jest.fn().mockResolvedValue(true),
  sendCertificateRevokedEmail: jest.fn().mockResolvedValue(true),
}));

import { prisma } from '../lib/prisma';
import { audit } from '../lib/audit';
import * as mail from '../lib/studentCertificateEmail';
import {
  studentCertificatesRouter,
  publicCertificatesRouter,
  staffCertificatesRouter,
} from '../routes/studentCertificates';
import {
  normaliseCertificateNumber,
  formatCertificateNumber,
  todayIst,
  completedBeforePaidError,
  NAME_RULE_MESSAGE,
  nameOnCertificateField,
} from '../lib/studentCertificates';
import PDFDocument from 'pdfkit';
import { buildStudentCertificatePdf, verifyUrlFor, toWinAnsi } from '../lib/studentCertificatePdf';

const db = prisma as any;
const mailer = mail as jest.Mocked<typeof mail>;

const app = express();
app.use(express.json());
app.use('/api/student/me/certificates', studentCertificatesRouter);
app.use('/api/public/certificates', publicCertificatesRouter);
app.use('/api/student-certificates', staffCertificatesRouter);
// Mirrors the error handling in index.ts closely enough to surface throws as 500s.
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));
const api = supertest(app);

const NOW = new Date('2026-12-07T10:00:00Z');
const PAID_AT = new Date('2026-10-01T15:30:00Z');
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 24 * 60 * 60 * 1000);

function certRow(over: Record<string, any> = {}) {
  return {
    id: 'cert-1',
    number: null,
    studentId: 'stu-1',
    purchaseId: 'pur-1',
    courseId: 1003,
    courseTitle: 'Python Fundamentals – Essential',
    nameOnCertificate: 'Learner One',
    duration: '6 Weeks (42 hrs)',
    grade: null,
    completedOn: null,
    status: 'REQUESTED',
    learnerNote: null,
    rejectionNote: null,
    revokedReason: null,
    reviewedById: null,
    reviewedByName: null,
    reviewedAt: null,
    issuedAt: null,
    emailSentAt: null,
    pdfB64: null,
    requestedAt: NOW,
    updatedAt: NOW,
    student: { email: 'learner@example.com', name: 'Learner One' },
    completionNote: null,
    requestedName: null,
    revokedById: null,
    revokedByName: null,
    revokedAt: null,
    purchase: { paidAt: PAID_AT },
    ...over,
  };
}

const paidPurchase = { id: 'pur-1', courseId: 1003, courseTitle: 'Python Fundamentals – Essential', status: 'PAID', paidAt: PAID_AT };

beforeEach(() => {
  jest.clearAllMocks();
  mockCurrentUser.role = 'founder';
  db.studentPurchase.findFirst.mockResolvedValue(paidPurchase);
  db.studentCertificate.findUnique.mockResolvedValue(null);
  db.studentCertificate.findFirst.mockResolvedValue(null);
  db.studentCertificate.create.mockImplementation(({ data }: any) => Promise.resolve(certRow(data)));
  db.studentCertificate.updateMany.mockResolvedValue({ count: 1 });
  db.studentCertificate.update.mockResolvedValue({});
  db.$queryRaw.mockResolvedValue([{ n: BigInt(123) }]);
  mailer.sendCertificateIssuedEmail.mockResolvedValue(true);
  mailer.sendCertificateRejectedEmail.mockResolvedValue(true);
});

/* ------------------------------------------------------------------------- */
describe('learner: apply for a certificate', () => {
  const apply = (body: any) => api.post('/api/student/me/certificates').send(body);

  it('creates a REQUESTED certificate for an own PAID purchase and alerts staff', async () => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: '  Ana   María O\'Neil-Smith ', note: 'Finished in Nov' });

    expect(res.status).toBe(201);
    expect(db.studentPurchase.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'pur-1', studentId: 'stu-1' } }),
    );
    const data = db.studentCertificate.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      studentId: 'stu-1',
      purchaseId: 'pur-1',
      courseId: 1003,
      nameOnCertificate: "Ana María O'Neil-Smith",
      learnerNote: 'Finished in Nov',
      duration: '6 Weeks (42 hrs)', // from the catalog
      requestedName: "Ana María O'Neil-Smith", // the learner's original request, kept
    });
    expect(res.body.certificate).toMatchObject({ status: 'REQUESTED', number: null, purchaseId: 'pur-1' });
    expect(res.body.certificate).not.toHaveProperty('pdfB64');
    expect(mailer.sendCertificateRequestAlert).toHaveBeenCalledTimes(1);
    expect(mailer.sendCertificateRequestReceivedEmail).toHaveBeenCalledWith({
      to: 'learner@example.com',
      name: "Ana María O'Neil-Smith",
      courseTitle: 'Python Fundamentals – Essential',
    });
  });

  it('409s a second request for the same course from a different purchase', async () => {
    db.studentCertificate.findFirst.mockResolvedValue({ id: 'cert-other' });
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner One' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('You already have a certificate request for this course.');
    expect(db.studentCertificate.findFirst.mock.calls[0][0].where).toEqual({
      studentId: 'stu-1',
      courseId: 1003,
      status: { in: ['REQUESTED', 'ISSUED'] },
      purchaseId: { not: 'pur-1' },
    });
    expect(db.studentCertificate.create).not.toHaveBeenCalled();
    expect(mailer.sendCertificateRequestReceivedEmail).not.toHaveBeenCalled();
  });

  it('404s a purchase that belongs to someone else (ownership-scoped lookup)', async () => {
    db.studentPurchase.findFirst.mockResolvedValue(null);
    const res = await apply({ purchaseId: 'someone-elses', nameOnCertificate: 'Learner One' });
    expect(res.status).toBe(404);
    expect(db.studentCertificate.create).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'FAILED', 'CANCELLED'])('400s a %s purchase (PAID only)', async (status) => {
    db.studentPurchase.findFirst.mockResolvedValue({ ...paidPurchase, status });
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner One' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(db.studentCertificate.create).not.toHaveBeenCalled();
  });

  it.each([
    ['too short', 'A'],
    ['too long', 'A'.repeat(81)],
    ['digits', 'Learner 1'],
    ['symbols', 'Learner <script>'],
    ['only hyphens', '--'],
    ['only dots', '..'],
    ['only punctuation and spaces', ". '"],
    ['only commas', ',,'],
    ['Devanagari', 'राहुल शर्मा'],
    ['Polish letters outside Latin-1', 'Łukasz Ślusarczyk'],
    ['emoji', 'Ana 😀'],
  ])('400s a bad name (%s)', async (_label, name) => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: name });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('uses the shared name-rule message', async () => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'राहुल शर्मा' });
    expect(res.body.error).toBe('Please write your name in English letters, as it should appear on the certificate.');
    expect(NAME_RULE_MESSAGE).toBe(res.body.error);
  });

  it('400s a note over 500 characters', async () => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner One', note: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });

  it.each([
    "José Müller-Ødegård",
    'Smith, John A.',
    "Zoë D'Souza",
    'Ab',
  ])('accepts Latin-1 names the PDF fonts can print (%s)', async (name) => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: name });
    expect(res.status).toBe(201);
  });

  it.each(['REQUESTED', 'ISSUED', 'REVOKED'])('409s when a %s certificate already exists', async (status) => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status }));
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner One' });
    expect(res.status).toBe(409);
    expect(db.studentCertificate.create).not.toHaveBeenCalled();
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it('re-applies after a rejection: back to REQUESTED, rejection note cleared', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'REJECTED', rejectionNote: 'Not finished' }));
    db.studentCertificate.findUniqueOrThrow.mockResolvedValue(certRow({ nameOnCertificate: 'Learner Q One' }));

    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner Q One', note: 'Done now' });

    expect(res.status).toBe(201);
    const call = db.studentCertificate.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'cert-1', status: 'REJECTED' });
    expect(call.data).toMatchObject({
      status: 'REQUESTED',
      rejectionNote: null,
      nameOnCertificate: 'Learner Q One',
      learnerNote: 'Done now',
    });
    expect(call.data.requestedAt).toBeInstanceOf(Date);
    expect(db.studentCertificate.create).not.toHaveBeenCalled();
    expect(mailer.sendCertificateRequestAlert).toHaveBeenCalledWith(expect.objectContaining({ reapplied: true }));
    // The original request is kept.
    expect(call.data).not.toHaveProperty('requestedName');
  });

  it('lists only the caller\'s certificates and never the PDF', async () => {
    db.studentCertificate.findMany.mockResolvedValue([certRow({ status: 'ISSUED', number: 'ME-26-000123', issuedAt: NOW })]);
    const res = await api.get('/api/student/me/certificates');
    expect(res.status).toBe(200);
    expect(db.studentCertificate.findMany.mock.calls[0][0].where).toEqual({ studentId: 'stu-1' });
    expect(res.body.certificates[0]).toMatchObject({ number: 'ME-26-000123', status: 'ISSUED' });
    expect(res.body.certificates[0]).not.toHaveProperty('pdfB64');
    expect(res.body.certificates[0]).not.toHaveProperty('completionNote');
    expect(res.body.certificates[0].revokedReason).toBeNull();
  });

  it('shows the learner the reason a certificate was revoked', async () => {
    db.studentCertificate.findMany.mockResolvedValue([
      certRow({ status: 'REVOKED', number: 'ME-26-000123', revokedReason: 'Issued in error', completionNote: 'secret' }),
    ]);
    const res = await api.get('/api/student/me/certificates');
    expect(db.studentCertificate.findMany.mock.calls[0][0].select.revokedReason).toBe(true);
    expect(res.body.certificates[0]).toMatchObject({ status: 'REVOKED', revokedReason: 'Issued in error' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('downloads only an own ISSUED certificate, regenerating a missing PDF', async () => {
    db.studentCertificate.findFirst.mockResolvedValue(
      certRow({ status: 'ISSUED', number: 'ME-26-000123', completedOn: NOW, issuedAt: NOW }),
    );
    const res = await api.get('/api/student/me/certificates/cert-1/pdf').buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="MITS-Edge-Certificate-ME-26-000123.pdf"');
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect(db.studentCertificate.findFirst.mock.calls[0][0].where).toEqual({ id: 'cert-1', studentId: 'stu-1', status: 'ISSUED' });
    expect(db.studentCertificate.update).toHaveBeenCalled(); // stored the regenerated PDF
  });

  it('404s a download that is not own + ISSUED', async () => {
    db.studentCertificate.findFirst.mockResolvedValue(null);
    const res = await api.get('/api/student/me/certificates/cert-1/pdf');
    expect(res.status).toBe(404);
  });
});

/* ------------------------------------------------------------------------- */
describe('staff: approve / reject / revoke', () => {
  const approveBody = {
    nameOnCertificate: 'Learner One',
    courseTitle: 'Python Fundamentals – Essential',
    duration: '6 Weeks (42 hrs)',
    completedOn: '2026-12-05',
    completionNote: 'Trainer confirmed attendance and project, 5 Dec',
  };

  it('approves a REQUESTED certificate: number from the sequence, PDF stored, audit, email', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow())
      .mockResolvedValueOnce(certRow({ status: 'ISSUED', number: 'ME-26-000123', emailSentAt: NOW }));

    const res = await api.post('/api/student-certificates/cert-1/approve').send(approveBody);

    expect(res.status).toBe(200);
    const call = db.studentCertificate.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'cert-1', status: 'REQUESTED' });
    expect(call.data.status).toBe('ISSUED');
    expect(call.data.number).toMatch(/^ME-\d{2}-000123$/);
    expect(Buffer.from(call.data.pdfB64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    expect(call.data.completedOn.toISOString()).toBe('2026-12-05T00:00:00.000Z');
    expect(call.data.reviewedByName).toBe('Staff Person');
    expect(call.data.completionNote).toBe('Trainer confirmed attendance and project, 5 Dec');
    expect(call.data).not.toHaveProperty('grade');
    expect(audit).toHaveBeenCalledWith('u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_ISSUED', expect.stringContaining('000123'));
    expect((audit as jest.Mock).mock.calls[0][3]).toContain('Trainer confirmed attendance and project, 5 Dec');
    expect(mailer.sendCertificateIssuedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'learner@example.com', number: call.data.number }),
    );
    // emailSentAt recorded because the email went out
    expect(db.studentCertificate.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { emailSentAt: expect.any(Date) } }),
    );
    expect(res.body.certificate).toMatchObject({ status: 'ISSUED', number: 'ME-26-000123' });
    expect(res.body.certificate).not.toHaveProperty('pdfB64');
  });

  it('still issues when the email fails, and leaves emailSentAt unset', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow())
      .mockResolvedValueOnce(certRow({ status: 'ISSUED', number: 'ME-26-000123' }));
    mailer.sendCertificateIssuedEmail.mockResolvedValue(false);

    const res = await api.post('/api/student-certificates/cert-1/approve').send(approveBody);

    expect(res.status).toBe(200);
    expect(res.body.emailSent).toBe(false);
    expect(db.studentCertificate.update).not.toHaveBeenCalled();
  });

  it.each(['ISSUED', 'REJECTED', 'REVOKED'])('409s approving a %s certificate', async (status) => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status }));
    const res = await api.post('/api/student-certificates/cert-1/approve').send(approveBody);
    expect(res.status).toBe(409);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it('409s when another approver won the race', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    db.studentCertificate.updateMany.mockResolvedValue({ count: 0 });
    const res = await api.post('/api/student-certificates/cert-1/approve').send(approveBody);
    expect(res.status).toBe(409);
    expect(mailer.sendCertificateIssuedEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['bad date', { completedOn: '2026-02-30' }],
    ['future date', { completedOn: '2099-01-01' }],
    ['tomorrow in India', { completedOn: isoDay(addDays(todayIst(), 1)) }],
    ['missing completion date', { completedOn: undefined }],
    ['blank completion date', { completedOn: '' }],
    ['before the purchase was paid', { completedOn: '2026-09-30' }],
    ['missing course title', { courseTitle: '' }],
    ['bad name', { nameOnCertificate: 'X' }],
    ['missing duration', { duration: undefined }],
    ['blank duration', { duration: '   ' }],
    ['duration over 60', { duration: 'x'.repeat(61) }],
    ['missing completion note', { completionNote: undefined }],
    ['short completion note', { completionNote: 'ok' }],
    ['completion note over 300', { completionNote: 'x'.repeat(301) }],
  ])('400s an invalid approve body (%s)', async (_l, over) => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    const res = await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, ...over });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it('explains a completion date before payment', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    const res = await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, completedOn: '2026-09-30' });
    expect(res.body.error).toBe('Completion date cannot be before the course was paid for (2026-10-01).');
  });

  it('accepts today (India date) and the payment day itself', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    db.studentCertificate.findUnique.mockResolvedValueOnce(certRow());
    expect((await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, completedOn: isoDay(todayIst()) })).status).toBe(200);
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    expect((await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, completedOn: '2026-10-01' })).status).toBe(200);
  });

  it('ignores a grade: never stored, never printed', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    const res = await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, grade: 'A+' });
    expect(res.status).toBe(200);
    expect(db.studentCertificate.updateMany.mock.calls[0][0].data).not.toHaveProperty('grade');
  });

  it('404s an unknown certificate', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(null);
    const res = await api.post('/api/student-certificates/nope/approve').send(approveBody);
    expect(res.status).toBe(404);
  });

  it('preview needs the same fields, including a completion date not before payment', async () => {
    db.studentCertificate.findUnique.mockResolvedValue({ id: 'cert-1', purchase: { paidAt: PAID_AT } });
    expect((await api.post('/api/student-certificates/cert-1/preview').send({ ...approveBody, completedOn: undefined })).status).toBe(400);
    expect((await api.post('/api/student-certificates/cert-1/preview').send({ ...approveBody, completionNote: '' })).status).toBe(400);
    expect((await api.post('/api/student-certificates/cert-1/preview').send({ ...approveBody, completedOn: '2026-09-01' })).status).toBe(400);
  });

  it('previews a PDF without saving anything', async () => {
    db.studentCertificate.findUnique.mockResolvedValue({ id: 'cert-1', purchase: { paidAt: PAID_AT } });
    const res = await api.post('/api/student-certificates/cert-1/preview').send(approveBody);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a REQUESTED certificate with a reason, audits and emails the learner', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow())
      .mockResolvedValueOnce(certRow({ status: 'REJECTED', rejectionNote: 'Course not finished yet' }));
    const res = await api.post('/api/student-certificates/cert-1/reject').send({ rejectionNote: 'Course not finished yet' });
    expect(res.status).toBe(200);
    expect(db.studentCertificate.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'cert-1', status: 'REQUESTED' },
      data: { status: 'REJECTED', rejectionNote: 'Course not finished yet' },
    });
    expect(audit).toHaveBeenCalledWith('u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_REJECTED', expect.any(String));
    expect(mailer.sendCertificateRejectedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'learner@example.com', reason: 'Course not finished yet' }),
    );
  });

  it('requires a 3-500 character rejection note', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    expect((await api.post('/api/student-certificates/cert-1/reject').send({})).status).toBe(400);
    expect((await api.post('/api/student-certificates/cert-1/reject').send({ rejectionNote: 'no' })).status).toBe(400);
    expect((await api.post('/api/student-certificates/cert-1/reject').send({ rejectionNote: 'x'.repeat(501) })).status).toBe(400);
  });

  it('409s rejecting anything but REQUESTED', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'ISSUED', number: 'ME-26-000123' }));
    const res = await api.post('/api/student-certificates/cert-1/reject').send({ rejectionNote: 'Some reason' });
    expect(res.status).toBe(409);
  });

  it('revokes an ISSUED certificate with a reason, records who and when, audits and tells the learner', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow({ status: 'ISSUED', number: 'ME-26-000123' }))
      .mockResolvedValueOnce(certRow({
        status: 'REVOKED', number: 'ME-26-000123', revokedReason: 'Issued in error',
        revokedByName: 'Staff Person', revokedAt: NOW,
      }));
    const res = await api.post('/api/student-certificates/cert-1/revoke').send({ reason: 'Issued in error' });
    expect(res.status).toBe(200);
    const call = db.studentCertificate.updateMany.mock.calls[0][0];
    expect(call).toMatchObject({
      where: { id: 'cert-1', status: 'ISSUED' },
      data: { status: 'REVOKED', revokedReason: 'Issued in error', revokedById: 'u-staff', revokedByName: 'Staff Person' },
    });
    expect(call.data.revokedAt).toBeInstanceOf(Date);
    expect(audit).toHaveBeenCalledWith('u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_REVOKED', expect.any(String));
    expect(mailer.sendCertificateRevokedEmail).toHaveBeenCalledWith({
      to: 'learner@example.com',
      name: 'Learner One',
      courseTitle: 'Python Fundamentals – Essential',
      number: 'ME-26-000123',
      reason: 'Issued in error',
    });
    expect(res.body.emailSent).toBe(true);
    expect(res.body.certificate).toMatchObject({
      status: 'REVOKED',
      revokedReason: 'Issued in error',
      revokedByName: 'Staff Person',
      revokedAt: NOW.toISOString(),
    });
  });

  it('still revokes when the notice email fails', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow({ status: 'ISSUED', number: 'ME-26-000123' }))
      .mockResolvedValueOnce(certRow({ status: 'REVOKED', number: 'ME-26-000123' }));
    (mailer.sendCertificateRevokedEmail as jest.Mock).mockResolvedValueOnce(false);
    const res = await api.post('/api/student-certificates/cert-1/revoke').send({ reason: 'Issued in error' });
    expect(res.status).toBe(200);
    expect(res.body.emailSent).toBe(false);
  });

  it('REVOKED is final: cannot be revoked, corrected or re-approved', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'REVOKED', number: 'ME-26-000123' }));
    expect((await api.post('/api/student-certificates/cert-1/revoke').send({ reason: 'Again please' })).status).toBe(409);
    expect((await api.post('/api/student-certificates/cert-1/correct').send({ ...approveBody, reason: 'Typo in name' })).status).toBe(409);
    expect((await api.post('/api/student-certificates/cert-1/approve').send(approveBody)).status).toBe(409);
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it('requires a reason to revoke and only revokes ISSUED', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'ISSUED', number: 'ME-26-000123' }));
    expect((await api.post('/api/student-certificates/cert-1/revoke').send({})).status).toBe(400);
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'REQUESTED' }));
    expect((await api.post('/api/student-certificates/cert-1/revoke').send({ reason: 'Issued in error' })).status).toBe(409);
  });

  it('resends only ISSUED certificates and records emailSentAt', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(
      certRow({ status: 'ISSUED', number: 'ME-26-000123', completedOn: NOW, pdfB64: Buffer.from('%PDF-1.3 x').toString('base64') }),
    );
    const res = await api.post('/api/student-certificates/cert-1/resend');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.emailSentAt).toBeTruthy();
    // The staff row is loaded without the PDF; the PDF is fetched on its own.
    const selects = db.studentCertificate.findUnique.mock.calls.map((c: any[]) => c[0].select);
    expect(selects[0].pdfB64).toBeUndefined();
    expect(selects).toContainEqual({ pdfB64: true });
    expect((mail.sendCertificateIssuedEmail as jest.Mock).mock.calls[0][0].pdf.subarray(0, 5).toString()).toBe('%PDF-');

    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status: 'REVOKED', number: 'ME-26-000123' }));
    expect((await api.post('/api/student-certificates/cert-1/resend')).status).toBe(409);
  });

  it('lists by status, defaulting to REQUESTED, and rejects an unknown status', async () => {
    db.studentCertificate.findMany.mockResolvedValue([certRow()]);
    const res = await api.get('/api/student-certificates');
    expect(res.status).toBe(200);
    expect(db.studentCertificate.findMany.mock.calls[0][0].where).toEqual({ status: 'REQUESTED' });
    expect(res.body.certificates[0]).toMatchObject({
      studentEmail: 'learner@example.com',
      defaultDuration: '6 Weeks (42 hrs)',
      completionNote: null,
      requestedName: null,
      revokedByName: null,
      revokedAt: null,
    });
    for (const k of ['completionNote', 'requestedName', 'revokedByName', 'revokedAt']) {
      expect(db.studentCertificate.findMany.mock.calls[0][0].select[k]).toBe(true);
    }
    expect(res.body.certificates[0]).not.toHaveProperty('pdfB64');
    // The list never reads the stored PDF out of Postgres.
    const listArgs = db.studentCertificate.findMany.mock.calls[0][0];
    expect(listArgs.include).toBeUndefined();
    expect(listArgs.select).toBeDefined();
    expect(listArgs.select.pdfB64).toBeUndefined();

    await api.get('/api/student-certificates?status=all');
    expect(db.studentCertificate.findMany.mock.calls[1][0].where).toEqual({});

    expect((await api.get('/api/student-certificates?status=bogus')).status).toBe(400);
  });

  it.each(['founder', 'manager', 'lead', 'account_manager', 'sales_closer', 'demo_lead'])('allows role %s', async (role) => {
    mockCurrentUser.role = role;
    db.studentCertificate.findMany.mockResolvedValue([]);
    expect((await api.get('/api/student-certificates')).status).toBe(200);
  });

  it.each(['trainer', 'accounts', 'demo_intake', 'staff'])('forbids role %s', async (role) => {
    mockCurrentUser.role = role;
    expect((await api.get('/api/student-certificates')).status).toBe(403);
    expect((await api.post('/api/student-certificates/cert-1/approve').send(approveBody)).status).toBe(403);
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------- */
describe('staff: correct an issued certificate', () => {
  const issuedRow = () => certRow({
    status: 'ISSUED',
    number: 'ME-26-000123',
    nameOnCertificate: 'Lerner One',
    completedOn: new Date('2026-12-05T00:00:00Z'),
    issuedAt: NOW,
    completionNote: 'Trainer confirmed, 5 Dec',
    requestedName: 'Lerner One',
  });
  const body = {
    nameOnCertificate: 'Learner One',
    courseTitle: 'Python Fundamentals – Essential',
    duration: '6 Weeks (42 hrs)',
    completedOn: '2026-12-05',
    completionNote: 'Trainer confirmed, 5 Dec',
    reason: 'Typo in the learner name',
  };
  const correct = (b: any) => api.post('/api/student-certificates/cert-1/correct').send(b);

  it('keeps the number, re-renders and stores the PDF, audits old -> new and the reason', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(issuedRow())
      .mockResolvedValueOnce({ ...issuedRow(), nameOnCertificate: 'Learner One' });

    const res = await correct(body);

    expect(res.status).toBe(200);
    expect(db.$queryRaw).not.toHaveBeenCalled(); // no new number
    const call = db.studentCertificate.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'cert-1', status: 'ISSUED' });
    expect(call.data).toMatchObject({ nameOnCertificate: 'Learner One', completionNote: 'Trainer confirmed, 5 Dec' });
    expect(call.data).not.toHaveProperty('number');
    expect(call.data).not.toHaveProperty('requestedName');
    expect(call.data).not.toHaveProperty('status');
    expect(Buffer.from(call.data.pdfB64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    expect(audit).toHaveBeenCalledWith(
      'u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_CORRECTED',
      expect.stringContaining('name: "Lerner One" → "Learner One"'),
    );
    const details: string = (audit as jest.Mock).mock.calls[0][3];
    expect(details).toContain('ME-26-000123');
    expect(details).toContain('reason: Typo in the learner name');
    expect(details).not.toContain('course:'); // unchanged fields are not listed
    expect(mailer.sendCertificateIssuedEmail).not.toHaveBeenCalled();
    expect(res.body.emailSent).toBe(false);
    expect(res.body.certificate).toMatchObject({ number: 'ME-26-000123', nameOnCertificate: 'Learner One' });
  });

  it('re-emails the corrected certificate when asked, and records emailSentAt', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(issuedRow());
    const res = await correct({ ...body, resendEmail: true });
    expect(res.status).toBe(200);
    expect(res.body.emailSent).toBe(true);
    expect(mailer.sendCertificateIssuedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'learner@example.com', name: 'Learner One', number: 'ME-26-000123', corrected: true }),
    );
    expect(db.studentCertificate.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { emailSentAt: expect.any(Date) } }),
    );
  });

  it.each([
    ['missing reason', { reason: undefined }],
    ['short reason', { reason: 'no' }],
    ['reason over 300', { reason: 'x'.repeat(301) }],
    ['missing completion note', { completionNote: undefined }],
    ['bad name', { nameOnCertificate: 'राहुल' }],
    ['before payment', { completedOn: '2026-01-01' }],
    ['future', { completedOn: '2099-01-01' }],
    ['resendEmail not boolean', { resendEmail: 'yes' }],
  ])('400s an invalid correction (%s)', async (_l, over) => {
    db.studentCertificate.findUnique.mockResolvedValue(issuedRow());
    const res = await correct({ ...body, ...over });
    expect(res.status).toBe(400);
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
  });

  it.each(['REQUESTED', 'REJECTED', 'REVOKED'])('409s correcting a %s certificate', async (status) => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow({ status }));
    expect((await correct(body)).status).toBe(409);
  });

  it('404s an unknown certificate and 409s a lost race', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(null);
    expect((await correct(body)).status).toBe(404);
    db.studentCertificate.findUnique.mockResolvedValue(issuedRow());
    db.studentCertificate.updateMany.mockResolvedValue({ count: 0 });
    expect((await correct(body)).status).toBe(409);
    expect(audit).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------- */
describe('public verification', () => {
  const issued = {
    number: 'ME-26-000123',
    status: 'ISSUED',
    nameOnCertificate: 'Learner One',
    courseTitle: 'Python Fundamentals – Essential',
    duration: '6 Weeks (42 hrs)',
    completedOn: new Date('2026-12-05T00:00:00Z'),
    issuedAt: NOW,
  };

  it('reports a valid ISSUED certificate in the website\'s shape', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(issued);
    const res = await api.get('/api/public/certificates/ME-26-000123');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      valid: true,
      certificateNo: 'ME-26-000123',
      studentName: 'Learner One',
      courseName: 'Python Fundamentals – Essential',
      duration: '6 Weeks (42 hrs)',
      academyLocation: 'MITS Edge (live online)',
      issuedDate: '2026-12-05',
      issuedBy: 'MITS Edge',
      format: 'Live online course',
    });
  });

  it('accepts lower case and no dashes', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(issued);
    const res = await api.get('/api/public/certificates/me26000123');
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(db.studentCertificate.findUnique.mock.calls[0][0].where).toEqual({ number: 'ME-26-000123' });
  });

  it('says not valid for an unknown number', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(null);
    const res = await api.get('/api/public/certificates/ME-26-999999');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ valid: false, certificateNo: 'ME-26-999999' });
  });

  it('says not valid for a revoked certificate and leaks nothing about it', async () => {
    db.studentCertificate.findUnique.mockResolvedValue({ ...issued, status: 'REVOKED' });
    const res = await api.get('/api/public/certificates/ME-26-000123');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ valid: false, certificateNo: 'ME-26-000123' });
  });

  it('400s a malformed lookup (blank or over 40 characters)', async () => {
    expect((await api.get('/api/public/certificates/')).status).toBe(400);
    expect((await api.get(`/api/public/certificates/${'A'.repeat(41)}`)).status).toBe(400);
    expect((await api.get('/api/public/certificates/%20%20')).status).toBe(400);
    expect(db.studentCertificate.findUnique).not.toHaveBeenCalled();
  });

  it('needs no auth (no user or student is attached)', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(null);
    mockCurrentUser.role = 'nobody';
    expect((await api.get('/api/public/certificates/ME-26-000001')).status).toBe(200);
  });
});

/* ------------------------------------------------------------------------- */
describe('certificate numbers', () => {
  it('formats with a 2-digit year and 6-digit padding', () => {
    expect(formatCertificateNumber(123, new Date('2026-12-07T00:00:00Z'))).toBe('ME-26-000123');
    expect(formatCertificateNumber(BigInt(1234567), new Date('2027-01-01T00:00:00Z'))).toBe('ME-27-1234567');
  });

  it('normalises typed input', () => {
    expect(normaliseCertificateNumber(' me-26-000123 ')).toBe('ME-26-000123');
    expect(normaliseCertificateNumber('ME26000123')).toBe('ME-26-000123');
    expect(normaliseCertificateNumber('ME 26 000123')).toBe('ME-26-000123');
    expect(normaliseCertificateNumber('abc')).toBe('ABC');
  });
});

describe('name on certificate rule', () => {
  it('normalises like mitsedge.com: NFC, single spaces, straight apostrophes', () => {
    expect(nameOnCertificateField.parse('  Seán   O’Brien ')).toBe("Seán O'Brien");
    expect(nameOnCertificateField.parse('José Ruiz')).toBe('José Ruiz'); // e + combining accent -> é
  });

  it('uses the one rule message for every failure, length included', () => {
    for (const bad of ['X', 'A'.repeat(81), 'राहुल', '...']) {
      const r = nameOnCertificateField.safeParse(bad);
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.errors[0].message).toBe(NAME_RULE_MESSAGE);
    }
  });
});

describe('completion date helpers', () => {
  it('today in India runs ahead of UTC late in the UTC day', () => {
    expect(isoDay(todayIst(new Date('2026-12-07T10:00:00Z')))).toBe('2026-12-07');
    expect(isoDay(todayIst(new Date('2026-12-07T18:29:00Z')))).toBe('2026-12-07');
    expect(isoDay(todayIst(new Date('2026-12-07T18:31:00Z')))).toBe('2026-12-08');
  });

  it('compares the completion date with the UTC payment day', () => {
    const paid = new Date('2026-10-01T20:00:00Z'); // 2 Oct in India
    expect(completedBeforePaidError(new Date('2026-10-01T00:00:00Z'), paid)).toBeNull();
    expect(completedBeforePaidError(new Date('2026-09-30T00:00:00Z'), paid)).toMatch(/2026-10-01/);
    expect(completedBeforePaidError(new Date('2026-09-30T00:00:00Z'), null)).toBeNull();
  });
});

/* ------------------------------------------------------------------------- */
describe('certificate PDF builder', () => {
  const base = {
    number: 'ME-26-000123',
    name: 'Learner One',
    courseTitle: 'Python Fundamentals – Essential',
    duration: '6 Weeks (42 hrs)',
    completedOn: new Date('2026-12-05T00:00:00Z'),
    verifyUrl: verifyUrlFor('ME-26-000123'),
  };

  it('returns a PDF buffer', async () => {
    const pdf = await buildStudentCertificatePdf(base);
    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(5000);
  });

  /** Every string drawn with doc.text, so tests can read the page without parsing PDF streams. */
  async function drawnText(input: Parameters<typeof buildStudentCertificatePdf>[0]): Promise<string[]> {
    const spy = jest.spyOn(PDFDocument.prototype as any, 'text');
    try {
      await buildStudentCertificatePdf(input);
      return spy.mock.calls.map((c: any[]) => String(c[0]));
    } finally {
      spy.mockRestore();
    }
  }

  it('prints the signatory, the details and no grade line', async () => {
    const text = await drawnText(base);
    expect(text).toContain('Samita Gupta');
    expect(text).toContain('Authorised signatory, MITS Edge');
    expect(text).toContain('Learner One');
    expect(text).toContain('Course duration: 6 Weeks (42 hrs)');
    expect(text).toContain('Completed on 5 December 2026');
    expect(text).toContain('Certificate No. ME-26-000123');
    expect(text.some((t) => /grade/i.test(t))).toBe(false);
  });

  it('does not throw on a very long name and course title, or non-Latin text', async () => {
    const pdf = await buildStudentCertificatePdf({
      ...base,
      name: 'Maximiliana Alexandrina Konstantinopoulou-Vanderbilt de la Cruz y Montenegro Fitzgerald',
      courseTitle: 'A '.repeat(120) + 'Very Long Course Title',
      duration: null,
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');

    const pdf2 = await buildStudentCertificatePdf({ ...base, name: 'राहुल शर्मा Łukasz Ślusarczyk' });
    expect(pdf2.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('maps text the built-in fonts cannot draw', () => {
    expect(toWinAnsi('Łukasz Ślusarczyk')).toBe('Lukasz Slusarczyk');
    expect(toWinAnsi('José Müller – Ø')).toBe('José Müller – Ø');
  });

  it('builds the verification URL with the number', () => {
    expect(verifyUrlFor('ME-26-000123')).toBe('https://mitsedge.com/certificate-verification?no=ME-26-000123');
  });
});
