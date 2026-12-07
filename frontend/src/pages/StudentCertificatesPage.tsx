/**
 * Certificates inbox for MITS Edge learners.
 * Learners apply on mitsedge.com; staff review here, issue the PDF (emailed to the learner),
 * reject with a note, or revoke an issued certificate. API: /api/student-certificates.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Award, CheckCircle2, XCircle, Download, Mail, Ban, FileText, PencilLine } from 'lucide-react';
import { api } from '@/lib/api';
import { useUI } from '@/store/ui';
import { useAuth } from '@/store/auth';
import { Topbar, Page } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Input, Textarea, Label } from '@/components/ui/input';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Pill } from '@/components/ui/pill';
import { EmptyState } from '@/components/EmptyState';

type CertStatus = 'REQUESTED' | 'ISSUED' | 'REJECTED' | 'REVOKED';
type Tab = CertStatus | 'all';

interface StaffCertificate {
  id: string;
  purchaseId: string;
  courseId: number;
  courseTitle: string;
  nameOnCertificate: string;
  /** The name the learner first asked for at apply time (never overwritten). */
  requestedName?: string | null;
  status: CertStatus;
  number: string | null;
  duration: string | null;
  completedOn: string | null;
  requestedAt: string;
  issuedAt: string | null;
  rejectionNote: string | null;
  studentId: string;
  studentEmail: string;
  studentName: string;
  learnerNote: string | null;
  paidAt: string | null;
  defaultDuration: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  emailSentAt: string | null;
  revokedReason: string | null;
  revokedByName?: string | null;
  revokedAt?: string | null;
  /** Internal: how staff confirmed completion. Never shown to learners. */
  completionNote?: string | null;
}

/** Fields printed on the certificate plus the internal completion note. */
interface CertDetails {
  nameOnCertificate: string;
  courseTitle: string;
  duration: string;
  completedOn: string;
  completionNote: string;
}

const TABS: { key: Tab; label: string }[] = [
  { key: 'REQUESTED', label: 'Requested' },
  { key: 'ISSUED', label: 'Issued' },
  { key: 'REJECTED', label: 'Rejected' },
  { key: 'REVOKED', label: 'Revoked' },
  { key: 'all', label: 'All' },
];

const STATUS_PILL: Record<CertStatus, 'amber' | 'green' | 'red' | 'grey'> = {
  REQUESTED: 'amber',
  ISSUED: 'green',
  REJECTED: 'red',
  REVOKED: 'grey',
};

function fmtDate(d: string | null | undefined) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** For date-only values stored as UTC midnight (completedOn): format the UTC calendar day. */
function fmtDay(d: string | null | undefined) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function fmtDateTime(d: string | null | undefined) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function todayLocal() {
  return ymd(new Date());
}

/** Local YYYY-MM-DD of an ISO timestamp (or '' when missing). */
function isoToYmd(d: string | null | undefined) {
  return d ? ymd(new Date(d)) : '';
}

/**
 * UTC YYYY-MM-DD of an ISO timestamp (or '' when missing). Used for completedOn (a
 * date-only value stored as UTC midnight, so the local day would be a day early west
 * of UTC) and for the payment day, which the backend also compares by UTC date
 * (completedBeforePaidError), so the min, the client error and the server error agree.
 */
function utcYmd(d: string | null | undefined) {
  return d ? new Date(d).toISOString().slice(0, 10) : '';
}

function daysAgo(d: string) {
  const ms = new Date(todayLocal()).getTime() - new Date(isoToYmd(d)).getTime();
  return Math.max(0, Math.round(ms / 86_400_000));
}

/**
 * Rough minimum length of a course from a catalog duration such as "6 Weeks (42 hrs)" or
 * "6 Months (180 hrs)". Returns null when the text cannot be read. Used for a warning only.
 */
function parseDurationDays(duration: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(week|wk|month|mo|day)/i.exec(duration || '');
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  if (unit.startsWith('w')) return Math.round(n * 7);
  if (unit.startsWith('m')) return Math.round(n * 30);
  return Math.round(n);
}

