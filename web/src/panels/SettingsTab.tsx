import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ServiceView, Protocol, PublicServer, SafetyPolicy } from '../lib/types.ts';
import { api } from '../lib/api.ts';
import { Button, Segmented, Switch, Field, Stepper, toastError, toast, Tooltip, CopyButton, confirmDialog, Badge } from '../components/ui.tsx';
import { navigate } from '../lib/router.ts';
import { openVolumeDialog, detachVolume, bytes } from '../lib/volumes.tsx';
import { openMoveDialog } from '../lib/moveproject.tsx';
import { Icon } from '../components/Icon.tsx';
import { remove, stop, start } from '../lib/actions.ts';
import { useStore } from '../lib/store.ts';
import { describeCron, timeAgo, spanWords } from '../lib/format.ts';
import { useNow } from '../lib/useNow.ts';
import { MoveStatus, MoveWithDataDialog } from './MoveCard.tsx';
import { ServiceFiles } from './FilesCard.tsx';

async function patch(id: string, body: Record<string, unknown>, quiet = false) {
  try {
    await api.patch(`/services/${id}`, body);
    if (!quiet) toast({ title: 'Saved', tone: 'ok', duration: 1600 });
    return true;
  } catch (e) {
    toastError(e, 'Could not save');
    return false;
  }
}

/** Text input that commits on blur / Enter and resyncs from the server. */
/** One entry per line, committed on blur. */
function CommitLines({ value, onCommit, placeholder }: { value: string[]; onCommit: (v: string[]) => void; placeholder?: string }) {
  const text = value.join('\n');
  const [v, setV] = useState(text);
  useEffect(() => setV(text), [text]);
  return (
    <textarea
      className="textarea mono"
      style={{ minHeight: 64 }}
      value={v}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== text && onCommit(v.split('\n').map((l) => l.trim()).filter(Boolean))}
    />
  );
}

/** KEY=VALUE lines, committed on blur. */
function CommitKeyValues({ value, onCommit, placeholder }: { value: Record<string, string> | null | undefined; onCommit: (v: Record<string, string> | null) => void; placeholder?: string }) {
  const text = Object.entries(value ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
  const [v, setV] = useState(text);
  useEffect(() => setV(text), [text]);
  return (
    <textarea
      className="textarea mono"
      style={{ minHeight: 64 }}
      value={v}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        if (v === text) return;
        const out: Record<string, string> = {};
        for (const line of v.split('\n')) {
          const i = line.indexOf('=');
          const k = (i < 0 ? line : line.slice(0, i)).trim();
          if (k) out[k] = i < 0 ? '' : line.slice(i + 1).trim();
        }
        onCommit(Object.keys(out).length ? out : null);
      }}
    />
  );
}

function CommitInput({ value, onCommit, placeholder, mono, type = 'text', disabled }: { value: string; onCommit: (v: string) => void; placeholder?: string; mono?: boolean; type?: string; disabled?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => {
    if (v !== value) onCommit(v);
  };
  return (
    <input
      className={`input ${mono ? 'mono' : ''}`}
      value={v}
      type={type}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') setV(value);
      }}
      spellCheck={false}
    />
  );
}

// ─── sections: grouped, collapsible, with a one-line summary while closed ───

const OPEN_KEY = 'servify.settings.open';
let openIds: Set<string> | null = null;
const openListeners = new Set<() => void>();
function readOpen(): Set<string> {
  if (!openIds) {
    try {
      const v = localStorage.getItem(OPEN_KEY);
      openIds = new Set(v ? (JSON.parse(v) as string[]) : ['general']);
    } catch {
      openIds = new Set(['general']);
    }
  }
  return openIds;
}
function setOpen(ids: string[], open: boolean) {
  const next = new Set(readOpen());
  for (const id of ids) open ? next.add(id) : next.delete(id);
  openIds = next;
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
  } catch {}
  for (const l of openListeners) l();
}
const subscribeOpen = (l: () => void) => {
  openListeners.add(l);
  return () => openListeners.delete(l);
};
/** Which sections are open: remembered in this browser, the same for every service. */
const useOpenIds = () => useSyncExternalStore(subscribeOpen, readOpen);

type IconName = Parameters<typeof Icon>[0]['name'];

function Section({ id, title, icon, desc, more, summary, warn, children }: { id: string; title: string; icon: IconName; desc?: string; more?: string; summary?: React.ReactNode; warn?: boolean; children: React.ReactNode }) {
  const open = useOpenIds().has(id);
  const [showMore, setShowMore] = useState(false);
  return (
    <section className="section" id={`set-${id}`} data-section={id} data-open={open || undefined}>
      <button type="button" className="section-head section-toggle" aria-expanded={open} onClick={() => setOpen([id], !open)}>
        <div className="section-icon">
          <Icon name={icon} size={15} />
        </div>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="section-title">
            {title}
            {warn && <span className="section-warn" aria-label="needs attention" />}
          </div>
          {!open && summary != null && summary !== '' && <div className="section-summary truncate" data-warn={warn || undefined}>{summary}</div>}
        </div>
        <Icon name="chevronDown" size={14} className="section-chevron" />
      </button>
      {open && (
        <div className="section-body fade-in">
          {desc && (
            <div className="section-desc">
              {desc}
              {more && !showMore && (
                <>
                  {' '}
                  <button type="button" className="link" onClick={() => setShowMore(true)}>
                    More
                  </button>
                </>
              )}
              {more && showMore && <> {more}</>}
            </div>
          )}
          {children}
        </div>
      )}
    </section>
  );
}

/** Scroll the panel (only the panel: scrollIntoView would also shift the page around it) so `el` sits under the jump row. */
function scrollPanelTo(el: Element, smooth = false) {
  const sc = el.closest<HTMLElement>('.panel-body');
  if (!sc) return;
  const nav = sc.querySelector<HTMLElement>('.svc-settings-nav');
  const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - (nav?.offsetHeight ?? 0);
  sc.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
}

type GroupId = 'general' | 'networking' | 'runtime' | 'storage' | 'advanced';
const GROUPS: { id: GroupId; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'networking', label: 'Networking' },
  { id: 'runtime', label: 'Runtime' },
  { id: 'storage', label: 'Storage' },
  { id: 'advanced', label: 'Advanced' },
];

function SettingsGroup({ id, label }: { id: GroupId; label: string }) {
  return (
    <div className="settings-group" id={`grp-${id}`}>
      {label}
    </div>
  );
}

/** Sticky row on top: jump to a group, open or close every section. */
function SettingsNav({ root, groups }: { root: React.RefObject<HTMLDivElement | null>; groups: { id: GroupId; label: string }[] }) {
  const openSet = useOpenIds();
  const ids = () => [...(root.current?.querySelectorAll<HTMLElement>('[data-section]') ?? [])].map((e) => e.dataset.section!);
  const [allOpen, setAllOpen] = useState(false);
  useEffect(() => {
    const list = ids();
    setAllOpen(list.length > 0 && list.every((i) => openSet.has(i)));
  });
  return (
    <div className="svc-settings-nav">
      {groups.map((g) => (
        <button key={g.id} type="button" className="chip" onClick={() => {
            const el = root.current?.querySelector(`#grp-${g.id}`);
            if (el) scrollPanelTo(el, true);
          }}>
          {g.label}
        </button>
      ))}
      <span className="grow" />
      <button type="button" className="link settings-all" onClick={() => setOpen(ids(), !allOpen)}>
        {allOpen ? 'Collapse all' : 'Expand all'}
      </button>
    </div>
  );
}

const fmtMinutes = (m: number) => (m >= 60 ? `${m / 60} h` : `${m} min`);

function sourceSummary(s: ServiceView): string {
  const src = s.source;
  if (src.type === 'image') return src.image;
  if (src.type === 'git') return `${src.repo.replace(/^https?:\/\/(www\.)?/, '').replace(/\.git$/, '')}${src.branch ? ` @ ${src.branch}` : ''}`;
  if (src.type === 'local') return src.path;
  if (src.type === 'upload') return src.uploadedAt ? `Upload · ${timeAgo(src.uploadedAt)}` : 'Upload · waiting for the first one';
  return '';
}

function networkSummary(s: ServiceView): string {
  if (s.protocol === 'none') return 'Worker · no traffic';
  const parts: string[] = [s.protocol.toUpperCase()];
  if (s.protocol === 'http') {
    if (s.domains.length) parts.push(s.domains.length > 1 ? `${s.domains[0]} +${s.domains.length - 1}` : s.domains[0]);
    else if (s.publicHttp) parts.push('Servify address');
    else parts.push('private only');
  }
  if (s.port) parts.push(`port ${s.port}`);
  if (s.publicTcpPort) parts.push(`TCP ${s.publicTcpPort}`);
  return parts.join(' · ');
}

function accessSummary(s: ServiceView): string {
  const a = s.access;
  const parts: string[] = [];
  if (a?.allow.length) parts.push(`${a.allow.length} allowed address${a.allow.length > 1 ? 'es' : ''}`);
  if (a?.deny.length) parts.push(`${a.deny.length} blocked`);
  if (a?.basicAuth) parts.push('password');
  if (a?.rateLimit) parts.push(`${a.rateLimit.requests} req / ${a.rateLimit.perSeconds} s`);
  return parts.length ? parts.join(' · ') : 'Anyone';
}

