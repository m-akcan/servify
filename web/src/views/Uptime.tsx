import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import { navigate, projectPath } from '../lib/router.ts';
import { timeAgo } from '../lib/format.ts';
import { Button, Badge, Modal, Segmented, Switch, Field, Empty, Tooltip, CopyButton, confirmDialog, toast, toastError } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';
import { Chart } from '../components/Chart.tsx';
import { STATUS_LABEL, STATUS_TONE, fmtPct, fmtMs, fmtDuration, everyLabel, type Monitor, type MonitorWithSummary, type MonitorDetail, type DayBar, type StatusPage, type Incident } from '../lib/uptime.ts';

// ───────────────────────────── small pieces ─────────────────────────────

function usePoll<T>(path: string | null, everyMs: number): [T | null, () => void] {
  const [v, setV] = useState<T | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    const load = () =>
      api
        .get<T>(path)
        .then((r) => alive && setV(r))
        .catch(() => {});
    void load();
    const t = setInterval(load, everyMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [path, everyMs, n]);
  return [v, () => setN((x) => x + 1)];
}

const dayTitle = (b: DayBar) => `${new Date(`${b.day}T00:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric' })}: ${b.pct == null ? (b.state === 'maintenance' ? 'maintenance only' : 'no checks') : `${fmtPct(b.pct)} up${b.down ? ` · ${b.down} failed check${b.down === 1 ? '' : 's'}` : ''}`}`;

/** One bar per day: green all up, amber some failures, red mostly down, blue maintenance only, grey no data. */
export function DayStrip({ days, compact }: { days: DayBar[]; compact?: boolean }) {
  return (
    <div className={`uptime-strip ${compact ? 'compact' : ''}`} role="img" aria-label="Daily uptime">
      {days.map((b) => (
        <i key={b.day} className={`uptime-bar ${b.state}`} title={dayTitle(b)} />
      ))}
    </div>
  );
}

function Spark({ data, tone }: { data: (number | null)[]; tone: string }) {
  const vals = data.map((v) => v ?? 0);
  const max = Math.max(1, ...vals);
  const w = 84;
  const h = 22;
  if (!data.some((v) => v != null)) return <span className="uptime-spark-empty faint">—</span>;
  const pts = vals.map((v, i) => `${((i / Math.max(1, vals.length - 1)) * w).toFixed(1)},${(h - 1 - (v / max) * (h - 3)).toFixed(1)}`).join(' ');
  return (
    <svg className={`traffic-spark ${tone}`} width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      <polyline points={pts} fill="none" />
    </svg>
  );
}

function StateDot({ status }: { status: Monitor['state']['status'] }) {
  return <span className={`uptime-dot ${status}`} aria-label={STATUS_LABEL[status]} />;
}

function CertBadge({ cert }: { cert: MonitorWithSummary['summary']['cert'] }) {
  if (!cert) return null;
  return (
    <Tooltip label={`HTTPS certificate expires ${new Date(cert.expiresAt).toLocaleDateString()}`}>
      <span className={`uptime-cert ${cert.daysLeft < 0 ? 'err' : cert.warn ? 'warn' : ''}`}>
        <Icon name="certificate" size={12} />
        {cert.daysLeft < 0 ? 'expired' : `${cert.daysLeft} d`}
      </span>
    </Tooltip>
  );
}

const target = (m: Monitor) => (m.kind === 'tcp' ? `${m.host}:${m.port}` : m.url ?? '');

function stateLine(m: Monitor): string {
  const s = m.state;
  if (s.status === 'off') return 'Turned off';
  if (s.status === 'paused') return s.pausedReason ? `Paused: ${s.pausedReason}` : 'Paused';
  if (s.status === 'down') return `Down for ${fmtDuration(Date.now() - s.since)}${s.lastError ? ` · ${s.lastError}` : ''}`;
  if (s.status === 'maintenance') return 'A deploy is running: failed checks count as maintenance';
  if (s.status === 'pending') return s.failures ? `${s.failures} failed check${s.failures === 1 ? '' : 's'}: ${s.lastError ?? ''}` : 'Waiting for the first check';
  return `Up for ${fmtDuration(Date.now() - s.since)}${s.failures ? ` · last check failed: ${s.lastError}` : ''}`;
}

// ───────────────────────────── the page ─────────────────────────────