function addDays(ymdStr: string, days: number) {
  const [y, mo, d] = ymdStr.split('-').map(Number);
  return ymd(new Date(y, mo - 1, d + days));
}

/* Name rule — must match the Hub backend and mitsedge.com exactly (same clean-up, same message). */
const NAME_RE = /^[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF .'\-,]{2,80}$/;
const HAS_LETTER_RE = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]/;
const NAME_MSG = 'Please write your name in English letters, as it should appear on the certificate.';

/** NFC, trim, single spaces, curly apostrophes made straight — as the backend and mitsedge.com do. */
function normaliseName(raw: string) {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ').replace(/[\u2018\u2019]/g, "'");
}

function validateDetails(f: CertDetails, paidAt: string | null): Partial<Record<keyof CertDetails, string>> {
  const errs: Partial<Record<keyof CertDetails, string>> = {};
  const name = normaliseName(f.nameOnCertificate);
  if (!NAME_RE.test(name) || !HAS_LETTER_RE.test(name)) errs.nameOnCertificate = NAME_MSG;
  const title = f.courseTitle.trim();
  if (title.length < 2) errs.courseTitle = 'Course title is required (at least 2 characters).';
  else if (title.length > 160) errs.courseTitle = 'Course title must be 160 characters or fewer.';
  const dur = f.duration.trim();
  if (!dur) errs.duration = 'Duration is required.';
  else if (dur.length > 60) errs.duration = 'Duration must be 60 characters or fewer.';
  if (!f.completedOn) errs.completedOn = 'Choose the completion date.';
  else if (f.completedOn > todayLocal()) errs.completedOn = 'Completion date cannot be in the future.';
  else if (paidAt && f.completedOn < utcYmd(paidAt)) errs.completedOn = `Completion date cannot be before the payment date (${fmtDay(utcYmd(paidAt))}).`;
  const note = f.completionNote.trim();
  if (note.length < 3) errs.completionNote = 'Say how completion was confirmed (at least 3 characters).';
  else if (note.length > 300) errs.completionNote = 'Keep this to 300 characters or fewer.';
  return errs;
}

function detailsBody(f: CertDetails): CertDetails {
  return {
    nameOnCertificate: normaliseName(f.nameOnCertificate),
    courseTitle: f.courseTitle.trim(),
    duration: f.duration.trim(),
    completedOn: f.completedOn,
    completionNote: f.completionNote.trim(),
  };
}

function errMsg(e: any, fallback = 'Failed') {
  return e?.response?.data?.error || e?.message || fallback;
}

/** Axios blob responses hide JSON error bodies inside a Blob; unwrap them for the toast. */
async function blobErrMsg(e: any, fallback: string) {
  const data = e?.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      if (parsed?.error) return parsed.error as string;
    } catch { /* keep fallback */ }
  }
  return errMsg(e, fallback);
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function FieldError({ id, msg }: { id: string; msg?: string }) {
  if (!msg) return null;
  // Plain text tied to its field with aria-describedby; no role="alert", so screen
  // readers are not interrupted on every keystroke. Shown only after a blur.
  return <div id={id} className="text-[11px] mt-1" style={{ color: 'var(--status-red)' }}>{msg}</div>;
}

