/**
 * Certificates inbox for MITS Edge learners.
 * Learners apply on mitsedge.com; staff review here, issue the PDF (emailed to the learner),
 * reject with a note, or revoke an issued certificate. API: /api/student-certificates.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Award, CheckCircle2, XCircle, Download, Mail, Ban, FileText } from 'lucide-react';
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
}

interface ApproveBody {
  nameOnCertificate: string;
  courseTitle: string;
  duration: string;
  completedOn: string;
  grade?: string;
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

function fmtDate(d: string | null) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtDateTime(d: string | null) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function todayLocal() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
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

/* ── Approve dialog ─────────────────────────────────────────────────────── */
function ApproveDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [form, setForm] = useState<ApproveBody>(() => ({
    nameOnCertificate: cert.nameOnCertificate,
    courseTitle: cert.courseTitle,
    duration: cert.defaultDuration || cert.duration || '',
    completedOn: todayLocal(),
    grade: '',
  }));
  const [previewing, setPreviewing] = useState(false);

  const body = (): ApproveBody => {
    const b: ApproveBody = {
      nameOnCertificate: form.nameOnCertificate.trim(),
      courseTitle: form.courseTitle.trim(),
      duration: form.duration.trim(),
      completedOn: form.completedOn,
    };
    const g = form.grade?.trim();
    if (g) b.grade = g;
    return b;
  };

  const valid = form.nameOnCertificate.trim().length >= 2 && form.courseTitle.trim().length > 0 && !!form.completedOn;

  const approve = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/approve`, body()),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      const c = r?.data?.certificate as StaffCertificate | undefined;
      const label = c?.number ? `Certificate ${c.number}` : 'Certificate';
      if (c?.emailSentAt) showToast(`${label} issued and emailed to the learner`);
      else showToast(`${label} issued, but the email was not sent — use Resend`, 'warning');
      onClose();
    },
    onError: (e: any) => showToast(errMsg(e, 'Could not issue certificate'), 'error'),
  });

  const preview = async () => {
    // Open the tab synchronously so popup blockers allow it, then point it at the PDF.
    const win = window.open('', '_blank');
    setPreviewing(true);
    try {
      const r = await api.post(`/student-certificates/${cert.id}/preview`, body(), { responseType: 'blob' });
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

  const set = (k: keyof ApproveBody) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent
        title="Approve certificate"
        description={`Check the details exactly as they will print. Approving assigns a certificate number, stores the PDF and emails it to ${cert.studentEmail}.`}
      >
        {cert.learnerNote && (
          <div className="mb-4 px-3 py-2 rounded-lg text-[12px]" style={{ background: 'var(--bg-input)', border: '1px solid var(--brand-borderSoft)' }}>
            <span className="muted">Learner note:</span> <span style={{ color: 'var(--brand-text)' }}>{cert.learnerNote}</span>
          </div>
        )}
        <div className="form-row">
          <Label htmlFor="cert-name">Name on certificate</Label>
          <Input id="cert-name" value={form.nameOnCertificate} onChange={set('nameOnCertificate')} maxLength={80} />
        </div>
        <div className="form-row">
          <Label htmlFor="cert-course">Course title</Label>
          <Input id="cert-course" value={form.courseTitle} onChange={set('courseTitle')} />
        </div>
        <div className="form-row">
          <Label htmlFor="cert-duration">Duration</Label>
          <Input id="cert-duration" value={form.duration} onChange={set('duration')} placeholder="e.g. 6 Months (180 hrs)" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="form-row">
            <Label htmlFor="cert-completed">Completion date</Label>
            <Input id="cert-completed" type="date" value={form.completedOn} onChange={set('completedOn')} max={todayLocal()} />
          </div>
          <div className="form-row">
            <Label htmlFor="cert-grade">Grade (optional)</Label>
            <Input id="cert-grade" value={form.grade || ''} onChange={set('grade')} placeholder="Leave blank to omit" maxLength={40} />
          </div>
        </div>
        <DialogFooter>
          <Button onClick={onClose} disabled={approve.isPending}>Cancel</Button>
          <Button onClick={preview} disabled={!valid || previewing} loading={previewing}>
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

/* ── Reject dialog ──────────────────────────────────────────────────────── */
function RejectDialog({ cert, open, onClose }: { cert: StaffCertificate; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const [note, setNote] = useState('');
  const reject = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/reject`, { rejectionNote: note.trim() }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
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
  const revoke = useMutation({
    mutationFn: () => api.post(`/student-certificates/${cert.id}/revoke`, { reason: reason.trim() }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['student-certificates'] });
      showToast(`Certificate ${cert.number || ''} revoked`);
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
          description="After revoking, verification on mitsedge.com will say this certificate is not valid. This is recorded in the audit log."
          className="max-w-[480px]"
        >
          <div className="form-row">
            <Label htmlFor="cert-revoke">Reason (internal)</Label>
            <Textarea id="cert-revoke" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </div>
          <DialogFooter>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="danger" disabled={!reason.trim()} onClick={() => setConfirming(true)}>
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
  const [dialog, setDialog] = useState<'approve' | 'reject' | 'revoke' | null>(null);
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
          <Button size="sm" onClick={() => resend.mutate()} loading={resend.isPending} disabled={resend.isPending}><Mail size={11} /> Resend</Button>
          <Button size="sm" variant="danger" onClick={() => setDialog('revoke')}><Ban size={11} /> Revoke</Button>
        </>
      )}
      {dialog === 'approve' && <ApproveDialog cert={cert} open onClose={close} />}
      {dialog === 'reject' && <RejectDialog cert={cert} open onClose={close} />}
      {dialog === 'revoke' && <RevokeDialog cert={cert} open onClose={close} />}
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
          <div className="card p-4 text-[13px]" style={{ color: '#fca5a5' }}>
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
                        <div className="muted" style={{ whiteSpace: 'nowrap' }}>Completed {fmtDate(c.completedOn)}</div>
                      )}
                      {c.reviewedByName && (
                        <div className="muted" style={{ whiteSpace: 'nowrap' }}>By {c.reviewedByName} · {fmtDate(c.reviewedAt)}</div>
                      )}
                      {c.status === 'REJECTED' && c.rejectionNote && (
                        <div className="mt-1" style={{ color: '#fca5a5', maxWidth: 220 }}>Reason: {c.rejectionNote}</div>
                      )}
                      {c.status === 'REVOKED' && c.revokedReason && (
                        <div className="mt-1" style={{ color: '#fca5a5', maxWidth: 220 }}>Revoked: {c.revokedReason}</div>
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