export function UptimeView({ monitorId }: { monitorId?: string }) {
  const [list, reload] = usePoll<MonitorWithSummary[]>('/uptime/monitors', 15_000);
  const [editing, setEditing] = useState<Monitor | 'new' | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const system = useStore((s) => s.system);
  const canWrite = system?.actor.type === 'user' || system?.scope === 'write';

  if (monitorId) {
    return (
      <>
        <MonitorPage id={monitorId} onEdit={(m) => setEditing(m)} canWrite={canWrite} key={monitorId} />
        <MonitorEditor open={!!editing} monitor={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => reload()} />
      </>
    );
  }

  const monitors = list ?? [];
  const count = (s: string) => monitors.filter((m) => m.state.status === s).length;
  const down = count('down');
  const tracked = monitors.filter((m) => m.summary.uptime['30d'] != null);
  const avg30 = tracked.length ? tracked.reduce((a, m) => a + m.summary.uptime['30d']!, 0) / tracked.length : null;
  const auto = monitors.filter((m) => m.auto);
  const custom = monitors.filter((m) => !m.auto);

  return (
    <div className="page" data-scroll-root>
      <div className="page-inner uptime-inner">
        <div className="rise-in row uptime-head" style={{ alignItems: 'flex-end', gap: 12 }}>
          <div className="grow">
            <div className="label">Monitoring</div>
            <h1 className="h1" style={{ marginTop: 6 }}>
              Uptime
            </h1>
            <p className="muted" style={{ maxWidth: 680, marginTop: 8 }}>
              Servify opens every public domain of your services, and any address you add, every minute — through the real internet address, so DNS, your router and certificates are part of the check. Two failures in a row count as down, and you get one notification when it goes down and one when it’s back.
            </p>
          </div>
          {canWrite && (
            <Button icon="globe" onClick={() => setStatusOpen(true)}>
              Status pages
            </Button>
          )}
          {canWrite && (
            <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
              Add check
            </Button>
          )}
        </div>

        <div className="traffic-stats uptime-stats rise-in" style={{ animationDelay: '40ms' }}>
          <Stat label="Checks" value={String(monitors.length)} />
          <Stat label="Up" value={String(count('up'))} tone={count('up') ? 'ok' : undefined} />
          <Stat label="Down" value={String(down)} tone={down ? 'err' : undefined} />
          <Stat label="Paused or off" value={String(count('paused') + count('off'))} />
          <Stat label="Uptime · 30 days" value={fmtPct(avg30)} hint="The average of every check's uptime over the last 30 days. Maintenance (deploys) and paused time don't count." />
        </div>

        {list === null ? (
          <div className="faint" style={{ padding: 24 }}>
            Loading…
          </div>
        ) : monitors.length === 0 ? (
          <Empty icon="wave" title="Nothing to check yet" body="Give a service a domain and Servify starts checking it here. You can also add any URL or TCP port.">
            {canWrite && (
              <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
                Add check
              </Button>
            )}
          </Empty>
        ) : (
          <>
            {auto.length > 0 && <MonitorList title="Service domains" hint="One check per public domain, made automatically. Turn one off in its settings." monitors={auto} />}
            {custom.length > 0 && <MonitorList title="Your checks" hint="Any URL or TCP port you added — also sites that Servify doesn't host." monitors={custom} />}
          </>
        )}
        <p className="faint uptime-foot">Every check is kept for 7 days and hourly summaries for 90 days. Checks are paused while a service is stopped or asleep, and failures during its deploys count as maintenance, not downtime.</p>
      </div>
      <MonitorEditor open={!!editing} monitor={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => reload()} />
      <StatusPages open={statusOpen} onClose={() => setStatusOpen(false)} monitors={monitors} />
    </div>
  );
}

function Stat({ label, value, tone, hint }: { label: string; value: string; tone?: 'ok' | 'err'; hint?: string }) {
  const body = (
    <div className={`traffic-stat uptime-stat ${tone ?? ''}`}>
      <div className="label">{label}</div>
      <div className="traffic-stat-value">{value}</div>
    </div>
  );
  return hint ? <Tooltip label={hint}>{body}</Tooltip> : body;
}

function MonitorList({ title, hint, monitors }: { title: string; hint: string; monitors: MonitorWithSummary[] }) {
  return (
    <section className="uptime-section rise-in" style={{ animationDelay: '80ms' }}>
      <div className="row" style={{ gap: 8, marginBottom: 8 }}>
        <div className="h3">{title}</div>
        <span className="faint" style={{ fontSize: 12 }}>
          {hint}
        </span>
      </div>
      <div className="uptime-list">
        {monitors.map((m) => (
          <MonitorRow key={m.id} m={m} />
        ))}
      </div>
    </section>
  );
}

