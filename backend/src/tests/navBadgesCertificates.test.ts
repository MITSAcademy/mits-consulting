/**
 * nav-badges: certificatesPending counts REQUESTED certificates for the roles
 * that can approve them, and is 0 for everyone else.
 *
 * Auth and prisma are mocked.  Run:  npx jest navBadgesCertificates
 */
import express from 'express';
import supertest from 'supertest';

const mockCurrentUser = { id: 'u-1', role: 'founder', name: 'Staff', email: 's@example.com' };
jest.mock('../lib/auth', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { ...mockCurrentUser }; next(); },
  requireRole: (...roles: string[]) => (req: any, res: any, next: any) =>
    roles.includes(req.user?.role) ? next() : res.status(403).json({ error: 'Forbidden' }),
}));

jest.mock('../lib/prisma', () => {
  const count = () => ({ count: jest.fn().mockResolvedValue(0) });
  return {
    prisma: {
      client: count(),
      leverageRequest: count(),
      sourcingRequest: count(),
      regularTraining: count(),
      studentCertificate: count(),
    },
  };
});

import { prisma } from '../lib/prisma';
import { metricsRouter } from '../routes/metrics';

const db = prisma as any;
const app = express();
app.use('/api/metrics', metricsRouter);
const api = supertest(app);

beforeEach(() => {
  jest.clearAllMocks();
  db.studentCertificate.count.mockResolvedValue(4);
});

describe('GET /api/metrics/nav-badges — certificatesPending', () => {
  it.each(['founder', 'manager', 'lead', 'account_manager', 'sales_closer', 'demo_lead'])(
    'counts REQUESTED certificates for %s',
    async (role) => {
      mockCurrentUser.role = role;
      const res = await api.get('/api/metrics/nav-badges');
      expect(res.status).toBe(200);
      expect(res.body.certificatesPending).toBe(4);
      expect(db.studentCertificate.count).toHaveBeenCalledWith({ where: { status: 'REQUESTED' } });
    },
  );

  it.each(['accounts', 'recruiter', 'demo_intake'])('is 0 for %s without querying', async (role) => {
    mockCurrentUser.role = role;
    const res = await api.get('/api/metrics/nav-badges');
    expect(res.status).toBe(200);
    expect(res.body.certificatesPending).toBe(0);
    expect(db.studentCertificate.count).not.toHaveBeenCalled();
  });
});
