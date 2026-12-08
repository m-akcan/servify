import { useCallback, useEffect, useState } from 'react';
import { useSession, useNav, useServerEvents, useDebounced } from '../session.tsx';
import { Icon, ProjectMark, StatusDot, Live, TopBar, Spinner, ServiceGlyph, useTick } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { timeAgo, num } from '../../../web/src/lib/format.ts';
import type { ProjectListItem } from '../../../web/src/lib/types.ts';
import type { Overview } from '../../../server/src/types.ts';
import { serverHas, onFeatures } from '../lib/appversion.ts';
import { onPushEvent, type AlertView } from '../lib/push.ts';
import { seenId, markSeen, onSeen } from '../lib/alertseen.ts';
import { groupAlerts, isProblemItem } from '../lib/alertgroups.ts';

/**
 * Problems this phone hasn't seen yet on the Alerts screen (grouped as it shows them), for the badge on the bell.
 * The first time there is no mark yet: everything so far counts as seen.
 */
function useUnreadProblems(api: { get: <T>(p: string) => Promise<T> }, serverId: string, enabled: boolean): number {
  const [n, setN] = useState(0);
  const refresh = useCallback(async () => {
    if (!enabled) return setN(0);
    try {
      const seen = seenId(serverId);
      const r = await api.get<{ alerts: AlertView[]; latestId?: number }>(`/alerts?limit=100${seen !== null ? `&since=${seen}` : ''}`);
      if (seen === null) {
        markSeen(serverId, r.latestId ?? r.alerts[0]?.id ?? 0);
        return setN(0);
      }
      setN(groupAlerts(r.alerts).filter(isProblemItem).length);
    } catch {}
  }, [api, serverId, enabled]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => onPushEvent('alert', (e) => (!e.instance || e.instance === serverId) && void refresh()), [refresh, serverId]);
  useEffect(() => onSeen((id) => id === serverId && void refresh()), [refresh, serverId]);
  // Back from the background (alerts that came in overnight may not have reached the open app).
  useEffect(() => {
    const on = () => document.visibilityState === 'visible' && void refresh();
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, [refresh]);
  return n;
}

const PROBLEM = new Set(['crashed', 'failed', 'degraded']);

// Same choices and order as the dashboard's project list (web/src/views/Home.tsx).
type SortKey = 'name' | 'recent' | 'services' | 'newest';
const SORTS: [SortKey, string][] = [
  ['name', 'Name'],
  ['recent', 'Recently deployed'],
  ['services', 'Most services'],
  ['newest', 'Newest'],
];
const SORT_KEY = 'servify.app.projects.sort';
function savedSort(): SortKey {
  try {
    const v = localStorage.getItem(SORT_KEY);
    return SORTS.some(([k]) => k === v) ? (v as SortKey) : 'name';
  } catch {
    return 'name';
  }
}
const byName = (a: ProjectListItem, b: ProjectListItem) => a.name.localeCompare(b.name);
const SORTERS: Record<SortKey, (a: ProjectListItem, b: ProjectListItem) => number> = {
  name: byName,
  recent: (a, b) => (b.lastDeployAt ?? 0) - (a.lastDeployAt ?? 0) || byName(a, b),
  services: (a, b) => b.serviceCount - a.serviceCount || byName(a, b),
  newest: (a, b) => b.createdAt - a.createdAt || byName(a, b),
};

export function Home() {
  const { api, server, live } = useSession();
  const nav = useNav();
  const [projects, setProjects] = useState<ProjectListItem[] | null>(null);
  // Home is usually drawn before the launch's /auth/status has answered: redraw (and reload) once the features are known.
  const [features, setFeatures] = useState(0);
  useEffect(() => onFeatures((base) => base === api.base && setFeatures((n) => n + 1)), [api.base]);
  const unread = useUnreadProblems(api, server.id, !!serverHas(api.base, 'push-alerts'));
  const [overview, setOverview] = useState<Overview | null>(null);
  const [checks, setChecks] = useState<{ up: number; down: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSortState] = useState<SortKey>(savedSort);
  const setSort = (v: SortKey) => {
    setSortState(v);
    try {
      localStorage.setItem(SORT_KEY, v);
    } catch {
      /* not remembered; the choice still applies */
    }
  };
  useTick();

  const load = useCallback(async () => {
    try {
      const [p, o] = await Promise.all([api.get<ProjectListItem[]>('/projects'), api.get<Overview>('/overview').catch(() => null)]);
      setProjects(p);
      if (o) setOverview(o);
      if (serverHas(api.base, 'uptime')) {
        const m = await api.get<{ state: { status: string } }[]>('/uptime/monitors').catch(() => null);
        if (Array.isArray(m)) setChecks({ up: m.filter((x) => x.state.status === 'up').length, down: m.filter((x) => x.state.status === 'down').length, total: m.length });
      }
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- features: reload when the server's features become known
  }, [api, features]);

  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const refetch = useDebounced(() => void load());
  useServerEvents((ev) => {
    if (ev.type === 'service.updated' || ev.type === 'service.deleted' || ev.type === 'project.updated' || ev.type === 'project.deleted' || ev.type === 'deployment.updated') refetch();
  });

  const top = (projects?.filter((p) => !p.parentId) ?? []).sort(SORTERS[sort]);
  const all = top.flatMap((p) => p.services.map((s) => ({ ...s, project: p })));
  const problems = all.filter((s) => PROBLEM.has(s.status));
  const running = all.filter((s) => s.status === 'running').length;
  const deployed = all.filter((s) => s.status !== 'idle' && s.kind !== 'redirect' && s.kind !== 'external').length;
  const online = overview?.servers.filter((s) => s.status === 'online').length;

  return (
    <>
      <TopBar
        title={server.label}
        sub={
          <span className="row" style={{ gap: 10 }}>
            <Live on={live} />
            <span>Servify {server.version}</span>
          </span>
        }
        right={
          <>
            {serverHas(api.base, 'log-search') && (
              <button className="icon-btn" onClick={() => nav.push({ name: 'logs' })} aria-label="Search logs">
                <Icon name="search" size={20} />
              </button>
            )}
            {serverHas(api.base, 'push-alerts') && (
              <button className="icon-btn bell-btn" onClick={() => nav.push({ name: 'alerts' })} aria-label={unread ? `Alerts, ${unread} new` : 'Alerts'}>
                <Icon name="bell" size={20} />
                {unread > 0 && <span className="bell-badge">{unread > 99 ? '99+' : unread}</span>}
              </button>
            )}
            <button className="icon-btn" onClick={() => nav.push({ name: 'settings' })} aria-label="Settings">
              <Icon name="gear" size={20} />
            </button>
          </>
        }
      />
      <PullScroll onRefresh={load}>
        {error && (
          <div className="error" role="alert" style={{ marginTop: 0, marginBottom: 16 }}>
            <Icon name="alert" size={16} />
            <div>{error}</div>
          </div>
        )}
        {!projects && !error ? (
          <div className="empty">
            <Spinner />
          </div>
        ) : projects ? (
          <>
            <div className="stats" data-four={checks ? '' : undefined}>
              <div className="card stat">
                <div className="label">Running</div>
                <div className="v">
                  {running}
                  <small>/{deployed}</small>
                </div>
              </div>
              <button className="card stat stat-link" onClick={() => nav.push({ name: 'traffic' })} aria-label="Open traffic">
                <div className="label row" style={{ justifyContent: 'space-between' }}>
                  Requests
                  <Icon name="chevronRight" size={12} />
                </div>
                <div className="v">
                  {overview ? num(overview.servify.rps) : '–'}
                  <small>/s</small>
                </div>
              </button>
              {checks && (
                <button className="card stat stat-link" onClick={() => nav.push({ name: 'uptime' })} aria-label="Open uptime">
                  <div className="label row" style={{ justifyContent: 'space-between' }}>
                    Uptime
                    <Icon name="chevronRight" size={12} />
                  </div>
                  <div className="v" style={checks.down ? { color: 'var(--err)' } : undefined}>
                    {checks.down ? checks.down : checks.up}
                    <small>{checks.down ? ' down' : `/${checks.total} up`}</small>
                  </div>
                </button>
              )}
              <div className="card stat">
                <div className="label">Servers</div>
                <div className="v">
                  {online ?? '–'}
                  <small>/{overview?.servers.length ?? '–'}</small>
                </div>
              </div>
            </div>

            {problems.length > 0 && (
              <>
                <div className="section-title">
                  <span className="label" style={{ color: 'var(--err)' }}>
                    Needs attention
                  </span>
                </div>
                <div className="card list">
                  {problems.map((s) => (
                    <button key={s.id} className="item" onClick={() => nav.push({ name: 'service', id: s.id, title: s.name })}>
                      <ServiceGlyph icon={s.icon} name={s.name} size={34} />
                      <div className="grow">
                        <div className="title ellipsis">{s.name}</div>
                        <div className="meta ellipsis">
                          {s.project.name} · {s.status}
                        </div>
                      </div>
                      <StatusDot status={s.status} />
                    </button>
                  ))}
                </div>
              </>
            )}

            <div className="section-title">
              <span className="label">
                Projects <span className="faint">{top.length}</span>
              </span>
              {top.length > 1 && (
                <label className="sort-pick">
                  <Icon name="sliders" size={12} />
                  <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort projects">
                    {SORTS.map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <Icon name="chevronDown" size={12} />
                </label>
              )}
            </div>
            {top.length === 0 ? (
              <div className="card empty">
                <div className="ic">
                  <Icon name="layers" size={28} />
                </div>
                No projects yet. Create one in the dashboard.
              </div>
            ) : (
              top.map((p) => <ProjectCard key={p.id} p={p} onOpen={() => nav.push({ name: 'project', id: p.id, title: p.name })} />)
            )}
          </>
        ) : null}
      </PullScroll>
    </>
  );
}

function ProjectCard({ p, onOpen }: { p: ProjectListItem; onOpen: () => void }) {
  const shown = p.services.slice(0, 8);
  const rest = p.services.length - shown.length;
  const bad = p.services.filter((s) => PROBLEM.has(s.status)).length;
  return (
    <button className="card project" onClick={onOpen}>
      <div className="row" style={{ gap: 12 }}>
        <ProjectMark name={p.name} color={p.color} icon={p.icon} />
        <div className="grow">
          <div className="row" style={{ gap: 8 }}>
            <b className="ellipsis" style={{ fontSize: 15 }}>
              {p.name}
            </b>
            {bad > 0 && (
              <span className="pill" style={{ ['--tone' as any]: 'var(--err)' }}>
                {bad} down
              </span>
            )}
          </div>
          <div className="faint mono" style={{ fontSize: 11 }}>
            {p.serviceCount} service{p.serviceCount === 1 ? '' : 's'} · {p.running} running
            {p.lastDeployAt ? ` · deployed ${timeAgo(p.lastDeployAt)}` : ''}
          </div>
        </div>
        <Icon name="chevronRight" size={18} className="chev" />
      </div>
      {shown.length > 0 && (
        <div className="svc-strip">
          {shown.map((s) => (
            <span className="svc-chip" key={s.id}>
              <StatusDot status={s.status} />
              <span className="ellipsis">{s.name}</span>
            </span>
          ))}
          {rest > 0 && <span className="svc-chip">+{rest}</span>}
        </div>
      )}
    </button>
  );
}