/* ── Shared certificate details form (approve + correct) ────────────────── */
function CertDetailsFields({
  idPrefix, cert, form, setForm, errors, touched,
}: {
  idPrefix: string;
  cert: StaffCertificate;
  form: CertDetails;
  setForm: React.Dispatch<React.SetStateAction<CertDetails>>;
  errors: Partial<Record<keyof CertDetails, string>>;
  touched: boolean;
}) {
  const set = (k: keyof CertDetails) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const show = (k: keyof CertDetails) => (touched ? errors[k] : undefined);
  const id = (k: string) => `${idPrefix}-${k}`;
  const describedBy = (k: keyof CertDetails, extra?: string) =>
    [show(k) ? id(`${k}-err`) : '', extra || ''].filter(Boolean).join(' ') || undefined;

  // Amber warning (never blocks): completion earlier than payment date + the course length.
  const courseDays = parseDurationDays(form.duration || cert.defaultDuration || '');
  const earliestLikely = cert.paidAt && courseDays ? addDays(utcYmd(cert.paidAt), courseDays) : null;
  const earlyWarning = !!(form.completedOn && earliestLikely && form.completedOn < earliestLikely && !errors.completedOn);

  return (
    <>
      <div className="mb-4 px-3 py-2 rounded-lg text-[12px] space-y-0.5" style={{ background: 'var(--bg-input)', border: '1px solid var(--brand-borderSoft)' }}>
        <div>
          <span className="muted">Paid on:</span>{' '}
          <span style={{ color: 'var(--brand-text)' }}>
            {cert.paidAt ? `${fmtDate(cert.paidAt)} (${daysAgo(cert.paidAt)} days ago)` : 'unknown'}
          </span>
        </div>
        <div>
          <span className="muted">Course duration (catalog):</span>{' '}
          <span style={{ color: 'var(--brand-text)' }}>{cert.defaultDuration || 'not listed'}</span>
        </div>
        {cert.requestedName && cert.requestedName !== normaliseName(form.nameOnCertificate) && (
          <div><span className="muted">Learner asked for:</span> <span style={{ color: 'var(--brand-text)' }}>{cert.requestedName}</span></div>
        )}
        {cert.learnerNote && (
          <div><span className="muted">Learner note:</span> <span style={{ color: 'var(--brand-text)' }}>{cert.learnerNote}</span></div>
        )}
      </div>
      <div className="form-row">
        <Label htmlFor={id('name')}>Name on certificate</Label>
        <Input id={id('name')} value={form.nameOnCertificate} onChange={set('nameOnCertificate')} maxLength={80}
          aria-invalid={!!show('nameOnCertificate')} aria-describedby={describedBy('nameOnCertificate')} />
        <FieldError id={id('nameOnCertificate-err')} msg={show('nameOnCertificate')} />
      </div>
      <div className="form-row">
        <Label htmlFor={id('course')}>Course title</Label>
        <Input id={id('course')} value={form.courseTitle} onChange={set('courseTitle')} maxLength={160}
          aria-invalid={!!show('courseTitle')} aria-describedby={describedBy('courseTitle')} />
        <FieldError id={id('courseTitle-err')} msg={show('courseTitle')} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="form-row">
          <Label htmlFor={id('duration')}>Duration</Label>
          <Input id={id('duration')} value={form.duration} onChange={set('duration')} maxLength={60} placeholder="e.g. 6 Months (180 hrs)"
            aria-invalid={!!show('duration')} aria-describedby={describedBy('duration')} />
          <FieldError id={id('duration-err')} msg={show('duration')} />
        </div>
        <div className="form-row">
          <Label htmlFor={id('completed')}>Completion date</Label>
          <Input id={id('completed')} type="date" value={form.completedOn} onChange={set('completedOn')}
            min={utcYmd(cert.paidAt) || undefined} max={todayLocal()} required
            aria-invalid={!!show('completedOn')}
            aria-describedby={describedBy('completedOn', earlyWarning ? id('early') : '')} />
          <FieldError id={id('completedOn-err')} msg={show('completedOn')} />
        </div>
      </div>
      {earlyWarning && (
        <div id={id('early')} role="status" className="mb-3 px-3 py-2 rounded-lg text-[12px]"
          style={{
            background: 'color-mix(in srgb, var(--status-amber) 12%, transparent)',
            border: '1px solid var(--status-amber)',
            borderLeftWidth: 4,
            color: 'var(--brand-text)', // body text keeps theme contrast; the amber border marks it as a warning
          }}>
          <strong style={{ color: 'var(--status-amber)' }}>Check:</strong>{' '}
          this date is earlier than the payment date plus the course length (about {fmtDay(earliestLikely)}).
          Check the learner really finished the course before issuing.
        </div>
      )}
      <div className="form-row">
        <Label htmlFor={id('note')}>How was completion confirmed? (internal)</Label>
        <Textarea id={id('note')} value={form.completionNote} onChange={set('completionNote')} maxLength={300}
          placeholder="e.g. Trainer confirmed attendance and project, 5 Dec"
          aria-invalid={!!show('completionNote')} aria-describedby={[id('note-hint'), show('completionNote') ? id('completionNote-err') : ''].filter(Boolean).join(' ')} />
        <div id={id('note-hint')} className="text-[10px] muted mt-1">
          {form.completionNote.trim().length}/300 — staff only; never shown to the learner or on verification.
        </div>
        <FieldError id={id('completionNote-err')} msg={show('completionNote')} />
      </div>
    </>
  );
}

