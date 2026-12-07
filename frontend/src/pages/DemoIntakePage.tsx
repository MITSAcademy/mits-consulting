import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Topbar, Page } from '@/components/layout/AppLayout';
import { Link } from 'react-router-dom';
import { Pill } from '@/components/ui/pill';
import { stageColor } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Input, Label, Select, Textarea } from '@/components/ui/input';
import { useState } from 'react';
import { useUI } from '@/store/ui';
import { useAuth } from '@/store/auth';
import { useActiveGroups, activeGroupHref } from '@/lib/activeGroups';
import { Plus, ChevronDown, ChevronUp, CheckCircle2, Search, Users, Loader2, AlertTriangle } from 'lucide-react';

// readOnly = true means cards are visible but not clickable (another team owns that stage)
const TEAM2_STAGES = [
  { key: 'Lead',               label: 'New leads',          readOnly: false },
  { key: 'IntakeSent',         label: 'Intake sent',        readOnly: false },
  { key: 'IntakeReceived',     label: 'Intake done',        readOnly: false },
  { key: 'InternalSearch',     label: 'Internal search',    readOnly: false },
  { key: 'WithRecruiters',     label: 'With recruiters',    readOnly: true  }, // Team 1 owns this
  { key: 'VerificationPending',label: 'Verify proposal',    readOnly: false },
  { key: 'TrainerMatched',     label: 'Trainer matched',    readOnly: false },
  { key: 'DemoScheduled',      label: 'Demo scheduled',     readOnly: false },
  { key: 'DemoDone',           label: 'Demo done',          readOnly: false },
  { key: 'FeedbackPending',    label: 'Feedback (Samita)',  readOnly: false },
  { key: 'Active',             label: 'Active',             readOnly: true  },
];

// Aman/Kanchan see the full pipeline but can only open cards in their own stages
const TEAM1_STAGES = [
  { key: 'Lead',               label: 'New leads',          readOnly: true  },
  { key: 'IntakeSent',         label: 'Intake sent',        readOnly: true  },
  { key: 'IntakeReceived',     label: 'Intake done',        readOnly: true  },
  { key: 'InternalSearch',     label: 'Internal search',    readOnly: true  },
  { key: 'WithRecruiters',     label: 'With recruiters',    readOnly: false }, // Team 1 owns this
  { key: 'VerificationPending',label: 'Verify proposal',    readOnly: false }, // Team 1 owns this
  { key: 'TrainerMatched',     label: 'Trainer matched',    readOnly: true  },
  { key: 'DemoScheduled',      label: 'Demo scheduled',     readOnly: true  },
  { key: 'DemoDone',           label: 'Demo done',          readOnly: true  },
  { key: 'FeedbackPending',    label: 'Feedback (Samita)',  readOnly: true  },
];

