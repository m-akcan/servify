/**
 * Error-spike alerts in the dashboard: the instance settings card, a service's alert state + history + own lines
 * (Metrics tab), and the alerts strip on the traffic board. Server side: spikes.ts / spikerules.ts.
 */
import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { navigate } from '../lib/router.ts';
import { timeAgo } from '../lib/format.ts';
import type { ServiceView } from '../lib/types.ts';
import { Button, Switch, Field, Badge, toast, toastError } from './ui.tsx';
import { Icon } from './Icon.tsx';

export type SpikeKind = 'errors' | 'client' | 'slow' | 'down';
type Figures = { n: number; of: number; rate: number; p95?: number; paths?: { path: string; n: number }[] };
export type SpikeView = {
  id: string;
  serviceId: string;
  projectId: string;
  service: string;
  kind: SpikeKind;
  startedAt: number;
  endedAt: number | null;
  active: boolean;
  title: string;
  message: string;
  endMessage?: string;
  peak: Figures;
  notified: boolean;
  quiet?: string;
  closeReason?: 'recovered' | 'idle' | 'superseded' | 'off';
  path: string;
};
export type TrafficAlertSettings = { enabled: boolean; errorPct: number; minRequests: number; clientErrors: boolean; slowMs: number; recoverMinutes: number; maxPerHour: number };
type Override = { muted?: boolean; errorPct?: number; minRequests?: number; clientErrors?: boolean; slowMs?: number };
type ServiceAlerts = {
  settings: TrafficAlertSettings & { muted: boolean };
  override: Override | null;
  usual: { rate5: number | null; rateH4: number | null; p95: number | null };
  lines: { errors: number; client: number | null; slowMs: number | null };
  active: SpikeView[];
  spikes: SpikeView[];
  accessLog: boolean;
};

