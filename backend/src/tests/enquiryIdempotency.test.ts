/**
 * POST /api/enquiries: a website retry (same clientId) never creates a second
 * enquiry or a second staff alert, and a retry after a crash still sends the
 * alert once. Requests without clientId behave as before.
 *
 * ./prisma and ./enquiryEmail are mocked: nothing is stored or sent.  Run:  npx jest enquiryIdempotency
 */
import express from 'express';
import supertest from 'supertest';

jest.mock('../lib/auth', () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../lib/audit', () => ({ audit: jest.fn() }));
jest.mock('../lib/prisma', () => ({
  prisma: {
    enquiry: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock('../lib/enquiryEmail', () => ({
  sendEnquiryNotification: jest.fn(),
  prepareEnquiryNotification: jest.fn().mockResolvedValue({ outboxId: 'o1' }),
  deliverEnquiryNotification: jest.fn().mockResolvedValue({ ok: true }),
}));

import { prisma } from '../lib/prisma';
import { prepareEnquiryNotification, deliverEnquiryNotification } from '../lib/enquiryEmail';
import { enquiriesRouter, parseClientId } from '../routes/enquiries';

const db = (prisma as any).enquiry;
const prepare = prepareEnquiryNotification as jest.Mock;
const deliver = deliverEnquiryNotification as jest.Mock;

const app = express();
app.use(express.json());
app.use('/api/enquiries', enquiriesRouter);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));
const api = supertest(app);

const KEY = 'test-enquiry-key';
const CID = '3f0c9a52-7b1e-4d2a-9c11-0a1b2c3d4e5f';
const lead = { name: 'Test Lead', email: 'lead@example.com', phone: '+14165550123', course: 'Python', message: 'hi' };
const row = (over: Record<string, unknown> = {}) => ({ id: 'e1', clientId: CID, alertHeldAt: null, ...lead, ...over });

beforeAll(() => { process.env.ENQUIRY_WEBHOOK_SECRET = KEY; });
beforeEach(() => {
  jest.clearAllMocks();
  db.findUnique.mockResolvedValue(null);
  db.create.mockImplementation(async ({ data }: any) => row({ clientId: data.clientId }));
  db.updateMany.mockResolvedValue({ count: 1 });
});

const post = (body: object) => api.post('/api/enquiries').set('x-enquiry-key', KEY).send(body);

describe('POST /api/enquiries', () => {
  it('first submission: creates, claims the alert, answers 201, sends once', async () => {
    const r = await post({ ...lead, clientId: CID });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ ok: true, id: 'e1', duplicate: false });
    expect(db.create.mock.calls[0][0].data.clientId).toBe(CID);
    expect(db.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', alertHeldAt: null }, data: { alertHeldAt: expect.any(Date) } });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('retry with the same clientId after success: no new row, no second alert', async () => {
    db.findUnique.mockResolvedValue(row({ alertHeldAt: new Date() }));
    db.updateMany.mockResolvedValue({ count: 0 });
    const r = await post({ ...lead, clientId: CID });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, id: 'e1', duplicate: true });
    expect(db.create).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it('retry after a crash between saving and the alert: alert is sent once', async () => {
    db.findUnique.mockResolvedValue(row({ alertHeldAt: null }));
    const r = await post({ ...lead, clientId: CID });
    expect(r.status).toBe(200);
    expect(r.body.duplicate).toBe(true);
    expect(db.create).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('two retries racing on create: the loser reads the winner row', async () => {
    db.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    db.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    db.updateMany.mockResolvedValue({ count: 0 }); // the winner already claimed the alert
    const r = await post({ ...lead, clientId: CID });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: 'e1', duplicate: true });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('without clientId behaves as before (always a new enquiry)', async () => {
    const r = await post(lead);
    expect(r.status).toBe(201);
    expect(db.findUnique).not.toHaveBeenCalled();
    expect(db.create.mock.calls[0][0].data.clientId).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('still rejects a wrong key and a missing name', async () => {
    expect((await api.post('/api/enquiries').set('x-enquiry-key', 'nope').send(lead)).status).toBe(401);
    expect((await post({ ...lead, name: ' ' })).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe('parseClientId', () => {
  it('accepts uuid-like ids and ignores anything else', () => {
    expect(parseClientId(CID)).toBe(CID);
    expect(parseClientId('short')).toBeNull();
    expect(parseClientId('has spaces in it')).toBeNull();
    expect(parseClientId('x'.repeat(65))).toBeNull();
    expect(parseClientId(42)).toBeNull();
    expect(parseClientId(undefined)).toBeNull();
  });
});