function maintenanceSummary(s: ServiceView): string {
  const m = s.maintenance;
  if (!m) return 'Off';
  if (m.on && m.startsAt && m.startsAt > Date.now()) return `Planned · ${new Date(m.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  return m.on ? 'Page is up' : 'Off';
}

function sleepSummary(s: ServiceView): string {
  const blocked = sleepBlocked(s);
  if (!s.sleepAfterMinutes) return blocked ? 'Can’t sleep' : 'Never';
  const st = s.sleepState;
  const after = `After ${fmtMinutes(s.sleepAfterMinutes)}${s.sleepIgnoreAgents?.length ? ` · ignores ${s.sleepIgnoreAgents.length === 1 ? '1 visitor' : `${s.sleepIgnoreAgents.length} visitors`}` : ''}`;
  if (!st) return after;
  if (st.state === 'asleep') return `${after} · asleep`;
  if (st.state === 'waking') return `${after} · waking up`;
  if (st.heldBy) return `${after} · awake: ${st.heldBy}`;
  return `${after} · awake`;
}

function resourceSummary(s: ServiceView): string {
  const r = s.resources;
  const parts = [r.cpus ? `${r.cpus} CPU` : '', r.memoryMb ? `${r.memoryMb} MB` : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Unlimited';
}

function hardeningSummary(s: ServiceView): string {
  const on = [s.capDrop?.includes('ALL') && 'no capabilities', s.noNewPrivileges && 'no new privileges', s.readOnlyRootfs && 'read-only', s.user && `user ${s.user}`].filter(Boolean);
  return on.length ? on.join(' · ') : 'Image defaults';
}

function safetySummary(s: ServiceView): string {
  const m = s.safetyBackup?.mode;
  return m === 'off' ? 'Off' : m === 'require' ? 'Require a recent backup' : 'On';
}

const PRESETS: [string, string][] = [
  ['*/5 * * * *', 'Every 5 min'],
  ['@hourly', 'Hourly'],
  ['0 3 * * *', 'Daily 03:00'],
  ['0 9 * * 1-5', 'Weekdays 09:00'],
  ['@weekly', 'Weekly'],
];

function ScheduleField({ service: s }: { service: ServiceView }) {
  return (
    <>
      <Field label="Cron expression" hint={s.schedule ? `${describeCron(s.schedule)}${(s.deployedSchedule ?? null) !== s.schedule ? ' · takes effect on the next deploy (replicas are replaced by scheduled runs)' : ''}` : s.deployedSchedule ? 'Cleared — deploy to switch back to always-on replicas' : 'Empty = a normal always-on service'}>
        <CommitInput mono value={s.schedule ?? ''} placeholder="e.g. */15 * * * *" onCommit={(v) => void patch(id(s), { schedule: v || null })} />
      </Field>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        {PRESETS.map(([v, l]) => (
          <button key={v} type="button" className={`chip ${s.schedule === v ? 'chip-on' : ''}`} onClick={() => void patch(id(s), { schedule: v })}>
            {l}
          </button>
        ))}
        {s.schedule && (
          <button type="button" className="chip" onClick={() => void patch(id(s), { schedule: null })}>
            <Icon name="x" size={11} /> Clear
          </button>
        )}
      </div>
      {s.schedule && (
        <Field label="Time zone" hint={s.scheduleTz ? `The schedule is read in ${s.scheduleTz} time. Takes effect right away.` : 'Empty = the server’s local time. A name like Europe/Berlin or UTC.'}>
          <CommitInput mono value={s.scheduleTz ?? ''} placeholder="server time" onCommit={(v) => void patch(id(s), { scheduleTz: v.trim() || null })} />
        </Field>
      )}
      {s.schedule && (
        <div className="setting-row">
          <div className="grow">
            <div className="title">Catch up missed runs</div>
            <div className="desc">
              {s.scheduleCatchUp
                ? 'A run missed while Servify was down (or this job’s server offline) runs once, late — if that is within half the time to the next run (at most 24 h). Several missed runs still run only once.'
                : 'Off: a run missed while Servify was down is skipped (and shown as skipped). Turn on for jobs that are safe to run late.'}
              {s.scheduleCatchUp == null && ' (Default.)'}
            </div>
          </div>
          <Switch checked={!!s.scheduleCatchUp} onChange={(v) => void patch(id(s), { scheduleCatchUp: v })} label="Catch up missed runs" />
        </div>
      )}
    </>
  );
}
const id = (s: ServiceView) => s.id;

/** Which project the service belongs to; "Move to project…" takes its history, volumes and backups along. */
function ServiceProject({ service: s }: { service: ServiceView }) {
  const project = useStore((st) => st.projects.find((p) => p.id === s.projectId));
  // Environments and previews are copies of their production project: their services don't move.
  if (project?.parentId) return null;
  return (
    <div className="setting-row">
      <div className="grow">
        <div className="title">Project</div>
        <div className="desc">Move it to another project, or a new one. It keeps its deploy history, variables, domains, volumes and backups; Servify lists what would stop working first.</div>
      </div>
      <Button icon="arrowRight" onClick={() => openMoveDialog(s.id)}>
        Move to project…
      </Button>
    </div>
  );
}

/** Which machine runs the service; moving redeploys it there (with volumes: stops it and copies the data along). */
function ServiceServer({ service: s }: { service: ServiceView }) {
  const [servers, setServers] = useState<PublicServer[]>([]);
  const [target, setTarget] = useState(s.server?.id ?? 'local');
  const [busy, setBusy] = useState(false);
  const [withData, setWithData] = useState<PublicServer | null>(null);
  useEffect(() => {
    api
      .get<PublicServer[]>('/servers')
      .then(setServers)
      .catch(() => {});
  }, []);
  useEffect(() => setTarget(s.server?.id ?? 'local'), [s.server?.id]);
  const current = s.server?.id ?? 'local';
  const hasData = s.volumes.length > 0;
  const moving = !!s.move && !['done', 'failed'].includes(s.move.phase);
  const move = async () => {
    const to = servers.find((x) => x.id === target);
    if (!to) return;
    if (hasData) return setWithData(to);
    const yes = await confirmDialog({
      title: `Move ${s.name} to ${to.name}?`,
      body: `Servify deploys ${s.name} on ${to.name} (building or pulling the image there), switches traffic once it is healthy, then removes the old replicas.`,
      confirm: 'Move',
    });
    if (!yes) return;
    setBusy(true);
    try {
      await api.post(`/services/${s.id}/move`, { server: target });
      toast({ title: `Moving ${s.name} to ${to.name}`, tone: 'build' });
    } catch (e) {
      toastError(e, 'Could not move the service');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="setting-row">
        <div className="grow">
          <div className="title">
            Runs on <b>{s.server?.name ?? 'This machine'}</b>
            {s.server && !s.server.online && <span className="badge" data-tone="err" style={{ marginLeft: 8 }}>offline</span>}
          </div>
          <div className="desc">
            {servers.length <= 1
              ? 'Add a server to run services on other machines.'
              : hasData
                ? 'Moving stops it, copies its volumes to the other server and starts it there — it is down while the data copies. If it doesn’t start healthy there, it goes back.'
                : 'Moving redeploys it on the other server with no downtime, then retires the old replicas.'}
          </div>
        </div>
        {servers.length > 1 ? (
          <div className="row" style={{ gap: 6 }}>
            <select className="select" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Server" disabled={moving}>
              {servers.map((x) => (
                <option key={x.id} value={x.id} disabled={x.status !== 'online'}>
                  {x.name}
                  {x.status !== 'online' ? ' (offline)' : ''}
                </option>
              ))}
            </select>
            <Button icon="arrowRight" loading={busy || moving} disabled={target === current || moving} onClick={() => void move()}>
              {hasData ? 'Move…' : 'Move'}
            </Button>
          </div>
        ) : (
          <Button variant="ghost" icon="server" onClick={() => navigate('/servers')}>
            Servers
          </Button>
        )}
      </div>
      <MoveStatus service={s} />
      {withData && <MoveWithDataDialog service={s} target={withData} onClose={() => setWithData(null)} />}
      {!!s.crossServerRefs?.length && (
        <div className="callout">
          <Icon name="link" size={14} />
          <span>
            {s.name} uses {s.crossServerRefs.join(', ')}, which run{s.crossServerRefs.length === 1 ? 's' : ''} on another server. Their private names still work: Servify relays connections to their main port through this machine. For chatty traffic (a database on every request), keeping them on one server is faster.
          </span>
        </div>
      )}
    </>
  );
}

type VolumeUsage = { points: { ts: number; bytes: number }[]; latest: { ts: number; bytes: number } | null; change24h: number | null; perDay: number | null };

/** A volume's size over the last 7 days (hourly samples) and how fast it grows. */
function VolumeTrend({ volumeId }: { volumeId: string }) {
  const [u, setU] = useState<VolumeUsage | null>(null);
  useEffect(() => {
    const load = () => api.get<VolumeUsage>(`/volumes/${volumeId}/usage?days=7`).then(setU).catch(() => {});
    void load();
    const t = setInterval(load, 5 * 60_000);
    return () => clearInterval(t);
  }, [volumeId]);
  if (!u || u.points.length < 2) return null;
  const pts = u.points;
  const min = Math.min(...pts.map((p) => p.bytes));
  const max = Math.max(...pts.map((p) => p.bytes));
  const t0 = pts[0].ts;
  const t1 = pts[pts.length - 1].ts;
  const W = 72;
  const H = 18;
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${(((p.ts - t0) / Math.max(1, t1 - t0)) * W).toFixed(1)},${(H - 1 - ((p.bytes - min) / Math.max(1, max - min)) * (H - 2)).toFixed(1)}`).join(' ');
  const rate = u.perDay;
  const label = rate === null ? null : `${rate >= 0 ? '+' : '−'}${bytes(Math.abs(rate))}/day`;
  return (
    <Tooltip label={`Last 7 days: ${bytes(min)} – ${bytes(max)}${u.change24h !== null ? ` · ${u.change24h >= 0 ? '+' : '−'}${bytes(Math.abs(u.change24h))} in 24 h` : ''}`}>
      <span className="vol-trend">
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
        {label && <span className="mono">{label}</span>}
      </span>
    </Tooltip>
  );
}

function ServiceVolumes({ service: s }: { service: ServiceView }) {
  const vols = useStore((st) => st.current?.volumes);
  const attached = s.volumes.filter((m) => !m.hostPath && !m.borrowed).map((m) => ({ m, v: m.volumeId ? vols?.[m.volumeId] : undefined }));
  const extra = s.volumes.filter((m) => m.hostPath || m.borrowed);
  const unmount = async (mountPath: string) => {
    try {
      await api.post(`/services/${s.id}/unmount`, { mountPath });
      toast({ title: `Removed ${mountPath}`, body: 'Nothing was deleted.', tone: 'ok' });
    } catch (e) {
      toastError(e, 'Could not remove it');
    }
  };
  return (
    <>
      {extra.map((m) => (
        <div key={m.mountPath} className="setting-row volume-row">
          <Icon name={m.hostPath ? 'folder' : 'eye'} size={14} />
          <span className="mono truncate" style={{ minWidth: 0, maxWidth: '45%' }} title={m.hostPath ?? undefined}>{m.hostPath ?? (m.volumeId && vols?.[m.volumeId]?.name) ?? m.name}</span>
          <Icon name="arrowRight" size={12} className="faint" />
          <span className="mono grow truncate">{m.mountPath}</span>
          <span className="badge" data-tone={m.borrowed && m.writable ? 'warn' : 'idle'}>{m.hostPath ? 'host folder' : 'shared'}{m.borrowed ? (m.writable ? ' · read and write' : ' · read-only') : m.readOnly ? ' · read-only' : ''}{m.selinux ? ` · :${m.selinux}` : ''}</span>
          <Button size="sm" variant="ghost" icon="x" onClick={() => void unmount(m.mountPath)}>
            Remove
          </Button>
        </div>
      ))}
      {attached.map(({ m, v }) => (
        <div key={m.volumeId ?? m.name} className="setting-row volume-row">
          <Icon name="database" size={14} />
          <span className="mono">{m.name}</span>
          <Icon name="arrowRight" size={12} className="faint" />
          <span className="mono grow truncate">{m.mountPath}</span>
          {v && <VolumeTrend volumeId={v.id} />}
          {v && <span className="faint mono" style={{ fontSize: 11 }}>{bytes(v.sizeBytes)}</span>}
          {s.activeDeploymentId && !s.stopped && (
            <a className="btn btn-ghost btn-sm" href={`/api/services/${s.id}/volumes/${encodeURIComponent(m.name)}/download`} download>
              <Icon name="download" size={14} />
              Download
            </a>
          )}
          {v && (
            <Button size="sm" variant="ghost" icon="link" onClick={() => void detachVolume(v)}>
              Detach
            </Button>
          )}
        </div>
      ))}
      <div className="row">
        <Button icon="plus" onClick={() => openVolumeDialog({ kind: 'attach', serviceId: s.id })}>
          Attach volume
        </Button>
        <Button variant="ghost" icon="folder" onClick={() => openVolumeDialog({ kind: 'host', serviceId: s.id })}>
          Host folder
        </Button>
        <span className="faint" style={{ fontSize: 12 }}>
          A new empty one, or a detached volume from this project.
        </span>
      </div>
    </>
  );
}