/** Opens a PDF preview of the given details in a new tab (falls back to a download). */
function usePreview(cert: StaffCertificate) {
  const showToast = useUI((s) => s.showToast);
  const [previewing, setPreviewing] = useState(false);
  const preview = async (details: CertDetails) => {
    // Open the tab synchronously so popup blockers allow it, then point it at the PDF.
    const win = window.open('', '_blank');
    setPreviewing(true);
    try {
      const r = await api.post(`/student-certificates/${cert.id}/preview`, detailsBody(details), { responseType: 'blob' });
      const blob = new Blob([r.data], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      if (win) win.location.href = url;
      else triggerDownload(blob, 'MITS-Edge-Certificate-PREVIEW.pdf');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e: any) {
      win?.close();
      showToast(await blobErrMsg(e, 'Preview failed'), 'error');
    } finally {
      setPreviewing(false);
    }
  };
  return { preview, previewing };
}

/* ── Approve dialog ─────────────────────────────────────────────────────── */
function ApproveDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [form, setForm] = useState<CertDetails>(() => ({
    nameOnCertificate: cert.nameOnCertificate,
    courseTitle: cert.courseTitle,
    duration: cert.defaultDuration || cert.duration || '',
    completedOn: '', // deliberately empty: staff must pick the real date
    completionNote: '',
  }));
  const [touched, setTouched] = useState(false);
  const { preview, previewing } = usePreview(cert);
  const errors = validateDetails(form, cert.paidAt);
  const valid = Object.keys(errors).length === 0;

  const approve = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/approve`, detailsBody(form)),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      qc.invalidateQueries({ queryKey: ['nav-badges'] });
      const c = r?.data?.certificate as StaffCertificate | undefined;
      const label = c?.number ? `Certificate ${c.number}` : 'Certificate';
      if (c?.emailSentAt) showToast(`${label} issued and emailed to the learner`);
      else showToast(`${label} issued, but the email was not sent — use Resend`, 'warning');
      onClose();
    },
    onError: (e: any) => showToast(errMsg(e, 'Could not issue certificate'), 'error'),
  });

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent
        title="Approve certificate"
        description={`Check the details exactly as they will print. Approving assigns a certificate number, stores the PDF and emails it to ${cert.studentEmail}.`}
      >
        <div onBlur={() => setTouched(true)}>
          <CertDetailsFields idPrefix="cert-approve" cert={cert} form={form} setForm={setForm} errors={errors} touched={touched} />
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={approve.isPending}>Cancel</Button>
          <Button onClick={() => preview(form)} disabled={!valid || previewing} loading={previewing}>
            <FileText size={12} /> Preview PDF
          </Button>
          <Button variant="success" disabled={!valid || approve.isPending} loading={approve.isPending} onClick={() => approve.mutate()}>
            <CheckCircle2 size={12} /> Approve &amp; issue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── Correct dialog (ISSUED only; same number, re-rendered PDF) ─────────── */
function CorrectDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [form, setForm] = useState<CertDetails>(() => ({
    nameOnCertificate: cert.nameOnCertificate,
    courseTitle: cert.courseTitle,
    duration: cert.duration || cert.defaultDuration || '',
    completedOn: utcYmd(cert.completedOn),
    completionNote: cert.completionNote || '',
  }));
  const [reason, setReason] = useState('');
  const [resendEmail, setResendEmail] = useState(true);
  const [touched, setTouched] = useState(false);
  const { preview, previewing } = usePreview(cert);
  const errors = validateDetails(form, cert.paidAt);
  const reasonLen = reason.trim().length;
  const reasonErr = reasonLen < 3 ? 'Give a reason (at least 3 characters).' : reasonLen > 300 ? 'Keep the reason to 300 characters or fewer.' : undefined;
  const unchanged =
    normaliseName(form.nameOnCertificate) === cert.nameOnCertificate &&
    form.courseTitle.trim() === cert.courseTitle &&
    form.duration.trim() === (cert.duration || '') &&
    form.completedOn === utcYmd(cert.completedOn) &&
    form.completionNote.trim() === (cert.completionNote || '');
  const valid = Object.keys(errors).length === 0 && !reasonErr && !unchanged;

  const correct = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/correct`, { ...detailsBody(form), reason: reason.trim(), resendEmail }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      const c = r?.data?.certificate as StaffCertificate | undefined;
      const label = `Certificate ${c?.number || cert.number || ''}`.trim();
      if (!resendEmail) showToast(`${label} corrected`);
      else if (!(r?.data?.emailSent ?? (!!c?.emailSentAt && c.emailSentAt !== cert.emailSentAt))) showToast(`${label} corrected, but the email was not sent — use Resend`, 'warning');
      else showToast(`${label} corrected and emailed to the learner`);
      onClose();
    },
    onError: (e: any) => showToast(errMsg(e, 'Could not correct certificate'), 'error'),
  });

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent
        title={`Correct certificate ${cert.number || ''}`}
        description="Fix a mistake on an issued certificate. It keeps the same number; the PDF is re-created and the change is recorded in the audit log."
      >
        <div onBlur={() => setTouched(true)}>
          <CertDetailsFields idPrefix="cert-correct" cert={cert} form={form} setForm={setForm} errors={errors} touched={touched} />
          <div className="form-row">
            <Label htmlFor="cert-correct-reason">Reason for the correction (internal)</Label>
            <Textarea id="cert-correct-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300}
              placeholder="e.g. Learner reported a spelling mistake in the surname"
              aria-invalid={touched && !!reasonErr} aria-describedby={touched && reasonErr ? 'cert-correct-reason-err' : undefined} />
            <FieldError id="cert-correct-reason-err" msg={touched ? reasonErr : undefined} />
          </div>
          <label className="flex items-center gap-2 text-[12px] mb-2" style={{ color: 'var(--brand-text)' }}>
            <input type="checkbox" checked={resendEmail} onChange={(e) => setResendEmail(e.target.checked)} />
            Email the corrected certificate to {cert.studentEmail}
          </label>
          {unchanged && <div className="text-[11px] muted">Change at least one field to save a correction.</div>}
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={correct.isPending}>Cancel</Button>
          <Button onClick={() => preview(form)} disabled={Object.keys(errors).length > 0 || previewing} loading={previewing}>
            <FileText size={12} /> Preview PDF
          </Button>
          <Button variant="success" disabled={!valid || correct.isPending} loading={correct.isPending} onClick={() => correct.mutate()}>
            <PencilLine size={12} /> Save correction
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── Reject dialog ──────────────────────────────────────────────────────── */
function RejectDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [note, setNote] = useState('');
  const reject = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/reject`, { rejectionNote: note.trim() }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      qc.invalidateQueries({ queryKey: ['nav-badges'] });
      if (r?.data?.emailSent) showToast('Request rejected — learner emailed the reason');
      else showToast('Request rejected, but the email to the learner was not sent', 'warning');
      onClose();
    },
    onError: (e: any) => showToast(errMsg(e, 'Could not reject'), 'error'),
  });
  const len = note.trim().length;
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent
        title="Reject certificate request"
        description={`${cert.studentName} (${cert.studentEmail}) will be emailed this reason and can apply again.`}
        className="max-w-[480px]"
      >
        <div className="form-row">
          <Label htmlFor="cert-reject">Reason (shown to the learner)</Label>
          <Textarea id="cert-reject" autoFocus value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="e.g. The course is still in progress; please apply after your final session." />
          <div className="text-[10px] muted mt-1">{len}/500 — at least 3 characters</div>
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={reject.isPending}>Cancel</Button>
          <Button variant="danger" disabled={len < 3 || len > 500 || reject.isPending} loading={reject.isPending} onClick={() => reject.mutate()}>
            <XCircle size={12} /> Reject
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── Revoke dialog (reason, then confirm) ───────────────────────────────── */
function RevokeDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const len = reason.trim().length; // backend revokeSchema: 3–500
  const revoke = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/revoke`, { reason: reason.trim() }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      const label = `Certificate ${cert.number || ''}`.trim();
      if (r?.data?.emailSent === false) showToast(`${label} revoked, but the email to the learner was not sent`, 'warning');
      else showToast(`${label} revoked — learner emailed the reason`);
      setConfirming(false);
      onClose();
    },
    onError: (e: any) => { setConfirming(false); showToast(errMsg(e, 'Could not revoke'), 'error'); },
  });
  return (
    <>
      <Dialog open={open && !confirming} onOpenChange={(v) => { if (!v) onClose(); }}>
        <DialogContent
          title={`Revoke certificate ${cert.number || ''}`}
          description="Revoking is final: verification on mitsedge.com will say this certificate is not valid, and the learner is emailed the reason. To fix a typo, use Correct instead. This is recorded in the audit log."
          className="max-w-[480px]"
        >
          <div className="form-row">
            <Label htmlFor="cert-revoke">Reason (emailed to the learner)</Label>
            <Textarea id="cert-revoke" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
              aria-describedby="cert-revoke-count" />
            <div id="cert-revoke-count" className="text-[10px] muted mt-1">{len}/500 — at least 3 characters</div>
          </div>
          <DialogFooter>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="danger" disabled={len < 3 || len > 500} onClick={() => setConfirming(true)}>
              <Ban size={12} /> Revoke…
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={open && confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => revoke.mutate()}
        title="Revoke this certificate?"
        description={`${cert.nameOnCertificate} — ${cert.courseTitle} (${cert.number || 'no number'}). It will stop verifying as valid.`}
        confirmLabel="Yes, revoke"
        loading={revoke.isPending}
      />
    </>
  );
}