function DemoFeedbackPanel({ demos }: { demos: any[] }) {
  const [open, setOpen] = useState(false);
  if (!demos || demos.length === 0) return null;
  return (
    <div className="mt-1.5" style={{ borderTop: '1px solid var(--brand-borderSoft)' }}>
      <button
        className="flex items-center gap-1 w-full pt-1.5 text-[10px] font-semibold"
        style={{ color: 'var(--brand-textSecondary)', background: 'none', border: 'none', cursor: 'pointer', padding: '6px 0 2px' }}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((v) => !v); }}
      >
        {open ? <ChevronUp size={11}/> : <ChevronDown size={11}/>}
        {demos.length} demo{demos.length > 1 ? 's' : ''} done
      </button>
      {open && (
        <div className="space-y-1.5 mt-1">
          {demos.map((d: any) => {
            const outcomeColor = d.outcome === 'Positive'
              ? 'var(--status-green)' : d.outcome === 'Negative'
              ? 'var(--status-red)' : 'var(--status-amber)';
            return (
              <div key={d.id} className="rounded-lg p-2 text-[10px]" style={{ background: 'var(--bg-base)', border: '1px solid var(--brand-borderSoft)' }}>
                <div className="flex items-center gap-1.5 flex-wrap mb-1">
                  <CheckCircle2 size={11} style={{ color: 'var(--status-green)', flexShrink: 0 }} />
                  <span className="font-semibold" style={{ color: 'var(--brand-text)' }}>{d.trainer?.name || 'Unknown trainer'}</span>
                  {d.trainerOutcome && (() => {
                    const tc =
                      d.trainerOutcome === 'Selected'    ? 'var(--status-green)'  :
                      d.trainerOutcome === 'Shortlisted' ? 'var(--status-amber)'  :
                      d.trainerOutcome === 'Rejected'    ? 'var(--status-red)'    :
                      'var(--brand-textMuted)';
                    return (
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase" style={{ background: tc + '22', color: tc }}>
                        {d.trainerOutcome === 'PendingClientFeedback' ? 'Pending' : d.trainerOutcome}
                      </span>
                    );
                  })()}
                  {!d.trainerOutcome && d.outcome && (
                    <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase" style={{ background: outcomeColor + '22', color: outcomeColor }}>
                      {d.outcome}
                    </span>
                  )}
                  {d.actualDate && <span className="muted">{d.actualDate}</span>}
                </div>
                {d.trainer?.skills && (
                  <div className="muted truncate mb-0.5">{d.trainer.skills.split(',').slice(0, 3).join(', ')}</div>
                )}
                {d.feedback && (
                  <div className="mt-0.5" style={{ color: 'var(--brand-textSecondary)' }}>
                    <span className="font-semibold">Feedback: </span>{d.feedback}
                  </div>
                )}
                {d.nextSteps && (
                  <div className="mt-0.5 muted">
                    <span className="font-semibold">Next: </span>{d.nextSteps}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DemoIntakePage() {
  const user = useAuth((s) => s.user)!;
  const [openNew, setOpenNew] = useState(false);

  const isRecruiter = user.role === 'recruiter';
  const isDemoIntake = user.role === 'demo_intake';
  const STAGES = isRecruiter ? TEAM1_STAGES : TEAM2_STAGES;

  // Default to Mine for demo_intake (Anjali/Taran) and recruiter (Aman/Kanchan).
  const [mineOnly, setMineOnly] = useState(isDemoIntake || isRecruiter);
  const [search, setSearch] = useState('');

  // Ask the server for pipeline clients only. GET /clients returns at most 500
  // clients (newest first); unfiltered, Active / completed / dormant clients
  // filled that list and older pipeline leads silently dropped off this board.
  // The Active column comes from groups (below), not from this list.
  const pipelineStages = STAGES.map((s) => s.key).filter((k) => k !== 'Active').join(',');
  const { data, isLoading } = useQuery({
    queryKey: ['clients', 'pipeline', pipelineStages],
    queryFn: () => api.get('/clients', { params: { lifecycle: pipelineStages } }).then((r) => r.data),
  });

  // Active groups (RegularTrainings) where Anjali/Taran are the coordinator
  const allTrainings = useActiveGroups(isDemoIntake || ['founder', 'manager', 'demo_lead'].includes(user.role));
  // Mine = hosted by me; All Team 2 = all active groups
  const myGroups = allTrainings.filter((t: any) => t.hostedByDefault?.id === user.id);
  const activeGroups = mineOnly ? myGroups : allTrainings;

  const all = (data || []) as any[];
  // "Mine" for demo_intake = clients where I am the intakeOwner
  // "All Team 2" = all pipeline clients
  const PIPELINE_STAGES_TEAM2 = ['Lead','IntakeSent','IntakeReceived','InternalSearch','WithRecruiters',
    'VerificationPending','TrainerMatched','DemoScheduled','DemoDone','FeedbackPending','Active'];
  // "Mine" for demo_intake: leads I own for intake, leads I created that nobody
  // owns for intake yet, and unclaimed new leads (the shared intake inbox).
  // Matching intakeOwnerId alone showed nothing: no screen sets it, so it was
  // empty on almost every real lead.
  const isMineForIntake = (c: any) =>
    c.intakeOwnerId === user.id ||
    (!c.intakeOwnerId && (c.leadOwnerId === user.id || c.lifecycle === 'Lead'));
  const filtered = mineOnly
    ? isRecruiter
      ? all
      : all.filter((c: any) =>
          PIPELINE_STAGES_TEAM2.includes(c.lifecycle) &&
          (isDemoIntake ? isMineForIntake(c) : true)
        )
    : all.filter((c: any) => PIPELINE_STAGES_TEAM2.includes(c.lifecycle));

  const searchLower = search.trim().toLowerCase();
  const searched = searchLower
    ? filtered.filter((c: any) => c.name?.toLowerCase().includes(searchLower) || c.skills?.toLowerCase().includes(searchLower))
    : filtered;

  const grouped: Record<string, any[]> = {};
  STAGES.forEach((s) => (grouped[s.key] = searched.filter((c: any) => c.lifecycle === s.key)));

  // The Active column mirrors the Active groups panel (one card per active RegularTraining).
  // Client lifecycle alone undercounts: groups also run for LeverageGranted / SaleWon / Hold
  // clients, and one client can have several groups.
  const activeGroupsSearched = searchLower
    ? activeGroups.filter((t: any) =>
        (t.client?.name || t.name)?.toLowerCase().includes(searchLower) ||
        t.trainer?.skills?.toLowerCase().includes(searchLower))
    : activeGroups;

  const title = isRecruiter ? 'Pipeline view' : 'Demo intake';
  const subtitle = isRecruiter
    ? `${grouped['WithRecruiters'].length} with recruiters · ${grouped['VerificationPending'].length} verify proposal`
    : mineOnly
      ? `Mine · ${filtered.length} clients · ${myGroups.length} groups`
      : `All Team 2 · ${filtered.length} clients · ${allTrainings.length} groups`;

  return (
    <>
      <Topbar
        title={title}
        subtitle={subtitle}
        actions={
          <>
            <div className="relative">
              <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 muted pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name / skill…"
                className="pl-7 pr-3 py-1.5 text-xs rounded-lg"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--brand-borderSoft)', color: 'var(--brand-text)', width: 180, outline: 'none' }}
              />
            </div>
            {!isRecruiter && (
              <div className="flex gap-1.5">
                <Button size="sm" variant={mineOnly ? 'primary' : 'default'} onClick={() => setMineOnly(true)}>Mine</Button>
                <Button size="sm" variant={!mineOnly ? 'primary' : 'default'} onClick={() => setMineOnly(false)}>All Team 2</Button>
              </div>
            )}
            {!isRecruiter && <Button variant="primary" onClick={() => setOpenNew(true)}><Plus size={14}/> New lead</Button>}
          </>
        }
      />
      <Page>
        {isLoading && <div className="muted text-sm py-8 text-center">Loading clients…</div>}
        {!isRecruiter && (
          <div className="callout">
            Anyone punches in a lead. Team 2 takes it through:{' '}
            <strong>send 8-point intake → capture replies → search internal trainer pool → (if no match) push to recruiters → verify proposals → conduct demo</strong>.
            Once demo is done, lead goes to Roshni for sale closing.
          </div>
        )}
        {isRecruiter && (
          <div className="callout">
            Your active stages: <strong>With recruiters</strong> (find & propose trainer) → <strong>Verify proposal</strong> (Anjali/Taran verify after you notify). All other stages are view-only.
          </div>
        )}

        {/* ── Active Groups (RegularTrainings) ── */}
        {!isRecruiter && activeGroups.length > 0 && (
          <div className="mb-4">
            <div
              className="rounded-xl p-3"
              style={{ background: 'var(--bg-card)', border: '1px solid var(--brand-border)' }}
            >
              <div className="flex items-center gap-2 mb-3 pb-2" style={{ borderBottom: '1px solid var(--brand-borderSoft)' }}>
                <Users size={13} style={{ color: 'var(--accent-gold)' }} />
                <span className="text-[11px] font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--accent-gold)' }}>
                  Active groups
                </span>
                <span
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full"
                  style={{ background: 'rgba(229,178,76,0.15)', color: 'var(--accent-gold)' }}
                >
                  {activeGroups.length}
                </span>
                <span className="text-[10px] muted ml-1">
                  {mineOnly ? 'mine' : 'all coordinators'}
                </span>
              </div>
              <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
                {activeGroups.map((t: any) => (
                  <Link
                    key={t.id}
                    to={activeGroupHref(t, user.role)}
                    className="rounded-lg p-2.5 transition-all hover-lift block"
                    style={{ background: 'var(--bg-input)', border: '1px solid var(--brand-borderSoft)' }}
                  >
                    <div className="font-semibold text-[12px] mb-0.5" style={{ color: 'var(--brand-text)' }}>
                      {t.client?.name || t.name}
                    </div>
                    <div className="text-[10px] muted truncate mb-1">{t.trainer?.name || 'No trainer'}</div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {t.defaultTimeIst && (
                        <span className="text-[10px] mono" style={{ color: 'var(--accent-gold)' }}>{t.defaultTimeIst} IST</span>
                      )}
                      {t.hostedByDefault && !mineOnly && (
                        <span className="text-[10px]" style={{ color: 'var(--status-blue)' }}>{t.hostedByDefault.name}</span>
                      )}
                      {t.lastSessionStatus && (
                        <span
                          className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full uppercase"
                          style={{
                            background: t.lastSessionStatus === 'completed' ? 'rgba(74,222,128,0.12)' : 'rgba(148,163,184,0.1)',
                            color: t.lastSessionStatus === 'completed' ? 'var(--status-green)' : 'var(--brand-textMuted)',
                          }}
                        >
                          {t.lastSessionStatus}
                        </span>
                      )}
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          </div>
        )}

        <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
          {STAGES.map((s) => {
            const isActiveCol = s.key === 'Active';
            const items = isActiveCol ? activeGroupsSearched : grouped[s.key];
            const isEmpty = items.length === 0;
            return (
              <div
                key={s.key}
                className="rounded-xl p-3 min-h-[260px] transition-all"
                style={{
                  background: s.readOnly ? 'var(--bg-input)' : 'var(--bg-card)',
                  border: `1px solid ${s.readOnly ? 'var(--brand-borderSoft)' : 'var(--brand-border)'}`,
                  boxShadow: s.readOnly ? 'none' : 'var(--shadow-sm)',
                  opacity: s.readOnly ? 0.75 : 1,
                }}
              >
                <div className="flex justify-between items-center mb-2.5 pb-2" style={{ borderBottom: '1px solid var(--brand-borderSoft)' }}>
                  <span className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: s.readOnly ? 'var(--brand-textMuted)' : 'var(--brand-textSecondary)' }}>
                    {s.label}
                    {s.readOnly && <span className="ml-1 normal-case font-normal" style={{ color: 'var(--brand-textMuted)' }}>· {isRecruiter ? 'Team 2' : 'Team 1'}</span>}
                  </span>
                  <Pill color={stageColor(s.key) as any}>{items.length}</Pill>
                </div>
                {isEmpty && <div className="text-[10.5px] muted text-center py-4 italic">Empty</div>}
                {isActiveCol && items.map((t: any) => (
                  <Link
                    key={t.id}
                    to={activeGroupHref(t, user.role)}
                    className="block rounded-lg p-2 mb-1.5 transition-all hover-lift"
                    style={{ background: 'var(--bg-card)', border: '1px solid var(--brand-borderSoft)', opacity: 0.85 }}
                  >
                    <div className="font-semibold text-xs mb-0.5" style={{ color: 'var(--brand-text)' }}>{t.client?.name || t.name}</div>
                    <div className="text-[10px] muted mono truncate" title={t.trainer?.skills}>{t.trainer?.name || 'No trainer'}</div>
                    {t.hostedByDefault && (
                      <div className="text-[10px] mt-1 font-medium" style={{ color: 'var(--brand-textMuted)' }}>{t.hostedByDefault.name}</div>
                    )}
                  </Link>
                ))}
                {!isActiveCol && items.map((c: any) => {
                  const skill = (c.intakeData as any)?.detailed_skill_set || c.intakeSkillHint || c.engagementType;
                  // For WithRecruiters, show the assigned recruiter (Aman/Kanchan) not the intake owner
                  const assignedRecruiter = c.sourcingRequests?.[0]?.sentTo?.name;
                  const ownerName = s.key === 'WithRecruiters'
                    ? (assignedRecruiter || 'Unassigned')
                    : c.intakeOwner?.name;
                  const ownerColor = s.key === 'WithRecruiters'
                    ? (assignedRecruiter ? 'var(--status-green)' : 'var(--status-amber)')
                    : s.readOnly ? 'var(--brand-textMuted)' : 'var(--status-blue)';

                  const cardContent = (
                    <>
                      <div className="font-semibold text-xs mb-0.5" style={{ color: 'var(--brand-text)' }}>{c.name}</div>
                      <div className="text-[10px] muted mono truncate" title={skill}>{skill}</div>
                      {ownerName && (
                        <div className="text-[10px] mt-1 font-medium" style={{ color: ownerColor }}>{ownerName}</div>
                      )}
                      {isRecruiter && c.demos?.length > 0 && (
                        <DemoFeedbackPanel demos={c.demos} />
                      )}
                    </>
                  );

                  // readOnly = can't move the card, but can always navigate to the client page
                  return (
                    <Link
                      key={c.id}
                      to={`/clients/${c.id}`}
                      className="block rounded-lg p-2 mb-1.5 transition-all hover-lift"
                      style={{
                        background: s.readOnly ? 'var(--bg-card)' : 'var(--bg-input)',
                        border: '1px solid var(--brand-borderSoft)',
                        opacity: s.readOnly ? 0.85 : 1,
                      }}
                    >
                      {cardContent}
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </div>

        {openNew && <NewLeadModal onClose={() => setOpenNew(false)} />}
      </Page>
    </>
  );
}

function NewLeadModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useUI((s) => s.showToast);
  const { data: sources } = useQuery({ queryKey: ['sources'], queryFn: () => api.get('/sources').then((r) => r.data) });
  const [f, setF] = useState({
    name: '',
    whatsappGroupName: '',
    whatsappGroupLink: '',
    phoneCode: '+1',
    phoneDigits: '',
    engagementType: 'Support',
    source: '',
    referredBy: '',
    funderType: 'Self',
    intakeSkillHint: '',
    notes: '',
  });

  const [dupWarning, setDupWarning] = useState<{ message: string; existingId?: string } | null>(null);

  const create = useMutation({
    mutationFn: (force: boolean) => api.post('/clients', {
      ...f,
      lifecycle: 'Lead',
      currency: 'USD',
      ...(force ? { _forceDuplicate: true } : {}),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['clients'] });
      qc.invalidateQueries({ queryKey: ['nav-badges'] });
      showToast('Lead saved');
      onClose();
    },
    onError: (e: any) => {
      const data = e.response?.data;
      if (data?.code === 'CLIENT_DUPLICATE') {
        setDupWarning({ message: data.error, existingId: data.existingId });
      } else {
        showToast(data?.error || e.message || 'Failed to save lead', 'error');
      }
    },
  });

  const ok = f.name.trim() && (f.whatsappGroupName.trim() || f.phoneDigits.trim()) && f.referredBy;

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent title="New lead" description="Captures a new prospect. Team 2 (Anjali/Taran) will pick it up for intake.">
        {dupWarning && (
          <div
            className="rounded-xl p-3 mb-3 flex flex-col gap-2"
            style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.35)' }}
          >
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} style={{ color: 'var(--status-amber)', flexShrink: 0, marginTop: 1 }} />
              <div>
                <div className="text-[12px] font-semibold" style={{ color: 'var(--status-amber)' }}>Possible duplicate</div>
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--brand-textSecondary)' }}>{dupWarning.message}</div>
              </div>
            </div>
            <div className="flex gap-2 flex-wrap">
              {dupWarning.existingId && (
                <Link
                  to={`/clients/${dupWarning.existingId}`}
                  onClick={onClose}
                  className="btn btn-sm"
                  style={{ fontSize: 11 }}
                >
                  View existing client →
                </Link>
              )}
              <button
                className="btn btn-sm btn-amber"
                style={{ fontSize: 11 }}
                onClick={() => { setDupWarning(null); create.mutate(true); }}
              >
                Save anyway (different person)
              </button>
              <button className="btn btn-sm" style={{ fontSize: 11 }} onClick={() => setDupWarning(null)}>
                Edit details
              </button>
            </div>
          </div>
        )}
        <div className="form-row">
          <Label>Name</Label>
          <Input value={f.name} onChange={(e) => { setF({ ...f, name: e.target.value }); setDupWarning(null); }} autoFocus />
        </div>
        <div className="form-row">
          <Label>WhatsApp group name <span className="text-brand-textMuted normal-case ml-1">(group OR phone required)</span></Label>
          <Input value={f.whatsappGroupName} onChange={(e) => setF({ ...f, whatsappGroupName: e.target.value })} placeholder="e.g. Acme - Salesforce - MITS" />
        </div>
        <div className="form-row">
          <Label>WhatsApp group invite link <span className="text-brand-textMuted normal-case ml-1">(optional)</span></Label>
          <Input value={f.whatsappGroupLink} onChange={(e) => setF({ ...f, whatsappGroupLink: e.target.value })} placeholder="https://chat.whatsapp.com/..." />
        </div>
        <div className="form-row">
          <Label>Direct phone <span className="text-brand-textMuted normal-case ml-1">(backup)</span></Label>
          <div className="grid grid-cols-[120px_1fr] gap-2">
            <Select value={f.phoneCode} onChange={(e) => setF({ ...f, phoneCode: e.target.value })}>
              <option>+1</option><option>+91</option><option>+44</option><option>+61</option><option>+64</option><option>+971</option><option>+65</option><option>+60</option><option>+63</option><option>+92</option><option>+880</option><option>+94</option><option>+977</option><option>+49</option><option>+33</option><option>+39</option><option>+34</option><option>+31</option><option>+48</option><option>+46</option><option>+47</option><option>+45</option><option>+358</option><option>+41</option><option>+43</option><option>+32</option><option>+353</option><option>+351</option><option>+30</option><option>+90</option><option>+7</option><option>+966</option><option>+974</option><option>+973</option><option>+968</option><option>+962</option><option>+20</option><option>+27</option><option>+234</option><option>+254</option><option>+1-242</option><option>+1-246</option><option>+1-268</option><option>+1-345</option><option>+82</option><option>+81</option><option>+86</option><option>+852</option><option>+886</option><option>+66</option><option>+62</option><option>+84</option><option>+55</option><option>+52</option><option>+54</option><option>+56</option><option>+57</option><option>+51</option><option>+58</option>
            </Select>
            <Input value={f.phoneDigits} onChange={(e) => { setF({ ...f, phoneDigits: e.target.value.replace(/\D/g, '') }); setDupWarning(null); }} placeholder="10 digits" />
          </div>
        </div>
        <div className="grid md:grid-cols-2 gap-2.5">
          <div className="form-row"><Label>Engagement</Label>
            <Select value={f.engagementType} onChange={(e) => setF({ ...f, engagementType: e.target.value })}>
              <option>Support</option><option>Training</option><option>TaskBased</option>
            </Select>
          </div>
          <div className="form-row"><Label>Source</Label>
            <Select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}>
              <option value="">— select —</option>
              {(sources || []).map((s: any) => <option key={s.id} value={s.name}>{s.name}</option>)}
            </Select>
          </div>
          <div className="form-row">
            <Label>Demo reference <span className="text-brand-textMuted normal-case ml-1">(who referred?)</span></Label>
            <Select value={f.referredBy} onChange={(e) => setF({ ...f, referredBy: e.target.value })}
              style={{ borderColor: !f.referredBy ? 'var(--status-amber)' : undefined }}>
              <option value="">— required —</option>
              <option value="Vaibhav">Vaibhav</option>
              <option value="Samita">Samita</option>
              <option value="Mitali">Mitali</option>
              <option value="Saikiran">Saikiran</option>
              <option value="Roshni">Roshni</option>
              <option value="Website">Website</option>
              <option value="Direct">Direct start</option>
              <option value="Others">Others</option>
            </Select>
          </div>
          <div className="form-row"><Label>Funder</Label>
            <Select value={f.funderType} onChange={(e) => setF({ ...f, funderType: e.target.value })}>
              <option value="Self">Self</option>
              <option value="Partner">Partner (B2B)</option>
            </Select>
          </div>
          <div className="form-row"><Label>Initial skill hint</Label>
            <Input value={f.intakeSkillHint} onChange={(e) => setF({ ...f, intakeSkillHint: e.target.value })} placeholder="Skills the lead mentioned" />
          </div>
        </div>
        <div className="form-row">
          <Label>Notes for intake team</Label>
          <Textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!ok || create.isPending}
            onClick={() => { setDupWarning(null); create.mutate(false); }}
          >
            {create.isPending ? <><Loader2 size={12} className="animate-spin" /> Saving…</> : 'Save lead'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