const AGES: [number, string][] = [
  [1, '1 hour'],
  [6, '6 hours'],
  [12, '12 hours'],
  [24, '24 hours'],
  [48, '2 days'],
  [168, '7 days'],
];
const MODE_TEXT: Record<SafetyPolicy['mode'], string> = {
  off: 'No safety backups',
  auto: 'Reuse a recent backup, else take one',
  require: 'Reuse a recent backup, else refuse',
};
function policyText(p: SafetyPolicy) {
  if (p.mode === 'off') return 'no backup check';
  const age = p.maxAgeHours === 0 ? 'always a fresh backup' : `a backup up to ${AGES.find(([h]) => h === p.maxAgeHours)?.[1] ?? `${p.maxAgeHours} hours`} old`;
  return p.mode === 'auto' ? (p.maxAgeHours === 0 ? 'always a fresh backup' : `${age}, else a new one`) : `${age}, else refused`;
}

/**
 * Safety backups: before a new image starts on the data and before volumes are deleted, a recent backup must exist —
 * reused, or taken first. Next to the backup settings it depends on (destination, schedule: Backups tab).
 */
function SafetyBackups({ service: s }: { service: ServiceView }) {
  const own = s.safetyBackup ?? null;
  const p = s.safetyPolicy;
  const dest = s.backup?.destinationId ?? 'local';
  const mode = own?.mode ?? 'default';
  const age = own?.maxAgeHours ?? p?.deploy.maxAgeHours ?? 24;
  const effective = own?.mode ?? p?.deploy.mode ?? 'off';
  const setMode = (m: string) => {
    if (m === 'default') return void patch(s.id, { safetyBackup: null });
    const maxAgeHours = m === 'require' && age < 1 ? 24 : age;
    void patch(s.id, { safetyBackup: { mode: m, maxAgeHours } });
  };
  const ages = age === 0 || AGES.some(([h]) => h === age) ? AGES : [...AGES, [age, `${age} hours`] as [number, string]];
  return (
    <>
      <div className="setting-row">
        <div className="grow">
          <div className="title">When there is no recent backup</div>
          <div className="desc">
            {mode === 'default'
              ? `Default — ${p?.deploy.why ?? ''}${s.backup?.enabled ? '' : '. Turn on scheduled backups (Backups tab) or choose a mode here'}.`
              : 'Set for this service.'}
          </div>
        </div>
        <select className="select" style={{ width: 'auto' }} value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Safety backup mode">
          <option value="default">Default ({MODE_TEXT[s.backup?.enabled ? 'auto' : 'off'].toLowerCase()})</option>
          <option value="auto">{MODE_TEXT.auto}</option>
          <option value="require">{MODE_TEXT.require}</option>
          <option value="off">{MODE_TEXT.off}</option>
        </select>
      </div>
      <div className="setting-row">
        <div className="grow">
          <div className="title">A backup counts as recent for</div>
          <div className="desc">The nightly scheduled backup usually covers a deploy. Only when there is none this recent is a new one taken — after checking it fits on the disk.</div>
        </div>
        <select
          className="select"
          style={{ width: 'auto' }}
          value={String(age)}
          disabled={effective === 'off'}
          onChange={(e) => void patch(s.id, { safetyBackup: { mode: effective, maxAgeHours: Number(e.target.value) } })}
          aria-label="Maximum age of a recent backup"
        >
          {ages.map(([h, label]) => (
            <option key={h} value={h}>
              {label}
            </option>
          ))}
          {effective !== 'require' && <option value={0}>Always take a fresh one</option>}
        </select>
      </div>
      <div className="faint" style={{ fontSize: 12, lineHeight: 1.5 }}>
        New image{s.cluster || s.schedule ? ' (not for clusters and scheduled jobs)' : ''}: {p ? policyText(p.deploy) : '—'}. Deleting its volumes: {p ? policyText(p.delete) : '—'}. New backups go to {dest === 'local' ? 'this machine' : 'its backup destination'} (Backups tab). Automatic updates never take one themselves: without a recent backup they wait for the next one. A refused deploy changes nothing and can be repeated without a backup from its row in Deployments.
      </div>
    </>
  );
}

/** Ports published straight on the server (owner only). */
function PublishedPorts({ service: s }: { service: ServiceView }) {
  const [rows, setRows] = useState(s.ports ?? []);
  const [draft, setDraft] = useState({ container: '', host: '', protocol: 'tcp' as 'tcp' | 'udp' });
  const [busy, setBusy] = useState(false);
  useEffect(() => setRows(s.ports ?? []), [JSON.stringify(s.ports ?? [])]);
  const save = async (next: NonNullable<ServiceView['ports']>) => {
    setBusy(true);
    try {
      await api.patch(`/services/${s.id}`, { ports: next });
      setRows(next);
      if (s.activeDeploymentId && !s.stopped) {
        await api.post(`/services/${s.id}/deploy`);
        toast({ title: 'Ports saved', body: s.portHandoff ? `${s.name} redeploys with them.` : `${s.name} restarts with them (one replica, the old one stops first).`, tone: 'ok' });
      } else toast({ title: 'Ports saved', body: 'They open on the next start.', tone: 'ok' });
      setDraft({ container: '', host: '', protocol: draft.protocol });
    } catch (e) {
      toastError(e, 'Could not save the ports');
    } finally {
      setBusy(false);
    }
  };
  const c = Number(draft.container);
  const h = Number(draft.host || draft.container);
  return (
    <>
      {rows.map((p) => (
        <div key={`${p.host}/${p.protocol}`} className="setting-row volume-row">
          <Icon name="network" size={14} />
          <span className="mono">
            {p.hostIp ?? '0.0.0.0'}:{p.host}
          </span>
          <Icon name="arrowRight" size={12} className="faint" />
          <span className="mono grow">container {p.container}</span>
          <span className="badge" data-tone="idle">
            {p.protocol.toUpperCase()}
          </span>
          <Button size="sm" variant="ghost" icon="x" disabled={busy} onClick={() => void save(rows.filter((x) => x !== p))}>
            Remove
          </Button>
        </div>
      ))}
      {rows.some((p) => p.protocol === 'tcp') && (
        <div className="setting-row">
          <div className="grow">
            <div className="title">Deploy without downtime</div>
            <div className="desc">
              A small keeper container holds the TCP ports and forwards each connection to {s.name}, so a deploy starts the new version next to the old one and the ports never close.
              The app then sees connections coming from the keeper instead of the client’s own address — fine behind a router that passes X-Forwarded-For, not for apps that need the player’s or client’s IP.
              {rows.some((p) => p.protocol === 'udp') ? ' UDP ports stay as they are (the old version still stops first while there are any).' : ''} Applies on the next deploy.
            </div>
          </div>
          <Switch checked={!!s.portHandoff} disabled={busy} onChange={(v) => void patch(s.id, { portHandoff: v }, true).then((ok) => ok && toast({ title: v ? 'Zero-downtime ports on' : 'Zero-downtime ports off', body: 'Deploy to apply it (the first switch stops the old version once).', tone: 'ok' }))} label="Deploy without downtime" />
        </div>
      )}
      <div className="row ports-add" style={{ gap: 8 }}>
        <input className="input mono" style={{ width: 120 }} placeholder="container" inputMode="numeric" value={draft.container} onChange={(e) => setDraft({ ...draft, container: e.target.value.replace(/\D/g, '') })} />
        <Icon name="arrowRight" size={12} className="faint" />
        <input className="input mono" style={{ width: 120 }} placeholder={draft.container || 'host'} inputMode="numeric" value={draft.host} onChange={(e) => setDraft({ ...draft, host: e.target.value.replace(/\D/g, '') })} />
        <Segmented size="sm" value={draft.protocol} onChange={(v) => setDraft({ ...draft, protocol: v })} options={[{ value: 'tcp', label: 'TCP' }, { value: 'udp', label: 'UDP' }]} />
        <Button icon="plus" loading={busy} disabled={!(c > 0 && c < 65536 && h > 0 && h < 65536)} onClick={() => void save([...rows, { container: c, host: h, protocol: draft.protocol }])}>
          Publish
        </Button>
      </div>
    </>
  );
}

/** What Docker gives every container; after "drop all", these are the ones worth adding back. */
const DEFAULT_CAPS: [string, string][] = [
  ['CHOWN', 'change file owners'],
  ['DAC_OVERRIDE', 'ignore file permissions'],
  ['FOWNER', 'act on files it doesn’t own'],
  ['FSETID', 'keep setuid bits'],
  ['KILL', 'signal other users’ processes'],
  ['SETUID', 'switch user'],
  ['SETGID', 'switch group'],
  ['SETPCAP', 'pass capabilities on'],
  ['SETFCAP', 'set file capabilities'],
  ['NET_BIND_SERVICE', 'listen on ports below 1024'],
  ['NET_RAW', 'raw sockets (ping)'],
  ['SYS_CHROOT', 'chroot'],
  ['MKNOD', 'create device files'],
  ['AUDIT_WRITE', 'write audit logs'],
];
const capsText = (v: string[] | null | undefined) => (v ?? []).join(', ');
const capsParse = (v: string) => v.split(/[\s,]+/).map((c) => c.trim().toUpperCase().replace(/^CAP_/, '')).filter(Boolean);