/* ── Row actions ────────────────────────────────────────────────────────── */
function RowActions({ cert }: { cert: StaffCertificate }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [dialog, setDialog] = useState<'approve' | 'reject' | 'revoke' | 'correct' | null>(null);
  const [downloading, setDownloading] = useState(false);

  const resend = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/resend`),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      if (r?.data?.ok === false) showToast('Email could not be sent — check mail settings', 'warning');
      else showToast(`Certificate emailed to ${cert.studentEmail}`);
    },
    onError: (e: any) => showToast(errMsg(e, 'Could not resend'), 'error'),
  });

  const download = async () => {
    setDownloading(true);
    try {
      const r = await api.get(`/student-certificates/${cert.id}/pdf`, { responseType: 'blob' });
      triggerDownload(new Blob([r.data], { type: 'application/pdf' }), `MITS-Edge-Certificate-${cert.number || cert.id}.pdf`);
    } catch (e: any) {
      showToast(await blobErrMsg(e, 'Download failed'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  const close = () => setDialog(null);

  return (
    <div className="flex items-center gap-1.5 flex-wrap justify-end" onClick={(e) => e.stopPropagation()}>
      {cert.status === 'REQUESTED' && (
        <>
          <Button size="sm" variant="success" onClick={() => setDialog('approve')}><CheckCircle2 size={11} /> Approve</Button>
          <Button size="sm" onClick={() => setDialog('reject')}><XCircle size={11} /> Reject</Button>
        </>
      )}
      {(cert.status === 'ISSUED' || cert.status === 'REVOKED') && (
        <Button size="sm" onClick={download} loading={downloading} disabled={downloading}><Download size={11} /> PDF</Button>
      )}
      {cert.status === 'ISSUED' && (
        <>
          <Button size="sm" onClick={() => setDialog('correct')}><PencilLine size={11} /> Correct</Button>
          <Button size="sm" onClick={() => resend.mutate()} loading={resend.isPending} disabled={resend.isPending}><Mail size={11} /> Resend</Button>
          <Button size="sm" variant="danger" onClick={() => setDialog('revoke')}><Ban size={11} /> Revoke</Button>
        </>
      )}
      {dialog === 'approve' && <ApproveDialog cert={cert} open onClose={close} />}
      {dialog === 'reject' && <RejectDialog cert={cert} open onClose={close} />}
      {dialog === 'revoke' && <RevokeDialog cert={cert} open onClose={close} />}
      {dialog === 'correct' && <CorrectDialog cert={cert} open onClose={close} />}
    </div>
  );
}

/* ── Page ───────────────────────────────────────────────────────────────── */
const STUDENT_DETAIL_ROLES = ['founder', 'manager', 'sales_closer'];

export function StudentCertificatesPage() {
  const [tab, setTab] = useState<Tab>('REQUESTED');
  const [search, setSearch] = useState('');
  const role = useAuth((s) => s.user?.role);
  // GET /api/students/:id only allows these roles; others see the name as plain text.
  const canOpenStudent = !!role && STUDENT_DETAIL_ROLES.includes(role);

  const { data, isLoading, isError, error } = useQuery<StaffCertificate[]>({
    queryKey: ['student-certificates', tab],
    queryFn: () => api.get('/student-certificates', { params: { status: tab } }).then((r: any) => r.data?.certificates || []),
  });

  const filtered = (data || []).filter((c) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return [c.studentName, c.studentEmail, c.nameOnCertificate, c.courseTitle, c.number || '']
      .some((v) => v.toLowerCase().includes(q));
  });

  return (
    <>
      <Topbar
        title="Certificates"
        subtitle="MITS Edge certificate requests from mitsedge.com learners"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <input
              placeholder="Search learner, course, number…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="input"
              style={{ width: 220 }}
              aria-label="Search certificates"
            />
            {TABS.map((t) => {
              const active = tab === t.key;
              return (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className="px-3 py-1.5 rounded-lg text-[12px] font-medium border transition-all"
                  aria-pressed={active}
                  style={{
                    background: active ? 'rgba(99,102,241,0.15)' : 'var(--bg-card)',
                    borderColor: active ? 'rgba(99,102,241,0.4)' : 'var(--brand-border)',
                    color: active ? '#a5b4fc' : 'var(--brand-textSecondary)',
                  }}
                >
                  {t.label}{active && data ? ` · ${search ? `${filtered.length}/${data.length}` : data.length}` : ''}
                </button>
              );
            })}
          </div>
        }
      />
      <Page>
        {isLoading && <div className="muted text-sm p-6">Loading…</div>}
        {isError && (
          <div className="card p-4 text-[13px]" style={{ color: 'var(--status-red)' }}>
            Could not load certificates: {errMsg(error, 'unknown error')}
          </div>
        )}
        {!isLoading && !isError && filtered.length === 0 ? (
          <EmptyState
            icon={Award}
            tone="grey"
            title={search ? 'No certificates match' : tab === 'REQUESTED' ? 'No pending requests' : 'Nothing here yet'}
            description={
              search
                ? 'Try a different search.'
                : tab === 'REQUESTED'
                  ? 'Learners apply for certificates from My Certificates on mitsedge.com.'
                  : 'Certificates with this status will appear here.'
            }
          />
        ) : !isLoading && !isError && (
          <div className="table-card">
            <table>
              <thead>
                <tr>
                  <th>Learner</th>
                  <th>Email</th>
                  <th>Course</th>
                  <th>Paid</th>
                  <th>Requested</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {canOpenStudent ? (
                        <Link to={`/students/${c.studentId}`} style={{ fontWeight: 600, color: 'var(--brand-text)' }}>
                          {c.nameOnCertificate}
                        </Link>
                      ) : (
                        <span style={{ fontWeight: 600, color: 'var(--brand-text)' }}>{c.nameOnCertificate}</span>
                      )}
                      {c.studentName && c.studentName !== c.nameOnCertificate && (
                        <div className="text-[11px] muted">Account: {c.studentName}</div>
                      )}
                      {c.learnerNote && (
                        <div className="text-[11px] muted mt-1" style={{ maxWidth: 260, whiteSpace: 'pre-wrap' }}>
                          Note: {c.learnerNote}
                        </div>
                      )}
                    </td>
                    <td className="text-[12px]">{c.studentEmail}</td>
                    <td className="text-[12px]">
                      <div style={{ color: 'var(--brand-text)' }}>{c.courseTitle}</div>
                      {(c.duration || c.defaultDuration) && (
                        <div className="text-[11px] muted">{c.duration || c.defaultDuration}</div>
                      )}
                    </td>
                    <td className="muted text-[11px]" style={{ whiteSpace: 'nowrap' }}>{fmtDate(c.paidAt)}</td>
                    <td className="muted text-[11px]" style={{ whiteSpace: 'nowrap' }}>{fmtDate(c.requestedAt)}</td>
                    <td className="text-[11px]">
                      <Pill color={STATUS_PILL[c.status] || 'grey'}>{c.status.toLowerCase()}</Pill>
                      {c.number && <div className="mono mt-1">{c.number}</div>}
                      {c.status === 'ISSUED' && (
                        <div className="muted mt-1" style={{ whiteSpace: 'nowrap' }}>
                          {c.emailSentAt ? `Emailed ${fmtDateTime(c.emailSentAt)}` : 'Not emailed yet'}
                        </div>
                      )}
                      {c.completedOn && c.status !== 'REQUESTED' && (
                        <div className="muted" style={{ whiteSpace: 'nowrap' }}>Completed {fmtDay(c.completedOn)}</div>
                      )}
                      {c.reviewedByName && (
                        <div className="muted" style={{ whiteSpace: 'nowrap' }}>
                          {c.status === 'REJECTED' ? 'Rejected' : c.status === 'REQUESTED' ? 'Reviewed' : 'Issued'} by {c.reviewedByName} · {fmtDate(c.reviewedAt)}
                        </div>
                      )}
                      {(c.status === 'ISSUED' || c.status === 'REVOKED') && c.completionNote && (
                        <div className="muted mt-1" style={{ maxWidth: 240, whiteSpace: 'pre-wrap' }}>Completion confirmed: {c.completionNote}</div>
                      )}
                      {c.status === 'REJECTED' && c.rejectionNote && (
                        <div className="mt-1" style={{ color: 'var(--status-red)', maxWidth: 220 }}>Reason: {c.rejectionNote}</div>
                      )}
                      {c.status === 'REVOKED' && (
                        <div className="mt-1" style={{ color: 'var(--status-red)', maxWidth: 240 }}>
                          Revoked{c.revokedByName ? ` by ${c.revokedByName}` : ''}{c.revokedAt ? ` on ${fmtDate(c.revokedAt)}` : ''}
                          {c.revokedReason ? ` — ${c.revokedReason}` : ''}
                        </div>
                      )}
                    </td>
                    <td><RowActions cert={c} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Page>
    </>
  );
}
