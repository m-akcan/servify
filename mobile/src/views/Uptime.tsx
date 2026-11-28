import { useCallback, useEffect, useState } from 'react';
import { useSession, useNav } from '../session.tsx';
import { Icon, TopBar, Spinner, useTick } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { timeAgo } from '../../../web/src/lib/format.ts';
import { STATUS_LABEL, fmtPct, fmtDuration, type MonitorWithSummary, type Incident } from '../../../web/src/lib/uptime.ts';

const TONE: Record<string, string> = { up: 'var(--ok)', down: 'var(--err)', pending: 'var(--warn)', maintenance: 'var(--build)', paused: 'var(--idle)', off: 'var(--idle)' };
const BAR: Record<string, string> = { up: 'var(--ok)', partial: 'var(--warn)', down: 'var(--err)', maintenance: 'var(--build)', none: 'var(--bg-4)' };

/** Uptime checks: every monitor with its state, 24-hour and 30-day uptime, the last 30 days, and recent incidents. */
export function Uptime() {
  const { api } = useSession();
  const nav = useNav();
  const [monitors, setMonitors] = useState<MonitorWithSummary[] | null>(null);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useTick();

  const load = useCallback(async () => {
    try {
      const [m, i] = await Promise.all([api.get<MonitorWithSummary[]>('/uptime/monitors'), api.get<Incident[]>('/uptime/incidents?limit=30')]);
      setMonitors(m);
      setIncidents(i);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const list = monitors ?? [];
  const down = list.filter((m) => m.state.status === 'down').length;
  const up = list.filter((m) => m.state.status === 'up').length;
  const tracked = list.filter((m) => m.summary.uptime['30d'] != null);
  const avg = tracked.length ? tracked.reduce((a, m) => a + m.summary.uptime['30d']!, 0) / tracked.length : null;

  return (
    <>
      <TopBar title="Uptime" sub="Checked from your Servify" onBack={nav.back} />
      <PullScroll onRefresh={load}>
        {error && (
          <div className="error" role="alert" style={{ marginTop: 0, marginBottom: 16 }}>
            <Icon name="alert" size={16} />
            <div>{error}</div>
          </div>
        )}
        {!monitors && !error ? (
          <div className="empty">
            <Spinner />
          </div>
        ) : monitors && monitors.length === 0 ? (
          <div className="empty">
            <div className="ic">
              <Icon name="wave" size={28} />
            </div>
            Nothing is checked yet. Give a service a domain, or add a check in the dashboard.
          </div>
        ) : monitors ? (
          <>
            <div className="stats">
              <div className="card stat">
                <div className="label">Up</div>
                <div className="v">
                  {up}
                  <small>/{list.length}</small>
                </div>
              </div>
              <div className="card stat">
                <div className="label">Down</div>
                <div className="v" style={down ? { color: 'var(--err)' } : undefined}>
                  {down}
                </div>
              </div>
              <div className="card stat">
                <div className="label">30 days</div>
                <div className="v">{fmtPct(avg)}</div>
              </div>
            </div>

            <div className="section-title">
              <span className="label">Checks</span>
            </div>
            <div className="card list">
              {list.map((m) => (
                <button key={m.id} className="item up-item" onClick={() => setOpen(open === m.id ? null : m.id)} aria-expanded={open === m.id}>
                  <div className="up-row">
                    <span className="dot" style={{ ['--tone' as any]: TONE[m.state.status] }} data-busy={m.state.status === 'down'} />
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="title ellipsis">{m.name}</div>
                      <div className="meta ellipsis">
                        {STATUS_LABEL[m.state.status]}
                        {m.state.status === 'down' ? ` ${fmtDuration(Date.now() - m.state.since)}` : ''}
                        {m.state.status === 'paused' && m.state.pausedReason ? ` · ${m.state.pausedReason}` : ''}
                        {m.serviceName ? ` · ${m.serviceName}` : ''}
                      </div>
                    </div>
                    <div className="up-nums">
                      <div className="up-pct">{fmtPct(m.summary.uptime['30d'])}</div>
                      <div className="meta">24 h {fmtPct(m.summary.uptime['24h'])}</div>
                    </div>
                  </div>
                  <div className="up-strip" aria-label="Last 30 days">
                    {m.summary.days.slice(-30).map((d) => (
                      <i key={d.day} style={{ background: BAR[d.state] }} />
                    ))}
                  </div>
                  {open === m.id && (
                    <div className="up-more meta">
                      <div className="ellipsis">{m.kind === 'tcp' ? `TCP ${m.host}:${m.port}` : m.url}</div>
                      <div>
                        7 d {fmtPct(m.summary.uptime['7d'])} · 90 d {fmtPct(m.summary.uptime['90d'])}
                        {m.summary.avgMs != null ? ` · ${Math.round(m.summary.avgMs)} ms avg` : ''}
                        {m.summary.cert ? ` · certificate ${m.summary.cert.daysLeft} d` : ''}
                      </div>
                      {m.state.lastError && <div className="up-err">{m.state.lastError}</div>}
                      {m.state.lastCheckAt && <div>checked {timeAgo(m.state.lastCheckAt)}</div>}
                    </div>
                  )}
                </button>
              ))}
            </div>

            <div className="section-title">
              <span className="label">Incidents</span>
            </div>
            <div className="card list">
              {incidents.length === 0 && <div className="item meta">No incidents.</div>}
              {incidents.map((i) => (
                <div key={i.id} className="item">
                  <span className="dot" style={{ ['--tone' as any]: i.endedAt ? 'var(--idle)' : 'var(--err)' }} data-busy={!i.endedAt} />
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="title ellipsis">{i.monitorName}</div>
                    <div className="meta ellipsis">
                      {i.endedAt ? `down ${fmtDuration(i.durationMs)}` : `down for ${fmtDuration(i.durationMs)}`} · {timeAgo(i.startedAt)}
                    </div>
                    {i.error && <div className="meta up-err ellipsis">{i.error}</div>}
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </PullScroll>
    </>
  );
}