function MonitorRow({ m }: { m: MonitorWithSummary }) {
  const s = m.state.status;
  return (
    <button className={`card uptime-row ${s}`} onClick={() => navigate(`/uptime/${encodeURIComponent(m.id)}`)}>
      <StateDot status={s} />
      <div className="uptime-row-main">
        <div className="row" style={{ gap: 8, minWidth: 0 }}>
          <span className="uptime-row-name truncate">{m.name}</span>
          {m.serviceName && <span className="traffic-chip truncate">{m.serviceName}</span>}
          {m.kind === 'tcp' && <span className="traffic-chip tcp">TCP</span>}
        </div>
        <div className="uptime-row-sub faint truncate">{stateLine(m)}</div>
      </div>
      <div className="uptime-row-strip">
        <DayStrip days={m.summary.days} compact />
      </div>
      <Spark data={m.summary.spark} tone={s === 'down' ? 'err' : s === 'up' ? 'live' : 'idle'} />
      <div className="uptime-row-nums">
        <div className={`uptime-row-pct ${s}`}>{fmtPct(m.summary.uptime['30d'])}</div>
        <div className="faint uptime-row-meta">
          {fmtPct(m.summary.uptime['24h'])} today · {fmtMs(m.summary.avgMs)}
        </div>
      </div>
      <div className="uptime-row-cert">
        <CertBadge cert={m.summary.cert} />
      </div>
    </button>
  );
}

// ───────────────────────────── one monitor ─────────────────────────────