/** Capabilities, no-new-privileges, read-only root filesystem and tmpfs (hardening.ts). Applies on the next deploy. */
function ServiceHardening({ service: s }: { service: ServiceView }) {
  const id = s.id;
  const dropAll = (s.capDrop ?? []).includes('ALL');
  const add = s.capAdd ?? [];
  const tmpfs = s.tmpfs ?? [];
  const [draft, setDraft] = useState({ path: '', size: '' });
  const toggleCap = (c: string) => void patch(id, { capAdd: add.includes(c) ? add.filter((x) => x !== c) : [...add, c] }, true);
  const saveTmpfs = (next: NonNullable<ServiceView['tmpfs']>) => patch(id, { tmpfs: next.length ? next : null }, true);
  return (
    <>
      <div className="setting-row">
        <div className="grow">
          <div className="title">Drop all capabilities</div>
          <div className="desc">Linux capabilities are special powers a process can have (change file owners, bind low ports…). Docker gives a container 14 by default; most apps need few or none.</div>
        </div>
        <Switch checked={dropAll} onChange={(v) => void patch(id, v ? { capDrop: ['ALL'] } : { capDrop: null })} />
      </div>
      {dropAll ? (
        <div className="fade-in" style={{ display: 'grid', gap: 8 }}>
          <div className="faint" style={{ fontSize: 12 }}>Add back only what the app needs — e.g. nginx needs CHOWN, SETUID, SETGID and NET_BIND_SERVICE.</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {DEFAULT_CAPS.map(([c, what]) => (
              <Tooltip key={c} label={what}>
                <button
                  type="button"
                  className="chip mono"
                  aria-pressed={add.includes(c)}
                  style={add.includes(c) ? { borderColor: 'var(--signal-line)', background: 'var(--signal-soft)', color: 'var(--text)', cursor: 'pointer' } : { cursor: 'pointer' }}
                  onClick={() => toggleCap(c)}
                >
                  {add.includes(c) && <Icon name="check" size={11} />}
                  {c}
                </button>
              </Tooltip>
            ))}
          </div>
          <Field label="Other capabilities to add" hint="Beyond Docker’s default set (e.g. SYS_TIME); owner only">
            <CommitInput mono value={capsText(add.filter((c) => !DEFAULT_CAPS.some(([d]) => d === c)))} placeholder="none" onCommit={(v) => void patch(id, { capAdd: [...add.filter((c) => DEFAULT_CAPS.some(([d]) => d === c)), ...capsParse(v)] })} />
          </Field>
        </div>
      ) : (
        <div className="ns-grid">
          <Field label="Drop capabilities" hint="Comma-separated, e.g. NET_RAW, MKNOD">
            <CommitInput mono value={capsText(s.capDrop)} placeholder="none" onCommit={(v) => void patch(id, { capDrop: capsParse(v) })} />
          </Field>
          <Field label="Add capabilities" hint="Beyond Docker’s default set: owner only">
            <CommitInput mono value={capsText(add)} placeholder="none" onCommit={(v) => void patch(id, { capAdd: capsParse(v) })} />
          </Field>
        </div>
      )}
      <div className="setting-row">
        <div className="grow">
          <div className="title">No new privileges</div>
          <div className="desc">Processes can never gain more rights than they started with — setuid programs like sudo stop working. Safe for almost every app.</div>
        </div>
        <Switch checked={!!s.noNewPrivileges} onChange={(v) => void patch(id, { noNewPrivileges: v })} />
      </div>
      <div className="setting-row">
        <div className="grow">
          <div className="title">Read-only root filesystem</div>
          <div className="desc">The app can’t change its own files: it can only write to volumes and the tmpfs folders below. Config files can’t be used with this (Docker can’t place them).</div>
        </div>
        <Switch
          checked={!!s.readOnlyRootfs}
          onChange={async (v) => {
            if (!v) return void patch(id, { readOnlyRootfs: false });
            // Most apps write temporary files: suggest /tmp right away.
            const ok = await patch(id, { readOnlyRootfs: true, ...(tmpfs.length ? {} : { tmpfs: [{ path: '/tmp' }] }) }, true);
            if (ok) toast({ title: 'Read-only on next deploy', body: tmpfs.length ? 'Check that every folder the app writes to is a tmpfs or a volume.' : 'Added a tmpfs at /tmp. Add more for other folders the app writes to (e.g. /var/run, /var/cache/nginx).', tone: 'ok' });
          }}
        />
      </div>
      {(s.readOnlyRootfs || tmpfs.length > 0) && (
        <div className="fade-in" style={{ display: 'grid', gap: 8 }}>
          <div className="faint" style={{ fontSize: 12 }}>Tmpfs: folders kept in memory, empty on every start. Empty size = up to half the server’s memory.</div>
          {tmpfs.map((t) => (
            <div key={t.path} className="setting-row volume-row">
              <Icon name="layers" size={14} />
              <span className="mono grow truncate">{t.path}</span>
              <span className="faint mono" style={{ fontSize: 12 }}>
                {t.sizeMb ? `${t.sizeMb} MB` : 'no size limit'}
                {t.mode ? ` · mode ${t.mode}` : ''}
              </span>
              <Button size="sm" variant="ghost" icon="x" onClick={() => void saveTmpfs(tmpfs.filter((x) => x.path !== t.path))}>
                Remove
              </Button>
            </div>
          ))}
          <div className="row ports-add" style={{ gap: 8 }}>
            <input className="input mono grow" placeholder="/var/run" value={draft.path} spellCheck={false} onChange={(e) => setDraft({ ...draft, path: e.target.value.trim() })} />
            <input className="input mono" style={{ width: 110 }} placeholder="size MB" inputMode="numeric" value={draft.size} onChange={(e) => setDraft({ ...draft, size: e.target.value.replace(/\D/g, '') })} />
            <Button
              icon="plus"
              disabled={!draft.path.startsWith('/') || tmpfs.some((t) => t.path === draft.path)}
              onClick={async () => {
                if (await saveTmpfs([...tmpfs, { path: draft.path, ...(draft.size ? { sizeMb: Number(draft.size) } : {}) }])) setDraft({ path: '', size: '' });
              }}
            >
              Add tmpfs
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

/** Where a redirect service sends visitors. */
function RedirectSettings({ service: s }: { service: ServiceView }) {
  const src = s.source.type === 'redirect' ? s.source : null;
  if (!src) return null;
  return (
    <>
      <Field label="Redirect to" hint="Visitors of this service's domains are sent here.">
        <CommitInput mono value={src.to} onCommit={(v) => void patch(s.id, { redirect: v })} />
      </Field>
      <div className="setting-row">
        <div className="grow">
          <div className="title">Keep the path</div>
          <div className="desc">/blog?page=2 goes to the same path on the new address. Off: everything lands on the address above.</div>
        </div>
        <Switch checked={src.keepPath} onChange={(v) => void patch(s.id, { keepPath: v })} />
      </div>
      <Field label="Kind">
        <Segmented<string>
          value={String(src.code)}
          onChange={(v) => void patch(s.id, { redirectCode: Number(v) })}
          options={[
            { value: '308', label: 'Permanent (308)' },
            { value: '301', label: '301' },
            { value: '307', label: 'Temporary (307)' },
            { value: '302', label: '302' },
          ]}
        />
      </Field>
    </>
  );
}

/** The target of an external route, and whether it answers. */
function ExternalAddress({ service: s }: { service: ServiceView }) {
  const src = s.source.type === 'external' ? s.source : null;
  if (!src) return null;
  const t = s.external;
  return (
    <>
      <Field label="Address" hint="Host and port on your network, plain HTTP (Servify does the HTTPS). For TCP routes, the TCP proxy port forwards here.">
        <CommitInput mono value={src.url} onCommit={(v) => void patch(s.id, { external: v })} />
      </Field>
      {s.protocol === 'tcp' && (
        <div className="setting-row">
          <div className="grow">
            <div className="title">Forward UDP too</div>
            <div className="desc">The TCP proxy port {s.publicTcpPort ?? ''} also relays UDP to the same address — for game servers and voice chat.</div>
          </div>
          <Switch checked={!!src.udp} onChange={(v) => void patch(s.id, { udp: v })} />
        </div>
      )}
      <div className="faint" style={{ fontSize: 12 }}>
        {t?.healthy === true ? `Answering · checked ${t.lastProbe ? new Date(t.lastProbe).toLocaleTimeString() : ''}` : t?.healthy === false ? 'Not answering — the router shows a “service unavailable” page until it does.' : 'Checking…'}
      </div>
    </>
  );
}

const DNS_LABEL: Record<string, string> = {
  created: 'DNS record created by Servify',
  updated: 'DNS record updated by Servify',
  ok: 'DNS record kept by Servify',
  matches: 'DNS record made outside Servify already points here',
  conflict: 'DNS conflict',
  outside: 'DNS not managed: in no Cloudflare zone the token can see',
  error: 'DNS record could not be written',
  pending: 'DNS record: waiting for the next sync',
};
function dnsLabel(dns: NonNullable<ServiceView['domainInfo'][number]['dns']>) {
  return `${DNS_LABEL[dns.state] ?? dns.state}${dns.message && dns.state !== 'outside' ? ` — ${dns.message}` : ''}`;
}

function tlsLabel(info?: ServiceView['domainInfo'][number]) {
  if (!info) return 'HTTP';
  if (info.tls === 'issued') return `HTTPS · certificate valid until ${info.expiresAt ? new Date(info.expiresAt).toLocaleDateString() : '?'}`;
  if (info.tls === 'pending') return 'HTTPS · requesting a certificate…';
  if (info.tls === 'failed') return `HTTPS · certificate failed: ${info.error ?? 'unknown error'}`;
  if (info.tls === 'local') return 'Local name — served with the Servify local CA on the HTTPS port';
  return 'HTTP only — turn on HTTPS in Settings';
}

function ImageUpdates({ service: s }: { service: ServiceView }) {
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState<string | null>(null);
  if (s.source.type !== 'image' || s.source.image.includes('@')) return null;
  const u = s.imageUpdate ?? null;
  const base = s.source.image.trim().replace(/:[^:/]+$/, '');
  const check = async () => {
    setChecking(true);
    try {
      const r = await api.post<{ status: string; reason?: string } | null>(`/services/${s.id}/image-check`);
      if (r?.status === 'unknown') toast({ title: 'Could not check for updates', body: r.reason, tone: 'warn' });
    } catch (e) {
      toastError(e, 'Check failed');
    } finally {
      setChecking(false);
    }
  };
  // Databases and services with volumes may upgrade their data in place: an old image might not start on it again.
  const stateful = !!s.backupMethod;
  const update = async (tag: string | null, major = false) => {
    if (tag && stateful) {
      const ok = await confirmDialog({
        title: `Switch ${s.name} to ${base}:${tag}?`,
        body: `${major ? 'A new major version' : 'A newer version'} may upgrade ${s.name}’s data in place, and going back to the old image may not work afterwards. Servify backs it up first and only switches if the backup succeeds.`,
        confirm: 'Back up and switch',
      });
      if (!ok) return;
    } else if (major && !(await confirmDialog({ title: `Update ${s.name} to ${base}:${tag}?`, body: 'A new major version can change behaviour. Check its release notes first.', confirm: 'Update' }))) return;
    setUpdating(tag ?? 'same');
    try {
      if (tag && stateful) toast({ title: `Backing up ${s.name} before switching…`, tone: 'build' });
      await api.post(`/services/${s.id}/update-image`, tag ? { tag } : {});
      toast({ title: tag ? `Updating ${s.name} to ${tag}` : `Pulling ${s.source.type === 'image' ? s.source.image : ''} again`, tone: 'build' });
    } catch (e) {
      toastError(e, 'Update failed');
    } finally {
      setUpdating(null);
    }
  };
  const status = !u
    ? 'Not checked yet.'
    : u.status === 'unknown'
      ? `Can't tell: ${u.reason ?? 'unknown'}.`
      : u.status === 'changed'
        ? `A newer image was published as ${u.ref}.`
        : u.newerTag || u.newerMajor
          ? `${u.ref} is the newest image for its tag.`
          : 'Up to date.';
  return (
    <div className="image-updates">
      <div className="row" style={{ gap: 8 }}>
        <Icon name={u?.status === 'changed' || u?.newerTag || u?.newerMajor ? 'arrowUp' : u?.status === 'current' ? 'check' : 'refresh'} size={13} />
        <span className="grow">
          {status}
          {u && <span className="faint"> Checked {timeAgo(u.checkedAt)}.</span>}
        </span>
        <Button size="sm" variant="ghost" icon="refresh" loading={checking} onClick={() => void check()}>
          Check now
        </Button>
      </div>
      {(u?.status === 'changed' || u?.newerTag || u?.newerMajor) && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {u.status === 'changed' && (
            <Button size="sm" variant="primary" icon="download" loading={updating === 'same'} onClick={() => void update(null)}>
              Update {u.ref.replace(/^.*\//, '')}
            </Button>
          )}
          {u.newerTag && (
            <Button size="sm" variant={u.status === 'changed' ? 'secondary' : 'primary'} loading={updating === u.newerTag} onClick={() => void update(u.newerTag!)}>
              Switch to {u.newerTag}
            </Button>
          )}
          {u.newerMajor && (
            <Button size="sm" variant="ghost" loading={updating === u.newerMajor} onClick={() => void update(u.newerMajor!, true)}>
              {u.newerMajor} (new major)
            </Button>
          )}
        </div>
      )}
      <div className="setting-row">
        <div className="grow">
          <div className="title">Update automatically</div>
          <div className="desc">Redeploy when a new image is published under the same tag. Never for databases, clusters or new tags.</div>
        </div>
        <Switch checked={!!s.imageAutoUpdate} onChange={(v) => void patch(s.id, { imageAutoUpdate: v })} />
      </div>
    </div>
  );
}

/** Builds: updates of the base image their Dockerfile starts from. Applying one rebuilds; never automatic. */
function BaseImageUpdates({ service: s }: { service: ServiceView }) {
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState<string | null>(null);
  if (!s.baseImage) return null;
  const u = s.imageUpdate?.base ? s.imageUpdate : null;
  const ref = s.baseImage;
  const repo = ref.replace(/:[^:/]+$/, '');
  const check = async () => {
    setChecking(true);
    try {
      const r = await api.post<{ status: string; reason?: string } | null>(`/services/${s.id}/image-check`);
      if (r?.status === 'unknown') toast({ title: 'Could not check the base image', body: r.reason, tone: 'warn' });
    } catch (e) {
      toastError(e, 'Check failed');
    } finally {
      setChecking(false);
    }
  };
  const stateful = !!s.backupMethod;
  const update = async (tag: string | null, major = false) => {
    if (tag) {
      const ok = await confirmDialog({
        title: `Rebuild ${s.name} on ${repo}:${tag}?`,
        body: `Sets the build argument ${u?.tagArg} to ${tag} and rebuilds.${major ? ' A new major version can change behaviour — check its release notes first.' : ''}${stateful ? ` It may upgrade ${s.name}’s data in place: Servify backs it up first and only rebuilds if the backup succeeds.` : ''}`,
        confirm: stateful ? 'Back up and rebuild' : 'Rebuild',
      });
      if (!ok) return;
    }
    setUpdating(tag ?? 'same');
    try {
      await api.post(`/services/${s.id}/update-image`, tag ? { tag } : {});
      toast({ title: tag ? `Rebuilding ${s.name} on ${repo}:${tag}` : `Pulling ${ref} and rebuilding ${s.name}`, tone: 'build' });
    } catch (e) {
      toastError(e, 'Update failed');
    } finally {
      setUpdating(null);
    }
  };
  const tags = [u?.newerTag, u?.newerMajor].filter(Boolean) as string[];
  // Follows "Base image <ref>".
  const status = !u
    ? ' · not checked yet.'
    : tags.length
      ? ` → ${tags.join(', ')} available${u.status === 'changed' ? '; a newer image was also published under the same tag' : ''}.`
      : u.status === 'changed'
        ? ': a newer image was published under the same tag.'
        : u.status === 'unknown'
          ? ` · can't tell: ${u.reason ?? 'unknown'}.`
          : ' · up to date.';
  const pending = !!u && (u.status === 'changed' || tags.length > 0);
  return (
    <div className="image-updates">
      <div className="row" style={{ gap: 8 }}>
        <Icon name={pending ? 'arrowUp' : u?.status === 'current' ? 'check' : 'refresh'} size={13} />
        <span className="grow">
          <span className="faint">Base image </span>
          <span className="mono">{ref}</span>
          {status}
          {u && <span className="faint"> Checked {timeAgo(u.checkedAt)}.</span>}
        </span>
        <Button size="sm" variant="ghost" icon="refresh" loading={checking} onClick={() => void check()}>
          Check now
        </Button>
      </div>
      {pending && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {u!.status === 'changed' && (
            <Button size="sm" variant="primary" icon="download" loading={updating === 'same'} onClick={() => void update(null)}>
              Pull {ref.replace(/^.*\//, '')} and rebuild
            </Button>
          )}
          {u!.tagArg && u!.newerTag && (
            <Button size="sm" variant={u!.status === 'changed' ? 'secondary' : 'primary'} loading={updating === u!.newerTag} onClick={() => void update(u!.newerTag!)}>
              Rebuild on {u!.newerTag}
            </Button>
          )}
          {u!.tagArg && u!.newerMajor && (
            <Button size="sm" variant="ghost" loading={updating === u!.newerMajor} onClick={() => void update(u!.newerMajor!, true)}>
              {u!.newerMajor} (new major)
            </Button>
          )}
          {!u!.tagArg && tags.length > 0 && <span className="faint" style={{ fontSize: 12 }}>The tag is written in the Dockerfile: change it there to switch.</span>}
        </div>
      )}
    </div>
  );
}

function DeployHook({ serviceId }: { serviceId: string }) {
  const [path, setPath] = useState<string | null>(null);
  const system = useStore((st) => st.system);
  useEffect(() => {
    api.get<{ path: string }>(`/services/${serviceId}/deploy-hook`).then((r) => setPath(r.path)).catch(() => setPath(null));
  }, [serviceId]);
  if (!path) return null;
  const url = `http://<your-host>:${system?.proxy.port ?? 8080}${path}`;
  return (
    <Field label="Deploy hook" hint="POST to this URL from CI to deploy. Served by the router, so it works wherever your apps are reachable.">
      <div className="row" style={{ gap: 6 }}>
        <input className="input mono" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
        <CopyButton text={url.replace('<your-host>', 'localhost')} label="Copy" />
      </div>
    </Field>
  );
}

function minutes(sec: number) {
  return sec % 60 === 0 && sec >= 120 ? `${sec / 60} min` : `${sec} s`;
}

/** Restart hung replicas: running, but failing the health check for a sustained time. */
function AutoRestartRow({ s }: { s: ServiceView }) {
  const a = s.autoRestart!;
  if (a.unavailable) {
    return (
      <div className="faint" style={{ fontSize: 12, lineHeight: 1.5, marginTop: 10 }}>
        Hung replicas aren’t restarted automatically: {a.unavailable}.
      </div>
    );
  }
  return (
    <>
      <div className="setting-row" style={{ marginTop: 10 }}>
        <div className="grow">
          <div className="title">Restart hung replicas</div>
          <div className="desc">
            {a.enabled
              ? `A replica that keeps running but fails its health check for ${minutes(a.afterSec)} (after its startup grace) is restarted — at most ${a.maxRestarts} times in ${minutes(a.windowSec)}, with growing gaps. Then Servify stops and notifies you.`
              : 'Off: a hung replica is only taken out of rotation.'}
            {!a.explicit && ' (Default.)'}
            {a.restarts > 0 && ` Restarted ${a.restarts}× recently${a.lastRestartAt ? `, last at ${new Date(a.lastRestartAt).toLocaleTimeString()}` : ''}.`}
          </div>
        </div>
        {a.enabled && (
          <div style={{ width: 96 }} title="Seconds of failed health checks before a restart">
            <CommitInput mono value={String(a.afterSec)} onCommit={(v) => void patch(id(s), { healthcheck: { restartAfterSec: Math.max(10, Math.round(Number(v))) || null } })} />
          </div>
        )}
        <Switch checked={a.enabled} onChange={(v) => void patch(id(s), { healthcheck: { autoRestart: v } })} />
      </div>
      {a.attention && (
        <div className="callout">
          <Icon name="alert" size={14} />
          <span>{a.attention}</span>
        </div>
      )}
    </>
  );
}

/** Router access control: who may connect (IP lists), basic auth and a rate limit. Applies immediately. */
type Maint = { on: boolean; title?: string | null; message?: string | null; startsAt?: number | null; until?: number | null; allow?: string[]; duringDeploys?: boolean };
const toLocal = (t?: number | null) => {
  if (!t) return '';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocal = (v: string) => (v ? new Date(v).getTime() : null);

/** "We'll be right back" page on the service's domains, now or in a planned window. */
function MaintenanceSettings({ service: s }: { service: ServiceView }) {
  const m: Maint = ((s as unknown as { maintenance?: Maint | null }).maintenance ?? { on: false }) as Maint;
  const active = !!(s as unknown as { maintenanceActive?: boolean }).maintenanceActive;
  const save = (next: Partial<Maint>) => patch(s.id, { maintenance: { ...m, ...next } });
  const ended = m.on && !!m.until && m.until <= Date.now();
  const planned = m.on && !!m.startsAt && m.startsAt > Date.now();
  return (
    <>
      <div className="setting-row">
        <div className="grow">
          <div className="title">
            Maintenance page {active && <Badge tone="warn">showing now</Badge>} {planned && <Badge tone="idle">planned</Badge>} {ended && <Badge tone="idle">ended</Badge>}
          </div>
          <div className="desc">Visitors get a “we’ll be right back” page (HTTP 503 with Retry-After) instead of the app. Takes effect at once; your allowed addresses still reach the app.</div>
        </div>
        <Switch checked={m.on} onChange={(v) => void save({ on: v })} label="Maintenance page" />
      </div>
      <div className="ns-grid">
        <Field label="Title">
          <CommitInput value={m.title ?? ''} placeholder="We’ll be right back" onCommit={(v) => void save({ title: v || null })} />
        </Field>
        <Field label="Still reach the app" hint="Addresses or CIDRs, comma-separated; “private” = your own network.">
          <CommitInput mono value={(m.allow ?? []).join(', ')} placeholder="private, 203.0.113.4" onCommit={(v) => void save({ allow: v.split(',').map((x) => x.trim()).filter(Boolean) })} />
        </Field>
      </div>
      <Field label="Message">
        <CommitInput value={m.message ?? ''} placeholder={`${s.name} is down for maintenance. Please check back soon.`} onCommit={(v) => void save({ message: v || null })} />
      </Field>
      <div className="ns-grid">
        <Field label="Starts (optional)" hint="Planned work: the page goes up by itself.">
          <input className="input" type="datetime-local" value={toLocal(m.startsAt)} onChange={(e) => void save({ startsAt: fromLocal(e.target.value) })} />
        </Field>
        <Field label="Until (optional)" hint="The page goes away by itself, and says when you’ll be back.">
          <input className="input" type="datetime-local" value={toLocal(m.until)} onChange={(e) => void save({ until: fromLocal(e.target.value) })} />
        </Field>
      </div>
      <div className="setting-row">
        <div className="grow">
          <div className="title">Also while a deploy has it down</div>
          <div className="desc">Show this page instead of Servify’s “starting” page when a deploy stops the old version first (services with volumes or published ports).</div>
        </div>
        <Switch checked={!!m.duringDeploys} onChange={(v) => void save({ duringDeploys: v })} label="Maintenance page during deploys" />
      </div>
    </>
  );
}

function AccessControl({ service: s }: { service: ServiceView }) {
  const a = s.access ?? { allow: [], deny: [], basicAuth: null, rateLimit: null };
  const http = s.protocol === 'http';
  const privateOnly = a.allow.length === 1 && a.allow[0] === 'private';
  const derived = !a.allow.length ? 'anyone' : privateOnly ? 'private' : 'list';
  const [mode, setMode] = useState<'anyone' | 'private' | 'list'>(derived);
  useEffect(() => setMode(derived), [derived]);
  const [authOn, setAuthOn] = useState(!!a.basicAuth);
  const [user, setUser] = useState(a.basicAuth?.username ?? '');
  const [pw, setPw] = useState('');
  useEffect(() => {
    setAuthOn(!!a.basicAuth);
    setUser(a.basicAuth?.username ?? '');
    setPw('');
  }, [a.basicAuth?.username, a.basicAuth?.setAt, !!a.basicAuth]);
  const save = (access: Record<string, unknown>) => patch(s.id, { access });
  const saveAuth = async () => {
    if (await save({ basicAuth: { username: user.trim(), ...(pw ? { password: pw } : {}) } })) setPw('');
  };
  const rate = a.rateLimit;
  return (
    <>
      {(s.accessWarnings ?? []).map((w) => (
        <div key={w} className="callout callout-warn">
          <Icon name="alert" size={15} />
          <div className="grow">{w}</div>
        </div>
      ))}
      <div className="setting-row">
        <div className="grow">
          <div className="title">Who can connect</div>
          <div className="desc">
            {mode === 'private'
              ? 'Private networks only: your LAN (10/8, 172.16/12, 192.168/16), this machine, IPv6 ULA and link-local, and Tailscale (100.64/10). Everyone else gets a 403.'
              : mode === 'list'
                ? 'Only the addresses and networks below (IPv4 or IPv6, one per line). Everyone else gets a 403.'
                : 'Anyone who can reach the router.'}
            {!http && s.protocol === 'tcp' ? ' Checked when a connection opens on the TCP proxy port.' : ''}
          </div>
        </div>
        <Segmented
          size="sm"
          value={mode}
          onChange={(v) => {
            setMode(v);
            if (v === 'anyone') void save({ allow: [] });
            if (v === 'private') void save({ allow: ['private'] });
          }}
          options={[
            { value: 'anyone', label: 'Anyone' },
            { value: 'private', label: 'Private networks' },
            { value: 'list', label: 'Chosen' },
          ]}
        />
      </div>
      {mode === 'list' && <CommitLines value={privateOnly ? [] : a.allow} placeholder={'192.168.1.0/24\n2001:db8::/32\nprivate'} onCommit={(v) => void save({ allow: v })} />}
      <Field label="Blocked addresses" hint="Refused first, whatever the list above says. One address or CIDR per line.">
        <CommitLines value={a.deny} placeholder="203.0.113.0/24" onCommit={(v) => void save({ deny: v })} />
      </Field>
      {http && (
        <>
          <div className="setting-row">
            <div className="grow">
              <div className="title">Password protection</div>
              <div className="desc">HTTP basic auth in front of the whole site. The password is stored hashed; repeated wrong guesses from one address are slowed down.</div>
            </div>
            <Switch
              checked={authOn}
              onChange={(v) => {
                setAuthOn(v);
                if (!v && a.basicAuth) void save({ basicAuth: null });
              }}
            />
          </div>
          {authOn && (
            <div className="col" style={{ gap: 10 }}>
              <div className="ns-grid">
                <Field label="User name">
                  <input className="input mono" value={user} autoComplete="off" onChange={(e) => setUser(e.target.value)} spellCheck={false} />
                </Field>
                <Field label={a.basicAuth ? 'New password' : 'Password'} hint={a.basicAuth ? 'Empty keeps the current one.' : 'At least 8 characters.'}>
                  <input className="input mono" type="password" autoComplete="new-password" value={pw} placeholder={a.basicAuth ? '••••••••' : ''} onChange={(e) => setPw(e.target.value)} />
                </Field>
              </div>
              <div className="row">
                <div className="spacer" />
                <Button size="sm" variant="primary" disabled={!user.trim() || (!a.basicAuth && pw.length < 8) || (!!a.basicAuth && !pw && user.trim() === a.basicAuth.username)} onClick={() => void saveAuth()}>
                  {a.basicAuth ? 'Save' : 'Turn on'}
                </Button>
              </div>
              {a.basicAuth && (
                <Field label="Paths without a password" hint="Path prefixes that skip the password, e.g. /api/webhooks. IP lists and the rate limit still apply.">
                  <CommitLines value={a.basicAuth.exemptPaths} placeholder="/api/public" onCommit={(v) => void save({ basicAuth: { username: a.basicAuth!.username, exemptPaths: v } })} />
                </Field>
              )}
            </div>
          )}
          <div className="setting-row">
            <div className="grow">
              <div className="title">Rate limit</div>
              <div className="desc">{rate ? `At most ${rate.requests} requests per ${rate.perSeconds} s from one address (bursts allowed, refilled evenly); beyond that a 429 with Retry-After.` : 'Limit how fast one address can send requests.'}</div>
            </div>
            {rate && (
              <>
                <div style={{ width: 84 }} title="Requests">
                  <CommitInput mono value={String(rate.requests)} onCommit={(v) => void save({ rateLimit: { ...rate, requests: Math.max(1, Math.round(Number(v)) || 1) } })} />
                </div>
                <span className="faint" style={{ fontSize: 12 }}>
                  per
                </span>
                <div style={{ width: 72 }} title="Seconds">
                  <CommitInput mono value={String(rate.perSeconds)} onCommit={(v) => void save({ rateLimit: { ...rate, perSeconds: Math.max(1, Math.round(Number(v)) || 1) } })} />
                </div>
                <span className="faint" style={{ fontSize: 12 }}>
                  s
                </span>
              </>
            )}
            <Switch checked={!!rate} onChange={(v) => void save({ rateLimit: v ? { requests: 120, perSeconds: 60 } : null })} />
          </div>
          <div className="setting-row">
            <div className="grow">
              <div className="title">Block hidden files</div>
              <div className="desc">Scanners try addresses like /.env, /.git/config and backup.sql thousands of times a day. Servify answers those with a 404 itself so they never reach the app. /.well-known/ always gets through. Turn this off only if the app really serves such files.</div>
            </div>
            <Switch checked={!s.serveHiddenFiles} onChange={(v) => void patch(s.id, { serveHiddenFiles: !v })} />
          </div>
        </>
      )}
      <div className="faint" style={{ fontSize: 12 }}>
        Visitors are told apart by address: behind another reverse proxy, list it in <span className="mono">SERVIFY_TRUSTED_PROXIES</span> so Servify reads the real address from X-Forwarded-For.
      </div>
    </>
  );
}

export function SettingsTab({ service: s }: { service: ServiceView }) {
  const proxyPort = useStore((st) => st.current?.proxyPort ?? 8080);
  const project = useStore((st) => st.current?.project);
  const [domainDraft, setDomainDraft] = useState('');
  const id = s.id;
  const src = s.source;
  const ext = src.type === 'external' || src.type === 'redirect';
  const root = useRef<HTMLDivElement>(null);
  // A link to one section (…/settings#sleep) opens it and scrolls there.
  useEffect(() => {
    const go = () => {
      const want = window.location.hash.slice(1);
      const el = want ? root.current?.querySelector<HTMLElement>(`[data-section="${CSS.escape(want)}"]`) : null;
      if (!el) return !want;
      setOpen([want], true);
      // Twice: sections above may still grow while their data loads.
      for (const ms of [150, 700]) setTimeout(() => scrollPanelTo(el), ms);
      return true;
    };
    // The panel may still be settling right after a page load: try for a moment.
    let tries = 0;
    const t = setInterval(() => (go() || ++tries > 20) && clearInterval(t), 100);
    window.addEventListener('hashchange', go);
    return () => {
      clearInterval(t);
      window.removeEventListener('hashchange', go);
    };
  }, [s.id]);

  return (
    <div className="settings" ref={root}>
      <SettingsNav root={root} groups={ext ? GROUPS.filter((g) => g.id !== 'storage') : GROUPS} />
      <SettingsGroup id="general" label="General" />
      <Section id="general" title="General" icon="edit" summary={s.name}>
        <Field label="Name">
          <CommitInput value={s.name} onCommit={(v) => void patch(id, { name: v })} />
        </Field>
      </Section>
      {src.type === 'external' && (
        <Section id="address" title="Address" icon="external" desc="A route: the router sends its traffic to another machine. Nothing runs here." summary={src.url}>
          <ExternalAddress service={s} />
        </Section>
      )}
      {src.type === 'redirect' && (
        <Section id="redirect" title="Redirect" icon="arrowUpRight" desc="Its domains answer with a redirect. Nothing runs here." summary={`→ ${src.to}`}>
          <RedirectSettings service={s} />
        </Section>
      )}
      {!ext && (
      <Section id="source" title="Source" icon={src.type === 'git' ? 'github' : src.type === 'local' || src.type === 'upload' ? 'folder' : 'box'} desc="Where it comes from, how it's built and how it starts. Changes apply on the next deploy." summary={sourceSummary(s)}>
        <Segmented
          value={src.type}
          onChange={(t) => {
            if (t === src.type) return;
            if (t === 'image') void patch(id, { image: 'nginx:alpine' });
            if (t === 'git') void patch(id, { repo: 'https://github.com/owner/repo' });
            if (t === 'local') void patch(id, { path: '/path/to/project' });
          }}
          options={[
            { value: 'image', label: 'Image' },
            { value: 'git', label: 'Git' },
            { value: 'local', label: 'Local folder' },
          ]}
        />
        {src.type === 'image' && (
          <Field label="Image">
            <CommitInput mono value={src.image} onCommit={(v) => void patch(id, { image: v })} />
          </Field>
        )}
        {src.type === 'image' && <ImageUpdates service={s} />}
        {src.type === 'upload' && (
          <div className="image-updates">
            <div className="row" style={{ gap: 8 }}>
              <Icon name="upload" size={13} />
              <span className="grow">
                {src.uploadedAt ? (
                  <>
                    Uploaded {timeAgo(src.uploadedAt)}
                    {src.label ? <> from <span className="mono">{src.label}</span></> : null} · {src.files.toLocaleString()} files, {bytes(src.bytes)}
                  </>
                ) : (
                  'Waiting for the first upload.'
                )}
              </span>
            </div>
            <div className="faint" style={{ fontSize: 12 }}>
              Deploy from your project folder with <span className="mono">servify up</span>. Redeploys build the latest upload again.
            </div>
            <div className="row" style={{ gap: 6 }}>
              <input className="input mono" readOnly value={`servify link ${project?.slug ?? ''} ${s.slug ?? s.name} && servify up`} onFocus={(e) => e.currentTarget.select()} />
              <CopyButton text={`servify link ${project?.slug ?? ''} ${s.slug ?? s.name} && servify up`} label="Copy" />
            </div>
          </div>
        )}
        {src.type === 'git' && (
          <>
            <Field label="Repository">
              <CommitInput mono value={src.repo} onCommit={(v) => void patch(id, { repo: v })} />
            </Field>
            <div className="ns-grid">
              <Field label="Branch">
                <CommitInput mono value={src.branch ?? ''} placeholder="default" onCommit={(v) => void patch(id, { branch: v })} />
              </Field>
              <Field label="Root directory">
                <CommitInput mono value={src.rootDir ?? ''} placeholder="/" onCommit={(v) => void patch(id, { rootDir: v })} />
              </Field>
              <Field label="Dockerfile">
                <CommitInput mono value={src.dockerfile ?? ''} placeholder="auto" onCommit={(v) => void patch(id, { dockerfile: v })} />
              </Field>
              <Field label="Access token">
                <CommitInput mono type="password" value={src.token ?? ''} placeholder="for private repos and commit statuses" onCommit={(v) => void patch(id, { token: v })} />
              </Field>
            </div>
            <div className="setting-row">
              <div className="grow">
                <div className="title">Auto-deploy on push</div>
                <div className="desc">
                  Instant with a git webhook (<button className="link" onClick={() => navigate('/settings/webhooks')}>set one up</button>); otherwise checked every minute.
                </div>
              </div>
              <Switch checked={s.autoDeploy} onChange={(v) => void patch(id, { autoDeploy: v })} />
            </div>
          </>
        )}
        <DeployHook serviceId={s.id} />
        {src.type === 'image' && !src.image.includes('@') && (
          <div className="setting-row">
            <div className="grow">
              <div className="title">Pull before every deploy</div>
              <div className="desc">
                Every deploy, including the deploy hook, pulls {src.image} again, so CI can push the tag and call the hook. A failed pull fails the deploy. <span className="mono">:latest</span> is always pulled. Private registry? Add a{' '}
                <button className="link" onClick={() => navigate('/settings/registries')}>
                  registry login
                </button>
                .
              </div>
            </div>
            <Switch checked={!!s.pullOnDeploy || /:latest$/.test(src.image) || !/:[^/]+$/.test(src.image)} disabled={/:latest$/.test(src.image) || !/:[^/]+$/.test(src.image)} onChange={(v) => void patch(id, { pullOnDeploy: v })} />
          </div>
        )}
        {src.type === 'local' && (
          <div className="ns-grid">
            <Field label="Path">
              <CommitInput mono value={src.path} onCommit={(v) => void patch(id, { path: v })} />
            </Field>
            <Field label="Dockerfile">
              <CommitInput mono value={src.dockerfile ?? ''} placeholder="auto" onCommit={(v) => void patch(id, { path: src.path, dockerfile: v })} />
            </Field>
          </div>
        )}
        {src.type !== 'image' && (
          <Field label="Build command" hint="Overrides the detected build step (zero-config builds only)">
            <CommitInput mono value={s.buildCommand ?? ''} placeholder="auto" onCommit={(v) => void patch(id, { buildCommand: v || null })} />
          </Field>
        )}
        {src.type !== 'image' && (
          <div className="ns-grid">
            <Field label="Build target" hint="Multi-stage Dockerfile stage to build (--target)">
              <CommitInput mono value={s.buildTarget ?? ''} placeholder="last stage" onCommit={(v) => void patch(id, { buildTarget: v || null })} />
            </Field>
            <Field label="Build arguments" hint="KEY=value per line (--build-arg); ${VAR} uses this service's variables. Kept in the image's history — no secrets.">
              <CommitKeyValues value={s.buildArgs} placeholder={'NODE_ENV=production\nVITE_API_BASE=${API_URL}'} onCommit={(v) => void patch(id, { buildArgs: v })} />
            </Field>
          </div>
        )}
        {src.type !== 'image' && <BaseImageUpdates service={s} />}
        {src.type === 'git' && (
          <Field label="Watch paths" hint="Deploy on push only when files matching these globs change — one per line, ! excludes (e.g. apps/web/**, !**/*.md). Empty: every push deploys.">
            <CommitLines value={s.watchPaths ?? []} placeholder={'apps/web/**\npackages/shared/**\n!**/*.md'} onCommit={(v) => void patch(id, { watchPaths: v.length ? v : null })} />
          </Field>
        )}
        <Field label="Pre-deploy command" hint="Runs once per new deploy in a one-off container from the new image — e.g. migrations. If it fails, the deploy stops and the running version stays.">
          <CommitInput mono value={s.preDeployCommand ?? ''} placeholder="e.g. pnpm prisma migrate deploy" onCommit={(v) => void patch(id, { preDeployCommand: v || null })} />
        </Field>
        <Field label="Start command" hint="Runs via /bin/sh -c, replacing the image's default command">
          <CommitInput mono value={s.startCommand ?? ''} placeholder="image default" onCommit={(v) => void patch(id, { startCommand: v || null })} />
        </Field>
        {(s.cmd?.length || s.entrypoint?.length) && (
          <div className="setting-row">
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="title">Container arguments</div>
              <div className="desc mono truncate">
                {s.entrypoint?.length ? `entrypoint ${JSON.stringify(s.entrypoint)} · ` : ''}
                {s.cmd?.length ? `command ${JSON.stringify(s.cmd)}` : 'image command'}
              </div>
              <div className="desc">{s.startCommand ? 'Ignored while a start command is set.' : 'Overrides only what is listed, like Docker Compose (from an import).'}</div>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void patch(id, { cmd: null, entrypoint: null })}>
              Clear
            </Button>
          </div>
        )}
      </Section>
      )}
      {!ext && (
        <Section id="schedule" title="Schedule" icon="clock" desc="Run it as a cron job: a one-off container on a schedule instead of always-on replicas." summary={s.schedule ? `Cron job · ${s.schedule}` : 'Always running'}>
          <ScheduleField service={s} />
        </Section>
      )}
      {!ext && (
      <Section id="server" title="Server" icon="server" desc="The machine it runs on, and its project." summary={`${s.nodeId ? 'Another server' : 'This machine'}${project ? ` · ${project.name}` : ''}`}>
        <ServiceServer service={s} />
        <ServiceProject service={s} />
      </Section>
      )}
      <SettingsGroup id="networking" label="Networking" />
      <Section id="networking" title="Networking" icon="globe" desc="How traffic reaches it: protocol, port, domains and the TCP proxy." summary={networkSummary(s)}>
        <Segmented<Protocol>
          value={s.protocol}
          onChange={(v) => void patch(id, { protocol: v })}
          options={[
            { value: 'http', label: 'HTTP' },
            { value: 'tcp', label: 'TCP' },
            ...(ext ? [] : [{ value: 'none' as Protocol, label: 'Worker' }]),
          ]}
        />
        {s.protocol !== 'none' && !ext && (
          <Field label="Container port" hint="Auto-detected from EXPOSE when empty. PORT is injected into the container.">
            <CommitInput mono value={s.port ? String(s.port) : ''} placeholder="auto" onCommit={(v) => void patch(id, { port: v ? Number(v) : null })} />
          </Field>
        )}
        {s.protocol === 'http' && (
          <>
            <div className="setting-row">
              <div className="grow">
                <div className="title">Public domain</div>
                <div className="desc mono">
                  {s.slug}.{project?.slug}.localhost:{proxyPort}
                </div>
              </div>
              <Switch checked={s.publicHttp} onChange={(v) => void patch(id, { publicHttp: v })} />
            </div>
            <Field
              label="Custom domains"
              hint={
                <>
                  {s.domainInfo?.some((x) => x.dns) ? <>Servify creates the DNS record in Cloudflare (<button className="link" onClick={() => navigate('/settings/dns')}>Settings → DNS</button>). </> : <>Point the domain's DNS at this machine, or let Servify do it (<button className="link" onClick={() => navigate('/settings/dns')}>Settings → DNS</button>). </>}With HTTPS on (<button className="link" onClick={() => navigate('/settings/https')}>Settings → HTTPS</button>) Servify gets a certificate automatically.
                </>
              }
            >
              <div className="domain-list">
                {s.domains.map((d) => {
                  const info = s.domainInfo?.find((x) => x.domain === d);
                  return (
                  <span key={d} className="chip mono domain-chip" data-tls={info?.tls ?? 'off'}>
                    <Tooltip label={tlsLabel(info)}>
                      <span className="tls-dot" />
                    </Tooltip>
                    <a href={info?.url ?? `http://${d}`} target="_blank" rel="noreferrer">
                      {d}
                    </a>
                    {info?.dns && (
                      <Tooltip label={dnsLabel(info.dns)}>
                        <span className="dns-tag" data-dns={info.dns.state}>
                          DNS
                        </span>
                      </Tooltip>
                    )}
                    <button onClick={() => void patch(id, { domains: s.domains.filter((x) => x !== d) })} aria-label={`Remove ${d}`}>
                      <Icon name="x" size={12} />
                    </button>
                  </span>
                  );
                })}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!domainDraft.trim()) return;
                    void patch(id, { domains: [...s.domains, domainDraft.trim()] }).then((ok) => ok && setDomainDraft(''));
                  }}
                  className="row"
                  style={{ flex: 1, minWidth: 200 }}
                >
                  <input className="input mono" placeholder="app.example.com" value={domainDraft} onChange={(e) => setDomainDraft(e.target.value)} />
                  <Button type="submit" size="sm" icon="plus" disabled={!domainDraft.trim()}>
                    Add
                  </Button>
                </form>
              </div>
            </Field>
          </>
        )}
        {s.protocol !== 'none' && (
          <div className="setting-row">
            <div className="grow">
              <div className="title">TCP proxy</div>
              <div className="desc">{s.publicTcpPort ? `Reachable at localhost:${s.publicTcpPort} — load balanced across replicas` : 'Expose a raw TCP port on this machine (databases, gRPC, …)'}</div>
            </div>
            {s.publicTcpPort && (
              <div style={{ width: 96 }}>
                <CommitInput mono value={String(s.publicTcpPort)} onCommit={(v) => void patch(id, { publicTcpPort: Number(v) || null })} />
              </div>
            )}
            <Switch checked={!!s.publicTcpPort} onChange={(v) => void patch(id, { publicTcpPort: v ? 0 : null })} />
          </div>
        )}
      </Section>
      {!ext && (
      <Section id="ports" title="Published ports" icon="network" desc="Container ports opened straight on the server, TCP or UDP (game servers, voice chat). Anyone who can reach the server can reach them." more="Normally one replica and a short gap on every deploy; turn on “Deploy without downtime” to avoid that for TCP ports." summary={s.ports?.length ? s.ports.map((x) => `${x.host}/${x.protocol}`).join(', ') : 'None'}>
        <PublishedPorts service={s} />
      </Section>
      )}
      {s.protocol !== 'none' && (
        <Section id="access" title="Access control" icon="lock" desc="Who may reach it through the router. Applies immediately." more="That includes its domains over HTTPS and WebSockets." summary={accessSummary(s)} warn={!!s.accessWarnings?.length}>
          <AccessControl service={s} />
        </Section>
      )}
      {s.protocol === 'http' && s.source.type !== 'redirect' && (
        <Section id="maintenance" title="Maintenance" icon="pause" desc="A “we’ll be right back” page on its URL and domains, now or planned." summary={maintenanceSummary(s)} warn={!!s.maintenance?.on}>
          <MaintenanceSettings service={s} />
        </Section>
      )}
      <SettingsGroup id="runtime" label="Runtime" />
      {s.protocol !== 'none' && (
        <Section id="health" title="Health checks" icon="pulse" desc="Replicas only get traffic once healthy." more="Failing replicas are taken out of rotation, and restarted when they stay stuck." summary={`${s.protocol === 'http' && s.healthcheck.path ? s.healthcheck.path : 'TCP connect'} · every ${s.healthcheck.intervalSec} s`}>
          <div className="ns-grid">
            <Field label="HTTP path" hint={s.protocol === 'http' ? 'Empty = TCP connect check' : 'TCP connect check'}>
              <CommitInput mono value={s.healthcheck.path ?? ''} placeholder="/healthz" disabled={s.protocol !== 'http'} onCommit={(v) => void patch(id, { healthcheck: { path: v || null } })} />
            </Field>
            <Field label="Interval (s)">
              <CommitInput mono value={String(s.healthcheck.intervalSec)} onCommit={(v) => void patch(id, { healthcheck: { intervalSec: Number(v) || 5 } })} />
            </Field>
            <Field label="Timeout (s)">
              <CommitInput mono value={String(s.healthcheck.timeoutSec)} onCommit={(v) => void patch(id, { healthcheck: { timeoutSec: Number(v) || 3 } })} />
            </Field>
            <Field label="Startup grace (s)">
              <CommitInput mono value={String(s.healthcheck.graceSec)} onCommit={(v) => void patch(id, { healthcheck: { graceSec: Number(v) || 60 } })} />
            </Field>
          </div>
          {s.autoRestart && <AutoRestartRow s={s} />}
        </Section>
      )}
      {s.protocol !== 'none' && !!s.port && !ext && !s.cluster && !s.schedule && (
        <Section id="sleep" title="Sleep when idle" icon="moon" desc="Stops it after a while without traffic; the next request or connection starts it again." more="The first request waits a few seconds. Requests to its URL and domains count, and so do connections from other services over the private network: while this is on, a small gate answers to the service’s name, counts connections and wakes it." summary={sleepSummary(s)}>
          <div className="setting-row">
            <div className="grow">
              <div className="title">{s.sleepAfterMinutes ? `Sleeps after ${s.sleepAfterMinutes >= 60 ? `${s.sleepAfterMinutes / 60} h` : `${s.sleepAfterMinutes} min`} without traffic` : 'Always on'}</div>
              <div className="desc">
                {sleepBlocked(s) ??
                  (s.protocol === 'http'
                    ? 'Saves memory and CPU for apps that are rarely used.'
                    : 'Saves memory and CPU. Stays awake while any connection is open (an app’s connection pool too), so it sleeps once the apps using it do. Turning it on resets open connections once.')}
              </div>
              {s.sleepState && <SleepStatus st={s.sleepState} />}
            </div>
            <select className="select" style={{ width: 'auto' }} disabled={!!sleepBlocked(s) && !s.sleepAfterMinutes} value={String(s.sleepAfterMinutes ?? 0)} onChange={(e) => void patch(id, { sleepAfterMinutes: Number(e.target.value) || null })} aria-label="Sleep after">
              {[...new Set([0, 5, 10, 15, 30, 60, 120, 360, 1440, s.sleepAfterMinutes ?? 0])].sort((a, b) => a - b).map((m) => (
                <option key={m} value={m}>
                  {m === 0 ? 'Never' : m >= 60 ? `${m / 60} h` : `${m} min`}
                </option>
              ))}
            </select>
          </div>
          {s.protocol === 'http' && !!s.sleepAfterMinutes && (
            <Field label="Visitors that don’t keep it awake" hint="Requests whose user agent contains one of these (one per line, at least 6 characters) don’t keep it awake or wake it, e.g. a status page’s checks. While it sleeps they get a 503 with the header x-servify-asleep: 1.">
              <CommitLines value={s.sleepIgnoreAgents ?? []} placeholder="my-status-page" onCommit={(v) => void patch(id, { sleepIgnoreAgents: v.length ? v : null })} />
            </Field>
          )}
        </Section>
      )}
      {!s.volumes.length && !ext && !s.ports?.length && (
        <Section id="autoscale" title="Autoscaling" icon="scale" desc="Adds replicas under load, removes them when it calms down." summary={s.autoscale.enabled ? `${s.autoscale.min}–${s.autoscale.max} replicas · ${s.autoscale.metric === 'cpu' ? `${s.autoscale.target}% CPU` : `${s.autoscale.target} req/s`}` : 'Off'}>
          <div className="setting-row">
            <div className="grow">
              <div className="title">Enable autoscaling</div>
              <div className="desc">
                Target {s.autoscale.metric === 'cpu' ? `${s.autoscale.target}% CPU` : `${s.autoscale.target} req/s`} per replica, between {s.autoscale.min} and {s.autoscale.max} replicas
              </div>
            </div>
            <Switch checked={s.autoscale.enabled} onChange={(v) => void patch(id, { autoscale: { enabled: v } })} />
          </div>
          {s.autoscale.enabled && (
            <div className="autoscale-grid fade-in">
              <Field label="Metric">
                <Segmented
                  value={s.autoscale.metric}
                  onChange={(v) => void patch(id, { autoscale: { metric: v, target: v === 'cpu' ? 70 : 50 } }, true)}
                  options={[
                    { value: 'rps', label: 'Requests' },
                    { value: 'cpu', label: 'CPU' },
                  ]}
                />
              </Field>
              <Field label={s.autoscale.metric === 'cpu' ? 'Target CPU %' : 'Target req/s'}>
                <CommitInput mono value={String(s.autoscale.target)} onCommit={(v) => void patch(id, { autoscale: { target: Number(v) || 50 } })} />
              </Field>
              <Field label="Min">
                <Stepper value={s.autoscale.min} min={1} max={s.autoscale.max} onChange={(v) => void patch(id, { autoscale: { min: v } }, true)} />
              </Field>
              <Field label="Max">
                <Stepper value={s.autoscale.max} min={s.autoscale.min} max={32} onChange={(v) => void patch(id, { autoscale: { max: v } }, true)} />
              </Field>
            </div>
          )}
        </Section>
      )}
      {!ext && (
      <Section id="resources" title="Resources" icon="cpu" desc="Per-replica limits. Empty = unlimited." summary={resourceSummary(s)}>
        <div className="ns-grid">
          <Field label="CPU cores">
            <CommitInput mono value={s.resources.cpus ? String(s.resources.cpus) : ''} placeholder="unlimited" onCommit={(v) => void patch(id, { resources: { cpus: v ? Number(v) : null } })} />
          </Field>
          <Field label="Memory (MB)">
            <CommitInput mono value={s.resources.memoryMb ? String(s.resources.memoryMb) : ''} placeholder="unlimited" onCommit={(v) => void patch(id, { resources: { memoryMb: v ? Number(v) : null } })} />
          </Field>
        </div>
      </Section>
      )}
      {!ext && <SettingsGroup id="storage" label="Storage" />}
      {!ext && (
      <Section id="volumes" title="Volumes" icon="database" desc="Storage that survives deploys. A service with a volume runs as one replica." more="Volumes belong to the project and can move between services." summary={s.volumes.length ? s.volumes.map((v) => v.hostPath ? v.mountPath : v.name).join(', ') : 'None'}>
        <ServiceVolumes service={s} />
      </Section>
      )}
      {!ext && (
      <Section id="files" title="Files" icon="file" desc="Config files put into every container at a path you choose. Stored encrypted." more="Servify puts them in place before the container starts. Changes apply on the next deploy or restart.">
        <ServiceFiles service={s} />
      </Section>
      )}
      {!ext && s.backupMethod && (
        <Section id="safety" title="Safety backups" icon="archive" desc="Makes sure a recent backup exists before a new image starts on its data." more="That covers a deploy, rollback or automatic update that may migrate the data, and deleting its volumes." summary={safetySummary(s)}>
          <SafetyBackups service={s} />
        </Section>
      )}
      <SettingsGroup id="advanced" label="Advanced" />
      {!ext && (
      <Section id="security" title="Security" icon="shield" desc="Limit what the app may do inside its container." more="So a bug or break-in in it can do less harm. Changes apply on the next deploy; if the app then fails to start, the running version stays." summary={hardeningSummary(s)}>
        <ServiceHardening service={s} />
      </Section>
      )}
      <Section id="danger" title="Danger zone" icon="alert" summary={s.stopped ? 'Stopped' : 'Stop or delete this service'}>
        <div className="setting-row">
          <div className="grow">
            <div className="title">{s.stopped ? 'Start service' : 'Stop service'}</div>
            <div className="desc">{s.stopped ? 'Bring replicas back online with the last deployment.' : 'Remove all replicas but keep configuration, images and volumes.'}</div>
          </div>
          {s.stopped ? (
            <Button icon="play" onClick={() => void start(s)}>
              Start
            </Button>
          ) : (
            <Button icon="stop" onClick={() => void stop(s)}>
              Stop
            </Button>
          )}
        </div>
        <div className="setting-row">
          <div className="grow">
            <div className="title">Delete service</div>
            <div className="desc">Permanently remove the service, its images{s.volumes.some((m) => !m.borrowed && !m.hostPath) ? ' and volume data' : ''}.</div>
          </div>
          <Button variant="danger" icon="trash" onClick={() => void remove(s)}>
            Delete
          </Button>
        </div>
      </Section>
    </div>
  );
}

/** Why the dashboard can't offer sleeping for this service (the server says the same when asked). */
function sleepBlocked(s: { ports?: { protocol: string }[] | null; portHandoff?: boolean | null }): string | null {
  if (s.ports?.some((p) => p.protocol === 'udp')) return 'Can’t sleep: it publishes UDP ports on the server, and UDP traffic can’t wake it.';
  if (s.ports?.length && !s.portHandoff) return 'Can’t sleep yet: its published ports bypass Servify. Turn on “Deploy without downtime” under Published ports so they can wake it.';
  return null;
}

const hm = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Live: asleep for how long, when it will sleep, or what keeps it awake; plus its last wake-up and missed sleep. */
function SleepStatus({ st }: { st: NonNullable<ServiceView['sleepState']> }) {
  const now = useNow(15_000);
  const line =
    st.state === 'asleep'
      ? st.asleepSince
        ? `Asleep for ${spanWords(now - st.asleepSince)} (since ${hm(st.asleepSince)}). The next request or connection wakes it.`
        : 'Asleep. The next request or connection wakes it.'
      : st.state === 'waking'
        ? 'Waking up: the first connection waits until it is ready.'
        : st.state === 'falling-asleep'
          ? 'Going to sleep: new connections wait and wake it right back up.'
          : st.sleepsAt
            ? `Awake, no traffic for ${spanWords(now - (st.idleSince ?? now))}: sleeps ${st.sleepsAt - now > 60_000 ? `in ${spanWords(st.sleepsAt - now)}` : 'within a minute'}.`
            : `Awake, and stays up for now: ${st.heldBy ?? 'in use'}.`;
  const recentMiss = st.lastMiss && now - st.lastMiss.at < 6 * 3600_000 ? st.lastMiss : null;
  return (
    <div className="sleep-status" data-tone={st.state === 'asleep' ? 'sleep' : st.state === 'awake' && !st.sleepsAt ? 'idle' : 'sleep'}>
      <div className="row" style={{ gap: 6 }}>
        <Icon name="moon" size={12} />
        <span>{line}</span>
      </div>
      {st.lastWake && (
        <div className="faint">
          Last woke up at {hm(st.lastWake.at)} ({timeAgo(st.lastWake.at, now)}) for {st.lastWake.why}.
        </div>
      )}
      {recentMiss && (
        <div className="sleep-miss">
          At {hm(recentMiss.at)} it was due to sleep but stayed up: {recentMiss.why}. It tries again after another quiet period.
        </div>
      )}
    </div>
  );
}