export const KIND_LABEL: Record<SpikeKind, string> = { errors: 'Server errors', client: 'Errors for visitors', slow: 'Slow', down: 'Unreachable' };
const pct = (r: number) => {
  const p = r * 100;
  return p >= 10 ? `${Math.round(p)}%` : p >= 1 ? `${p.toFixed(1).replace(/\.0$/, '')}%` : p > 0 ? `${p < 0.1 ? '<0.1' : p.toFixed(1)}%` : '0%';
};
const ms = (v: number) => (v >= 10_000 ? `${Math.round(v / 1000)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const hm = (ts: number) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const lasted = (a: number, b: number) => {
  const m = Math.max(1, Math.round((b - a) / 60_000));
  return m < 90 ? `${m} min` : `${Math.round(m / 6) / 10} h`;
};
const peakOf = (s: SpikeView) => (s.kind === 'slow' ? `p95 up to ${ms(s.peak.p95 ?? 0)}` : s.kind === 'down' ? `${s.peak.n} requests failed` : `peak ${pct(s.peak.rate)} (${s.peak.n} of ${s.peak.of})`);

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

// ───────────────────────────── lists ─────────────────────────────

function SpikeRow({ s, showService }: { s: SpikeView; showService?: boolean }) {
  const end = s.endedAt;
  return (
    <button className="spike-row" onClick={() => showService && navigate(s.path)} disabled={!showService} title={s.endMessage ? `${s.message}\n\n${s.endMessage}` : s.message}>
      <span className="tls-dot" data-tls={s.active ? 'failed' : 'issued'} />
      <span className="spike-row-main">
        <span className="spike-row-title truncate">
          {showService && <b>{s.service} · </b>}
          {KIND_LABEL[s.kind]}
          <span className="faint"> — {peakOf(s)}</span>
        </span>
        <span className="faint spike-row-meta truncate">
          {s.active ? `since ${hm(s.startedAt)} (${lasted(s.startedAt, Date.now())})` : `${hm(s.startedAt)} · lasted ${lasted(s.startedAt, end!)}`}
          {s.closeReason === 'idle' ? ' · traffic stopped' : s.closeReason === 'superseded' ? ' · part of an outage' : ''}
          {!s.notified && s.quiet ? ` · not sent: ${s.quiet}` : ''}
        </span>
      </span>
      {s.active && <Badge tone="err">Now</Badge>}
    </button>
  );
}

function ActiveCallout({ s, link }: { s: SpikeView; link?: boolean }) {
  return (
    <div className="callout callout-err spike-callout" role="status">
      <Icon name="pulse" size={15} />
      <div className="grow">
        <b>{s.title}</b>
        <div>{s.message}</div>
        <div className="faint" style={{ fontSize: 11.5 }}>
          Since {hm(s.startedAt)} · {s.notified ? 'notified' : `not sent${s.quiet ? `: ${s.quiet}` : ''}`}
        </div>
      </div>
      {link && (
        <Button size="sm" variant="ghost" onClick={() => navigate(s.path)}>
          Open
        </Button>
      )}
    </div>
  );
}

// ───────────────────────────── the traffic board ─────────────────────────────

/** Alerts going on now, and the spikes of the last 7 days (collapsed), above the board. */
export function TrafficSpikesStrip() {
  const since = useState(() => Date.now() - 7 * 86400_000)[0];
  const [data] = usePoll<{ spikes: SpikeView[] }>(`/traffic/spikes?since=${since}&limit=100`, 15_000);
  const [open, setOpen] = useState(false);
  const spikes = data?.spikes ?? [];
  const active = spikes.filter((s) => s.active);
  const past = spikes.filter((s) => !s.active);
  if (!spikes.length) return null;
  return (
    <div className="spike-strip rise-in">
      {active.map((s) => (
        <ActiveCallout key={s.id} s={s} link />
      ))}
      {past.length > 0 && (
        <section className="card spike-past">
          <button className="spike-past-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            <Icon name="history" size={14} />
            <span className="grow">
              {past.length} past spike{past.length === 1 ? '' : 's'} in the last 7 days
              <span className="faint"> · last {timeAgo(past[0].startedAt)}</span>
            </span>
            <Icon name={open ? 'minus' : 'plus'} size={13} />
          </button>
          {open && (
            <div className="spike-list">
              {past.map((s) => (
                <SpikeRow key={s.id} s={s} showService />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// ───────────────────────────── a service ─────────────────────────────

/** A service's spikes (active and past), polled for the Metrics tab and its chart markers. */
export function useServiceAlerts(serviceId: string): [ServiceAlerts | null, () => void] {
  return usePoll<ServiceAlerts>(`/services/${serviceId}/traffic-alerts`, 15_000);
}

const numOrNull = (v: string) => (v.trim() === '' ? null : Number(v));

export function ServiceTrafficAlerts({ service: s, data, reload }: { service: ServiceView; data: ServiceAlerts | null; reload: () => void }) {
  const o = data?.override ?? {};
  const init = () => ({ errorPct: o.errorPct?.toString() ?? '', minRequests: o.minRequests?.toString() ?? '', slowMs: o.slowMs?.toString() ?? '', clientErrors: o.clientErrors === undefined ? '' : o.clientErrors ? 'on' : 'off' });
  const [draft, setDraft] = useState(init);
  const [editing, setEditing] = useState(false);
  const key = JSON.stringify(data?.override ?? null);
  useEffect(() => setDraft(init()), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return null;
  const g = data.settings;
  const save = async (body: Record<string, unknown>, msg: string) => {
    try {
      await api.patch(`/services/${s.id}`, { trafficAlerts: body });
      toast({ title: msg, tone: 'ok', duration: 1800 });
      reload();
    } catch (e) {
      toastError(e, 'Could not save');
    }
  };
  const off = !g.enabled || g.muted;
  const lines = [
    `server errors at ${pct(data.lines.errors)}${data.usual.rate5 != null ? ` (usually ${pct(data.usual.rate5)})` : ''}`,
    data.lines.client != null ? `visitor 4xx at ${pct(data.lines.client)}${data.usual.rateH4 != null ? ` (usually ${pct(data.usual.rateH4)})` : ''}` : null,
    !g.slowMs ? 'no slow alerts' : data.lines.slowMs != null ? `slow above ${ms(data.lines.slowMs)} p95${data.usual.p95 != null ? ` (usually ${ms(data.usual.p95)})` : ''}` : `slow alerts once it has a few hours of history`,
  ].filter(Boolean);
  const input = (k: 'errorPct' | 'minRequests' | 'slowMs', label: string, unit: string, def: number, hint?: string) => (
    <Field label={label} hint={hint}>
      <div className="row" style={{ gap: 6 }}>
        <input className="input mono" type="number" min={0} style={{ width: 90 }} placeholder={String(def)} value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
        <span className="faint">{unit}</span>
      </div>
    </Field>
  );
  return (
    <section className="card chart-card spike-card">
      <div className="chart-head">
        <span className="h3">Traffic alerts</span>
        <div className="spacer" />
        {g.enabled ? (
          <Switch checked={!g.muted} onChange={(v) => void save({ muted: !v }, v ? 'Traffic alerts on for this service' : 'Traffic alerts muted for this service')} label="Traffic alerts for this service" />
        ) : (
          <span className="faint" style={{ fontSize: 12 }}>
            Off for every service ·{' '}
            <button className="link" onClick={() => navigate('/settings/notifications')}>
              Settings
            </button>
          </span>
        )}
      </div>
      {data.active.map((a) => (
        <ActiveCallout key={a.id} s={a} />
      ))}
      <div className="faint spike-lines">
        {off ? (g.enabled ? 'Muted: no alerts and no spike history for this service.' : 'Error-spike alerts are off in Settings → Notifications.') : <>Alerts on {lines.join(' · ')}, from {g.minRequests} requests in 5 minutes. Bots don’t count for visitor errors.</>}
        {!data.accessLog && ' The access log is off for this service: alerts work, but can’t name the paths.'}{' '}
        {!off && (
          <button className="link" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Close' : 'Change for this service'}
          </button>
        )}
      </div>
      {editing && !off && (
        <div className="spike-edit">
          <div className="alert-thresholds">
            {input('errorPct', 'Server errors', '%', g.errorPct, 'Empty = the instance setting.')}
            {input('slowMs', 'Slow above', 'ms p95', g.slowMs, '0 = no slow alerts.')}
            {input('minRequests', 'At least', 'requests', g.minRequests, 'In 5 minutes, before anything alerts.')}
            <Field label="Visitor 4xx">
              <select className="input" value={draft.clientErrors} onChange={(e) => setDraft({ ...draft, clientErrors: e.target.value })}>
                <option value="">Instance setting</option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </Field>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
            <Button size="sm" variant="ghost" onClick={() => void save({ errorPct: null, minRequests: null, slowMs: null, clientErrors: null }, 'Back to the instance settings')}>
              Use instance settings
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void save({ errorPct: numOrNull(draft.errorPct), minRequests: numOrNull(draft.minRequests), slowMs: numOrNull(draft.slowMs), clientErrors: draft.clientErrors === '' ? null : draft.clientErrors === 'on' }, 'Saved')}
            >
              Save
            </Button>
          </div>
        </div>
      )}
      {data.spikes.filter((x) => !x.active).length > 0 && (
        <div className="spike-list">
          <div className="label" style={{ margin: '10px 0 2px' }}>
            Past spikes
          </div>
          {data.spikes
            .filter((x) => !x.active)
            .slice(0, 10)
            .map((x) => (
              <SpikeRow key={x.id} s={x} />
            ))}
        </div>
      )}
    </section>
  );
}

/** Chart markers: spans of the spikes inside the chart's time range. */
export function spikeBands(spikes: SpikeView[] | undefined, from: number) {
  return (spikes ?? []).filter((s) => (s.endedAt ?? Date.now()) >= from).map((s) => ({ from: s.startedAt, to: s.endedAt ?? Date.now(), tone: s.kind === 'slow' ? ('warn' as const) : ('err' as const), label: `${KIND_LABEL[s.kind]} — ${peakOf(s)}` }));
}

// ───────────────────────────── instance settings ─────────────────────────────

export function TrafficAlertsCard({ value, reload }: { value: TrafficAlertSettings; reload: () => void }) {
  const [draft, setDraft] = useState(value);
  const dirty = JSON.stringify(draft) !== JSON.stringify(value);
  useEffect(() => setDraft(value), [JSON.stringify(value)]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (next = draft) => {
    try {
      await api.patch('/settings/traffic-alerts', next);
      toast({ title: next.enabled ? 'Traffic alerts saved' : 'Traffic alerts off', tone: 'ok' });
      reload();
    } catch (e) {
      toastError(e, 'Could not save');
    }
  };
  const n = (k: keyof TrafficAlertSettings, label: string, unit: string, hint: string, min: number, max: number) => (
    <Field label={label} hint={hint}>
      <div className="row" style={{ gap: 6 }}>
        <input className="input mono" type="number" min={min} max={max} style={{ width: 90 }} disabled={!draft.enabled} value={draft[k] as number} onChange={(e) => setDraft({ ...draft, [k]: Number(e.target.value) })} />
        <span className="faint">{unit}</span>
      </div>
    </Field>
  );
  return (
    <section className="card s-card rise-in">
      <div className="s-card-head">
        <div className="grow">
          <div className="h3">Traffic alerts</div>
          <div className="s-card-desc">
            When a service suddenly fails many requests, gets slow, or Servify can’t reach it — and once when it’s back to normal. Compared with each service’s usual figures, so a quiet night with 2 errors out of 3 requests pages nobody, and bots hitting /wp-login.php don’t count. Sent to channels with “A service suddenly fails many requests” ticked; mute or adjust a service in its Metrics tab.
          </div>
        </div>
        <Switch
          checked={draft.enabled}
          onChange={(v) => {
            const next = { ...draft, enabled: v };
            setDraft(next);
            void save(next);
          }}
          label="Traffic alerts"
        />
      </div>
      <div className="s-card-body">
        <div className="alert-thresholds">
          {n('errorPct', 'Server errors', '%', 'Share of requests failing with 5xx in 5 minutes (lower when the service usually has none).', 1, 100)}
          {n('minRequests', 'At least', 'requests', 'In 5 minutes, before anything alerts.', 5, 100000)}
          {n('slowMs', 'Slow above', 'ms p95', 'And 3× the usual p95, for 3 minutes. 0 = off.', 0, 600000)}
          {n('recoverMinutes', 'Back to normal after', 'min', 'Of normal traffic before the all-clear.', 1, 60)}
          {n('maxPerHour', 'At most', 'alerts / h', 'Per service; each still gets its all-clear.', 1, 60)}
          <Field label="Visitor 4xx" hint="4xx answers to people (not bots) well above usual.">
            <Switch checked={draft.clientErrors} disabled={!draft.enabled} onChange={(v) => setDraft({ ...draft, clientErrors: v })} label="Visitor 4xx alerts" />
          </Field>
        </div>
        {dirty && (
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
            <Button size="sm" variant="ghost" onClick={() => setDraft(value)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={() => void save()}>
              Save
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