function MonitorPage({ id, onEdit, canWrite }: { id: string; onEdit: (m: Monitor) => void; canWrite: boolean }) {
  const [range, setRange] = useState<'24h' | '7d' | '30d' | '90d'>('24h');
  const [d, reload] = usePoll<MonitorDetail>(`/uptime/monitor?id=${encodeURIComponent(id)}&range=${range}`, 15_000);
  const [checking, setChecking] = useState(false);
  const projects = useStore((s) => s.projects);
  if (!d) {
    return (
      <div className="page">
        <div className="page-inner faint">Loading…</div>
      </div>
    );
  }
  const m = d.monitor;
  const s = d.summary;
  const project = m.projectId ? projects.find((p) => p.id === m.projectId) : null;

  // Response time per bucket; buckets without a successful check carry the previous value (shown as gaps below).
  let last = 0;
  const msVals = d.series.avgMs.map((v) => (v == null ? last : (last = v)));

  const checkNow = async () => {
    setChecking(true);
    try {
      const r = await api.post<Monitor>(`/uptime/monitors/${m.id}/check`);
      toast({ title: r.state.status === 'up' ? `${m.name} answered` : `${m.name}: ${r.state.lastError ?? STATUS_LABEL[r.state.status]}`, tone: r.state.status === 'up' ? 'ok' : 'err' });
      reload();
    } catch (e) {
      toastError(e);
    } finally {
      setChecking(false);
    }
  };
  const toggle = async () => {
    try {
      await api.patch(`/uptime/monitors/${m.id}`, { enabled: !m.enabled });
      reload();
    } catch (e) {
      toastError(e);
    }
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: `Delete the check for ${m.name}?`, body: 'Its history and incidents are deleted too, and it leaves the status page.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.del(`/uptime/monitors/${m.id}`);
      navigate('/uptime');
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <div className="page" data-scroll-root>
      <div className="page-inner uptime-inner">
        <button className="btn btn-ghost btn-sm rise-in" onClick={() => navigate('/uptime')} style={{ marginBottom: 12 }}>
          <Icon name="chevronLeft" size={14} /> All checks
        </button>
        <div className="rise-in row uptime-head" style={{ alignItems: 'flex-start', gap: 12 }}>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 10 }}>
              <StateDot status={m.state.status} />
              <h1 className="h1 truncate">{m.name}</h1>
              <Badge tone={STATUS_TONE[m.state.status]} live={m.state.status === 'pending'}>
                {STATUS_LABEL[m.state.status]}
              </Badge>
            </div>
            <div className="faint mono uptime-target truncate">
              {m.kind === 'tcp' ? 'TCP ' : ''}
              {target(m)} · {everyLabel(m.intervalSec)} · down after {m.failuresBeforeDown} failure{m.failuresBeforeDown === 1 ? '' : 's'} in a row
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              {stateLine(m)}
              {m.state.lastCheckAt ? ` · last checked ${timeAgo(m.state.lastCheckAt)}` : ''}
            </div>
            {m.serviceId && project && (
              <button className="btn btn-ghost btn-sm" style={{ marginTop: 6, paddingLeft: 0 }} onClick={() => navigate(projectPath(project.slug, m.serviceId!))}>
                <Icon name="box" size={13} /> {m.serviceName ?? 'Service'} in {project.name}
              </button>
            )}
          </div>
          {canWrite && (
            <div className="row uptime-actions" style={{ gap: 6 }}>
              <Button size="sm" icon="refresh" loading={checking} disabled={!m.enabled} onClick={() => void checkNow()}>
                Check now
              </Button>
              <Button size="sm" icon="edit" onClick={() => onEdit(m)}>
                Settings
              </Button>
              <Button size="sm" variant="ghost" icon={m.enabled ? 'pause' : 'play'} onClick={() => void toggle()}>
                {m.enabled ? 'Turn off' : 'Turn on'}
              </Button>
              {!m.auto && <Button size="sm" variant="ghost" icon="trash" aria-label="Delete check" iconOnly onClick={() => void remove()} />}
            </div>
          )}
        </div>

        <div className="traffic-stats uptime-stats rise-in" style={{ animationDelay: '40ms' }}>
          <Stat label="24 hours" value={fmtPct(s.uptime['24h'])} />
          <Stat label="7 days" value={fmtPct(s.uptime['7d'])} />
          <Stat label="30 days" value={fmtPct(s.uptime['30d'])} />
          <Stat label="90 days" value={fmtPct(s.uptime['90d'])} />
          <Stat label="Response · 24 h" value={`${fmtMs(s.avgMs)}`} hint={`Average of successful checks; p95 ${fmtMs(s.p95Ms)}. Measured to the first byte of the answer, from this machine.`} />
        </div>

        <section className="card uptime-card rise-in" style={{ animationDelay: '60ms' }}>
          <div className="row" style={{ marginBottom: 10, gap: 10 }}>
            <div className="h3 grow">Response time</div>
            {s.cert && <CertBadge cert={s.cert} />}
            <Segmented
              size="sm"
              value={range}
              onChange={setRange}
              options={[
                { value: '24h', label: '24 h' },
                { value: '7d', label: '7 d' },
                { value: '30d', label: '30 d' },
                { value: '90d', label: '90 d' },
              ]}
            />
          </div>
          {d.series.avgMs.some((v) => v != null) ? (
            <Chart times={d.series.times} series={[{ key: 'ms', label: 'Response', color: 'var(--signal)', values: msVals }]} height={170} unit=" ms" format={(v) => (v < 10 ? v.toFixed(1) : v.toFixed(0))} />
          ) : (
            <div className="faint" style={{ padding: '30px 0', textAlign: 'center' }}>
              No successful checks in this range yet.
            </div>
          )}
          <div className="uptime-buckets" aria-label="Failed checks">
            {d.series.times.map((t, i) => (
              <i key={t} className={d.series.down[i] ? 'down' : d.series.maint[i] ? 'maintenance' : d.series.avgMs[i] != null ? 'up' : ''} title={`${new Date(t).toLocaleString()}${d.series.down[i] ? ` · ${d.series.down[i]} failed` : ''}${d.series.maint[i] ? ' · maintenance' : ''}`} />
            ))}
          </div>
        </section>

        <section className="card uptime-card rise-in" style={{ animationDelay: '80ms' }}>
          <div className="h3" style={{ marginBottom: 10 }}>
            Last 90 days
          </div>
          <DayStrip days={s.days} />
          <div className="uptime-strip-legend faint">
            <span>90 days ago</span>
            <span>
              <i className="uptime-bar up" /> up <i className="uptime-bar partial" /> some failures <i className="uptime-bar down" /> mostly down <i className="uptime-bar maintenance" /> maintenance
            </span>
            <span>today</span>
          </div>
        </section>

        <div className="uptime-two rise-in" style={{ animationDelay: '100ms' }}>
          <section className="card uptime-card">
            <div className="h3" style={{ marginBottom: 10 }}>
              Incidents
            </div>
            <IncidentList incidents={d.incidents} />
          </section>
          <section className="card uptime-card">
            <div className="h3" style={{ marginBottom: 10 }}>
              Latest checks
            </div>
            <div className="uptime-checks">
              {d.recent.length === 0 && <div className="faint">No checks yet.</div>}
              {d.recent.map((c) => (
                <div key={c.ts} className="uptime-check">
                  <span className={`uptime-dot ${c.status}`} />
                  <span className="mono faint">{new Date(c.ts).toLocaleTimeString()}</span>
                  <span className="mono">{c.code ?? (c.status === 'up' ? 'open' : '')}</span>
                  <span className="mono faint">{c.ms != null ? fmtMs(c.ms) : ''}</span>
                  <span className="truncate faint grow" title={c.error ?? ''}>
                    {c.error ?? ''}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

export function IncidentList({ incidents }: { incidents: Incident[] }) {
  if (!incidents.length) return <div className="faint">No incidents. Nice.</div>;
  return (
    <div className="uptime-incidents">
      {incidents.map((i) => (
        <div key={i.id} className={`uptime-incident ${i.endedAt ? '' : 'open'}`}>
          <div className="row" style={{ gap: 8 }}>
            <Badge tone={i.endedAt ? 'idle' : 'err'} live={!i.endedAt}>
              {i.endedAt ? fmtDuration(i.durationMs) : `down ${fmtDuration(i.durationMs)}`}
            </Badge>
            <span className="faint" style={{ fontSize: 12 }}>
              {new Date(i.startedAt).toLocaleString()}
              {i.endedAt ? ` – ${new Date(i.endedAt).toLocaleTimeString()}` : ' – now'}
            </span>
          </div>
          {i.error && <div className="uptime-incident-error mono">{i.error}</div>}
        </div>
      ))}
    </div>
  );
}

// ───────────────────────────── add / edit ─────────────────────────────

const INTERVALS = [30, 60, 120, 300, 600];

function MonitorEditor({ open, monitor, onClose, onSaved }: { open: boolean; monitor: Monitor | null; onClose: () => void; onSaved: () => void }) {
  const projects = useStore((s) => s.projects);
  const blank = { kind: 'http' as 'http' | 'tcp', name: '', url: 'https://', host: '', port: '', expectedStatus: '200-399', keyword: '', intervalSec: 60, timeoutSec: 10, failuresBeforeDown: 2, followRedirects: true, serviceId: '' };
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setF(
      monitor
        ? { kind: monitor.kind, name: monitor.name, url: monitor.url ?? '', host: monitor.host ?? '', port: monitor.port ? String(monitor.port) : '', expectedStatus: monitor.expectedStatus, keyword: monitor.keyword ?? '', intervalSec: monitor.intervalSec, timeoutSec: monitor.timeoutSec, failuresBeforeDown: monitor.failuresBeforeDown, followRedirects: monitor.followRedirects, serviceId: monitor.serviceId ?? '' }
        : blank,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, monitor]);
  const services = useMemo(() => projects.flatMap((p) => p.services.map((s) => ({ id: s.id, label: `${p.name} / ${s.name}` }))), [projects]);
  const auto = !!monitor?.auto;
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const body: Record<string, unknown> = {
      name: f.name.trim() || undefined,
      expectedStatus: f.expectedStatus.trim(),
      keyword: f.kind === 'http' && f.keyword.trim() ? f.keyword : null,
      intervalSec: f.intervalSec,
      timeoutSec: f.timeoutSec,
      failuresBeforeDown: f.failuresBeforeDown,
      followRedirects: f.followRedirects,
    };
    if (!auto) {
      if (f.kind === 'http') body.url = f.url.trim();
      else Object.assign(body, { host: f.host.trim(), port: Number(f.port) });
      body.serviceId = f.serviceId || null;
    }
    try {
      if (monitor) await api.patch(`/uptime/monitors/${monitor.id}`, body);
      else {
        const m = await api.post<Monitor>('/uptime/monitors', { ...body, kind: f.kind });
        navigate(`/uptime/${encodeURIComponent(m.id)}`);
      }
      onSaved();
      onClose();
    } catch (err) {
      toastError(err, 'Could not save the check');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} width={560}>
      <form onSubmit={save} className="uptime-form">
        <h2 className="h2">{monitor ? `Settings · ${monitor.name}` : 'Add a check'}</h2>
        {!monitor && (
          <Segmented
            value={f.kind}
            onChange={(v) => set('kind', v)}
            options={[
              { value: 'http', label: 'Website or API (HTTP)' },
              { value: 'tcp', label: 'TCP port' },
            ]}
          />
        )}
        {auto ? (
          <div className="faint" style={{ fontSize: 12 }}>
            Made for the domain <span className="mono">{monitor?.domain}</span> of {monitor?.serviceName}. It goes when the domain is removed; turn it off to stop checking.
          </div>
        ) : f.kind === 'http' ? (
          <Field label="URL" hint="The public address, as visitors use it. Servify requests it from this machine.">
            <input className="input" value={f.url} onChange={(e) => set('url', e.target.value)} placeholder="https://example.com/health" required />
          </Field>
        ) : (
          <div className="uptime-form-row">
            <Field label="Host">
              <input className="input" value={f.host} onChange={(e) => set('host', e.target.value)} placeholder="example.com" required />
            </Field>
            <Field label="Port">
              <input className="input" inputMode="numeric" value={f.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))} placeholder="5432" required style={{ width: 110 }} />
            </Field>
          </div>
        )}
        <Field label="Name" hint="Shown in the list and in notifications.">
          <input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder={f.kind === 'http' ? 'From the URL' : 'host:port'} maxLength={80} />
        </Field>
        {f.kind === 'http' && (
          <div className="uptime-form-row">
            <Field label="Expected status" hint="Codes or ranges, like 200-399 or 200,204.">
              <input className="input mono" value={f.expectedStatus} onChange={(e) => set('expectedStatus', e.target.value)} />
            </Field>
            <Field label="Page contains" hint="Optional: down when this text is missing.">
              <input className="input" value={f.keyword} onChange={(e) => set('keyword', e.target.value)} placeholder="e.g. Welcome" maxLength={200} />
            </Field>
          </div>
        )}
        <div className="uptime-form-row">
          <Field label="Check">
            <select className="select" value={f.intervalSec} onChange={(e) => set('intervalSec', Number(e.target.value))}>
              {(INTERVALS.includes(f.intervalSec) ? INTERVALS : [f.intervalSec, ...INTERVALS]).map((v) => (
                <option key={v} value={v}>
                  {everyLabel(v)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Timeout">
            <select className="select" value={f.timeoutSec} onChange={(e) => set('timeoutSec', Number(e.target.value))}>
              {[5, 10, 20, 30, 60].concat([5, 10, 20, 30, 60].includes(f.timeoutSec) ? [] : [f.timeoutSec]).map((v) => (
                <option key={v} value={v}>
                  {v} s
                </option>
              ))}
            </select>
          </Field>
          <Field label="Down after">
            <select className="select" value={f.failuresBeforeDown} onChange={(e) => set('failuresBeforeDown', Number(e.target.value))}>
              {[1, 2, 3, 5, 10].map((v) => (
                <option key={v} value={v}>
                  {v} failure{v === 1 ? '' : 's'}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {f.kind === 'http' && (
          <div className="row" style={{ gap: 10 }}>
            <Switch checked={f.followRedirects} onChange={(v) => set('followRedirects', v)} label="Follow redirects" />
            <span>Follow redirects</span>
            <span className="faint" style={{ fontSize: 12 }}>
              Off: a redirect is the answer (and must match the expected status).
            </span>
          </div>
        )}
        {!auto && (
          <Field label="Belongs to a service" hint="Optional. Paused while that service is stopped or asleep; its deploys count as maintenance.">
            <select className="select" value={f.serviceId} onChange={(e) => set('serviceId', e.target.value)}>
              <option value="">None</option>
              {services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
        )}
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            {monitor ? 'Save' : 'Add check'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ───────────────────────────── status pages ─────────────────────────────

const pageUrls = (sp: StatusPage, httpsPort?: number) => [sp.domain ? `https://${sp.domain}${httpsPort && httpsPort !== 443 ? `:${httpsPort}` : ''}/` : null, sp.path ? `${location.origin}${sp.path}` : null].filter(Boolean) as string[];

/** Every status page (e.g. one per product), each with its own domain and/or path and its own checks. */
function StatusPages({ open, onClose, monitors }: { open: boolean; onClose: () => void; monitors: MonitorWithSummary[] }) {
  const [pages, setPages] = useState<StatusPage[] | null>(null);
  const [editing, setEditing] = useState<StatusPage | 'new' | null>(null);
  const system = useStore((s) => s.system);
  const load = () =>
    api
      .get<StatusPage[]>('/uptime/status-pages')
      .then(setPages)
      .catch((e) => toastError(e));
  useEffect(() => {
    if (open) void load();
  }, [open]);
  const remove = async (sp: StatusPage) => {
    if (!(await confirmDialog({ title: `Delete the status page “${sp.title}”?`, body: 'Its address stops answering. The checks themselves stay.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.del(`/uptime/status-pages/${encodeURIComponent(sp.id)}`);
      toast({ title: 'Status page deleted', tone: 'ok' });
      void load();
    } catch (e) {
      toastError(e, 'Could not delete the status page');
    }
  };
  if (editing) return <StatusPageEditor open={open} page={editing === 'new' ? null : editing} monitors={monitors} onBack={() => (setEditing(null), void load())} onClose={onClose} />;
  return (
    <Modal open={open} onClose={onClose} width={640}>
      <div className="uptime-form">
        <div className="row" style={{ gap: 12 }}>
          <div className="grow">
            <h2 className="h2">Public status pages</h2>
            <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
              Pages anyone can open without signing in — for example one per product, each on its own domain or path, with the checks you choose under public names.
            </div>
          </div>
          <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
            New page
          </Button>
        </div>
        {pages === null ? (
          <div className="faint">Loading…</div>
        ) : pages.length === 0 ? (
          <div className="sp-empty faint">No status pages yet. Make one from any of your checks — including addresses Servify doesn't host.</div>
        ) : (
          <div className="sp-list">
            {pages.map((sp) => {
              const urls = pageUrls(sp, system?.proxy.httpsPort);
              return (
                <div key={sp.id} className="sp-row">
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <b className="truncate">{sp.title}</b>
                      <Badge tone={sp.enabled ? 'ok' : 'idle'}>{sp.enabled ? 'published' : 'off'}</Badge>
                    </div>
                    <div className="faint truncate" style={{ fontSize: 12 }}>
                      {sp.monitors.length} check{sp.monitors.length === 1 ? '' : 's'}
                      {urls.length ? ' · ' : ''}
                      {urls.map((u, i) => (
                        <span key={u}>
                          {i > 0 && ' · '}
                          {sp.enabled ? (
                            <a className="mono" href={u} target="_blank" rel="noreferrer">
                              {u.replace(/^https?:\/\//, '')}
                            </a>
                          ) : (
                            <span className="mono">{u.replace(/^https?:\/\//, '')}</span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                  <Button size="sm" onClick={() => setEditing(sp)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" icon="trash" aria-label={`Delete ${sp.title}`} onClick={() => void remove(sp)} />
                </div>
              );
            })}
          </div>
        )}
        <div className="faint" style={{ fontSize: 12 }}>
          Agents with a write token can set these up too (MCP tools <span className="mono">create_status_page</span>, <span className="mono">add_uptime_check</span>…).
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function StatusPageEditor({ open, page, onBack, onClose, monitors }: { open: boolean; page: StatusPage | null; onBack: () => void; onClose: () => void; monitors: MonitorWithSummary[] }) {
  const [sp, setSp] = useState<StatusPage>(page ?? { id: '', enabled: false, title: 'Status', domain: null, path: null, showErrors: false, monitors: [] });
  const [busy, setBusy] = useState(false);
  const system = useStore((s) => s.system);
  const chosen = new Map(sp.monitors.map((e) => [e.monitorId, e]));
  const toggle = (m: MonitorWithSummary, on: boolean) =>
    setSp({ ...sp, monitors: on ? [...sp.monitors, { monitorId: m.id, name: m.auto && m.domain ? m.domain : m.name, publicId: '' }] : sp.monitors.filter((e) => e.monitorId !== m.id) });
  const rename = (id: string, name: string) => setSp({ ...sp, monitors: sp.monitors.map((e) => (e.monitorId === id ? { ...e, name } : e)) });
  const urls = pageUrls(sp, system?.proxy.httpsPort);

  const save = async () => {
    setBusy(true);
    const body = { enabled: sp.enabled, title: sp.title, domain: sp.domain || null, path: sp.path || null, showErrors: sp.showErrors, monitors: sp.monitors.map((e) => ({ monitorId: e.monitorId, name: e.name })) };
    try {
      const r = sp.id ? await api.patch<StatusPage>(`/uptime/status-pages/${encodeURIComponent(sp.id)}`, body) : await api.post<StatusPage>('/uptime/status-pages', body);
      setSp(r);
      toast({ title: r.enabled ? `“${r.title}” published` : `“${r.title}” saved (off)`, tone: 'ok' });
    } catch (e) {
      toastError(e, 'Could not save the status page');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} width={640}>
      <div className="uptime-form">
        <div className="row" style={{ gap: 12 }}>
          <button className="btn btn-ghost btn-sm" onClick={onBack} aria-label="All status pages">
            <Icon name="chevronLeft" size={15} />
          </button>
          <div className="grow">
            <h2 className="h2">{sp.id ? sp.title : 'New status page'}</h2>
            <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
              It shows only the names you choose, whether each is up, 90 days of bars and past incidents — never addresses, ports or error details unless you allow them.
            </div>
          </div>
          <Switch checked={sp.enabled} onChange={(v) => setSp({ ...sp, enabled: v })} label="Publish this status page" />
        </div>
        <Field label="Title">
          <input className="input" value={sp.title} onChange={(e) => setSp({ ...sp, title: e.target.value })} maxLength={80} placeholder="Example status" />
        </Field>
        <div className="uptime-form-row">
          <Field label="Its own domain" hint="Point the name at this machine like a service domain; Servify gets a certificate for it (Let's Encrypt, or the local CA for local names).">
            <input className="input mono" value={sp.domain ?? ''} onChange={(e) => setSp({ ...sp, domain: e.target.value })} placeholder="status.example.com" />
          </Field>
          <Field label="…or a path on the dashboard" hint="Open to everyone, even outside the dashboard domain's allowed networks — only this page.">
            <input className="input mono" value={sp.path ?? ''} onChange={(e) => setSp({ ...sp, path: e.target.value })} placeholder="/status" />
          </Field>
        </div>
        <div className="row" style={{ gap: 10 }}>
          <Switch checked={sp.showErrors} onChange={(v) => setSp({ ...sp, showErrors: v })} label="Show error details" />
          <span>Show the first error of each incident</span>
          <span className="faint" style={{ fontSize: 12 }}>
            (can reveal addresses or internals)
          </span>
        </div>
        <div>
          <div className="label" style={{ marginBottom: 6 }}>
            On the page
          </div>
          <div className="uptime-pick">
            {monitors.length === 0 && <div className="faint">No checks yet. Add one first — any URL or TCP port, also outside Servify.</div>}
            {monitors.map((m) => {
              const e = chosen.get(m.id);
              return (
                <div key={m.id} className="uptime-pick-row">
                  <input type="checkbox" checked={!!e} onChange={(ev) => toggle(m, ev.target.checked)} aria-label={`Show ${m.name}`} />
                  <StateDot status={m.state.status} />
                  <span className="truncate faint uptime-pick-name" title={m.name}>
                    {m.name}
                  </span>
                  {e ? <input className="input uptime-pick-input" value={e.name} onChange={(ev) => rename(m.id, ev.target.value)} aria-label="Name on the page" maxLength={80} /> : <span className="faint" style={{ fontSize: 12 }}>not shown</span>}
                </div>
              );
            })}
          </div>
          <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>
            Give each one a public name: the check's own name is often an internal address.
          </div>
        </div>
        {sp.id && sp.enabled && urls.length > 0 && (
          <div className="uptime-links">
            {urls.map((u) => (
              <div key={u} className="row" style={{ gap: 6 }}>
                <Icon name="external" size={13} />
                <a className="mono truncate grow" href={u} target="_blank" rel="noreferrer">
                  {u}
                </a>
                <CopyButton text={u} />
              </div>
            ))}
            <div className="faint" style={{ fontSize: 12 }}>
              Also <span className="mono">status.json</span> next to the page, and a badge per check at <span className="mono">badge/&lt;id&gt;.svg</span>
              {sp.monitors.some((e) => e.publicId) ? ` (e.g. badge/${sp.monitors.find((e) => e.publicId)!.publicId}.svg)` : ''}.
            </div>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <Button variant="ghost" onClick={onBack}>
            Back
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>
            {sp.id ? 'Save' : 'Create'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ───────────────────────────── service overview ─────────────────────────────

/** Uptime of a service's domains, for its overview tab. Nothing when it has no checks. */
export function ServiceUptime({ serviceId }: { serviceId: string }): ReactNode {
  const [list] = usePoll<MonitorWithSummary[]>(`/services/${encodeURIComponent(serviceId)}/uptime`, 30_000);
  if (!list?.length) return null;
  return (
    <section className="card net-card">
      <div className="row" style={{ marginBottom: 10 }}>
        <div className="h3 grow">Uptime</div>
        <button className="btn btn-ghost btn-sm" onClick={() => navigate('/uptime')}>
          All checks <Icon name="arrowRight" size={13} />
        </button>
      </div>
      <div className="uptime-svc">
        {list.map((m) => (
          <button key={m.id} className="uptime-svc-row" onClick={() => navigate(`/uptime/${encodeURIComponent(m.id)}`)}>
            <StateDot status={m.state.status} />
            <span className="mono truncate uptime-svc-name">{m.name}</span>
            <DayStrip days={m.summary.days.slice(-30)} compact />
            <span className="mono uptime-svc-pct">{fmtPct(m.summary.uptime['30d'])}</span>
            <CertBadge cert={m.summary.cert} />
          </button>
        ))}
      </div>
      <div className="faint" style={{ fontSize: 11, marginTop: 6 }}>
        Last 30 days · checked {everyLabel(list[0].intervalSec)} from this machine
      </div>
    </section>
  );
}
