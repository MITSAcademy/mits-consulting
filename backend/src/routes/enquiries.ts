import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole, AuthedRequest } from '../lib/auth';
import { audit } from '../lib/audit';
import { sendEnquiryNotification, prepareEnquiryNotification, deliverEnquiryNotification } from '../lib/enquiryEmail';

export const enquiriesRouter = Router();

const ALLOWED = ['founder', 'manager', 'demo_lead', 'sales_closer'];

// Tight limit on the public submit endpoint — a handful of form posts per minute is normal,
// anything past that is either abuse or a retry storm on the mitsedge.com side.
const submitLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
  skip: () => process.env.NODE_ENV !== 'production',
});

// POST /api/enquiries — public, called server-to-server by mitsedge.com's backend.
// Auth is a shared secret rather than a user session since there's no logged-in user here.
enquiriesRouter.post('/', submitLimiter, async (req, res) => {
  const key = req.headers['x-enquiry-key'];
  const expected = process.env.ENQUIRY_WEBHOOK_SECRET;
  if (!expected || key !== expected) return res.status(401).json({ error: 'Unauthorized' });

  const { name, email, phone, message, course } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  // The website retries an enquiry until it gets an answer (the Hub may be
  // restarting). With the same clientId a retry returns the existing row.
  const clientId = parseClientId(req.body?.clientId);

  let enquiry = clientId ? await prisma.enquiry.findUnique({ where: { clientId } }) : null;
  const duplicate = !!enquiry;
  if (!enquiry) {
    try {
      enquiry = await prisma.enquiry.create({
        data: {
          clientId,
          name: String(name).trim(),
          email: email?.trim() || null,
          phone: phone?.trim() || null,
          message: message?.trim() || null,
          course: course?.trim() || null,
        },
      });
    } catch (e: any) {
      // Two retries raced: the other one created it.
      if (e?.code !== 'P2002' || !clientId) throw e;
      enquiry = await prisma.enquiry.findUnique({ where: { clientId } });
      if (!enquiry) throw e;
    }
  }

  // Claim the staff alert exactly once (also covers "row saved, then the
  // process died before the alert was stored": the retry claims it).
  const claimed = await prisma.enquiry.updateMany({
    where: { id: enquiry.id, alertHeldAt: null },
    data: { alertHeldAt: new Date() },
  });
  if (claimed.count === 0) {
    return res.status(200).json({ ok: true, id: enquiry.id, duplicate: true });
  }
  // Store the alert in the outbox BEFORE answering, so a restart right after
  // the answer (deploy, memory full) cannot lose it. Never throws.
  const alert = await prepareEnquiryNotification(enquiry);
  res.status(duplicate ? 200 : 201).json({ ok: true, id: enquiry.id, duplicate });

  // Send after answering — never let a slow notification block the webhook response.
  deliverEnquiryNotification(alert).catch(() => {});
});

/** A website-generated id: 8-64 letters, digits or dashes; anything else is ignored. */
export function parseClientId(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(raw) ? raw : null;
}

// Everything below is internal — staff viewing/managing the enquiry inbox.
enquiriesRouter.use(requireAuth);

// POST /api/enquiries/test-notify — founder only, sends a sample notification email
enquiriesRouter.post('/test-notify', requireRole('founder'), async (_req, res) => {
  const result = await sendEnquiryNotification({
    name: 'Rahul Sharma (Test)',
    email: 'rahul.sharma@example.com',
    phone: '9876543210',
    course: 'Python Full Stack',
    message: 'I am interested in enrolling for the next batch. Please share details about fees and schedule.',
  });
  // Report what really happened instead of always saying "sent".
  res.status(result.ok ? 200 : 502).json({
    ...result,
    message: result.ok
      ? `Sample enquiry notification sent (${result.provider}${result.fellBack ? ', Samita Gmail failed so the system sender was used' : ''}).`
      : `Sample enquiry notification FAILED: ${result.error}${result.queued ? ' (queued for retry)' : ''}`,
  });
});

enquiriesRouter.get('/', requireRole(...ALLOWED), async (_req, res) => {
  const enquiries = await prisma.enquiry.findMany({
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  res.json(enquiries);
});

enquiriesRouter.patch('/:id', requireRole(...ALLOWED), async (req: AuthedRequest, res) => {
  const fields = ['status'];
  const data: any = {};
  for (const f of fields) if (f in req.body) data[f] = req.body[f];
  const enquiry = await prisma.enquiry.update({ where: { id: req.params.id }, data });
  res.json(enquiry);
});

enquiriesRouter.delete('/:id', requireRole('founder'), async (req: AuthedRequest, res) => {
  await prisma.enquiry.delete({ where: { id: req.params.id } });
  await audit(req.user!.id, req.user!.name, 'ENQUIRY_DELETE', req.params.id);
  res.json({ ok: true });
});

// POST /enquiries/:id/convert — convert enquiry into a Contact
enquiriesRouter.post('/:id/convert', requireRole(...ALLOWED), async (req: AuthedRequest, res) => {
  const enquiry = await prisma.enquiry.findUnique({ where: { id: req.params.id } });
  if (!enquiry) return res.status(404).json({ error: 'Enquiry not found' });
  if (enquiry.convertedToContactId) return res.status(409).json({ error: 'Already converted to a contact' });

  const contact = await prisma.contact.create({
    data: {
      name: enquiry.name,
      email: enquiry.email || null,
      source: 'Website enquiry',
      notes: enquiry.message || null,
      addedById: req.user!.id,
    },
  });
  await prisma.enquiry.update({
    where: { id: req.params.id },
    data: { convertedToContactId: contact.id, status: 'converted' },
  });
  await audit(req.user!.id, req.user!.name, 'ENQUIRY_CONVERT', `${enquiry.name} → contact ${contact.id}`);
  res.json({ contact });
});
