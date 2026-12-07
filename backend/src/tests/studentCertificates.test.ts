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
}));

import { prisma } from '../lib/prisma';
import { audit } from '../lib/audit';
import * as mail from '../lib/studentCertificateEmail';
import {
  studentCertificatesRouter,
  publicCertificatesRouter,
  staffCertificatesRouter,
} from '../routes/studentCertificates';
import { normaliseCertificateNumber, formatCertificateNumber } from '../lib/studentCertificates';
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
    purchase: { paidAt: NOW },
    ...over,
  };
}

const paidPurchase = { id: 'pur-1', courseId: 1003, courseTitle: 'Python Fundamentals – Essential', status: 'PAID' };

beforeEach(() => {
  jest.clearAllMocks();
  mockCurrentUser.role = 'founder';
  db.studentPurchase.findFirst.mockResolvedValue(paidPurchase);
  db.studentCertificate.findUnique.mockResolvedValue(null);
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
    });
    expect(res.body.certificate).toMatchObject({ status: 'REQUESTED', number: null, purchaseId: 'pur-1' });
    expect(res.body.certificate).not.toHaveProperty('pdfB64');
    expect(mailer.sendCertificateRequestAlert).toHaveBeenCalledTimes(1);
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
  ])('400s a bad name (%s)', async (_label, name) => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: name });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('400s a note over 500 characters', async () => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'Learner One', note: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });

  it('accepts non-Latin unicode letters', async () => {
    const res = await apply({ purchaseId: 'pur-1', nameOnCertificate: 'राहुल शर्मा' });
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
  });

  it('lists only the caller\'s certificates and never the PDF', async () => {
    db.studentCertificate.findMany.mockResolvedValue([certRow({ status: 'ISSUED', number: 'ME-26-000123', issuedAt: NOW })]);
    const res = await api.get('/api/student/me/certificates');
    expect(res.status).toBe(200);
    expect(db.studentCertificate.findMany.mock.calls[0][0].where).toEqual({ studentId: 'stu-1' });
    expect(res.body.certificates[0]).toMatchObject({ number: 'ME-26-000123', status: 'ISSUED' });
    expect(res.body.certificates[0]).not.toHaveProperty('pdfB64');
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
    expect(audit).toHaveBeenCalledWith('u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_ISSUED', expect.stringContaining('000123'));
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
    ['missing course title', { courseTitle: '' }],
    ['bad name', { nameOnCertificate: 'X' }],
  ])('400s an invalid approve body (%s)', async (_l, over) => {
    db.studentCertificate.findUnique.mockResolvedValue(certRow());
    const res = await api.post('/api/student-certificates/cert-1/approve').send({ ...approveBody, ...over });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('404s an unknown certificate', async () => {
    db.studentCertificate.findUnique.mockResolvedValue(null);
    const res = await api.post('/api/student-certificates/nope/approve').send(approveBody);
    expect(res.status).toBe(404);
  });

  it('previews a PDF without saving anything', async () => {
    db.studentCertificate.findUnique.mockResolvedValue({ id: 'cert-1' });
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

  it('revokes an ISSUED certificate with a reason and audits it', async () => {
    db.studentCertificate.findUnique
      .mockResolvedValueOnce(certRow({ status: 'ISSUED', number: 'ME-26-000123' }))
      .mockResolvedValueOnce(certRow({ status: 'REVOKED', number: 'ME-26-000123', revokedReason: 'Issued in error' }));
    const res = await api.post('/api/student-certificates/cert-1/revoke').send({ reason: 'Issued in error' });
    expect(res.status).toBe(200);
    expect(db.studentCertificate.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'cert-1', status: 'ISSUED' },
      data: { status: 'REVOKED', revokedReason: 'Issued in error' },
    });
    expect(audit).toHaveBeenCalledWith('u-staff', 'Staff Person', 'STUDENT_CERTIFICATE_REVOKED', expect.any(String));
    expect(res.body.certificate.status).toBe('REVOKED');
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
    });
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

  it.each(['founder', 'manager', 'lead', 'account_manager', 'sales_closer'])('allows role %s', async (role) => {
    mockCurrentUser.role = role;
    db.studentCertificate.findMany.mockResolvedValue([]);
    expect((await api.get('/api/student-certificates')).status).toBe(200);
  });

  it.each(['trainer', 'accounts', 'demo_lead'])('forbids role %s', async (role) => {
    mockCurrentUser.role = role;
    expect((await api.get('/api/student-certificates')).status).toBe(403);
    expect((await api.post('/api/student-certificates/cert-1/approve').send(approveBody)).status).toBe(403);
    expect(db.studentCertificate.updateMany).not.toHaveBeenCalled();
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

  it('does not throw on a very long name and course title, a grade, or non-Latin text', async () => {
    const pdf = await buildStudentCertificatePdf({
      ...base,
      name: 'Maximiliana Alexandrina Konstantinopoulou-Vanderbilt de la Cruz y Montenegro Fitzgerald',
      courseTitle: 'A '.repeat(120) + 'Very Long Course Title',
      grade: 'Distinction',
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
