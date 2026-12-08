import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, Fragment } from 'react';
import { useSession, useNav } from '../session.tsx';
import { Icon, TopBar, Spinner, useTick } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { onPushEvent, type AlertView } from '../lib/push.ts';
import { seenId, markSeen } from '../lib/alertseen.ts';
import { groupAlerts, burstText, incidentState, isOpen, isProblemItem, newestId, dayLabel, type Item, type Incident, type Single, type Burst } from '../lib/alertgroups.ts';

const PAGE = 100;
const FILTER_KEY = 'servify.alerts.filter';
type Filter = 'all' | 'problems';

const TONE = { err: 'var(--err)', ok: 'var(--ok)', info: 'var(--text-3)' };
const levelTone = (a: AlertView) => (a.level === 'error' ? TONE.err : a.level === 'success' ? TONE.ok : TONE.info);
const levelIcon = (a: AlertView) => (a.level === 'error' ? 'alert' : a.level === 'success' ? 'check' : 'bell');
const hm = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const where = (a: AlertView) => [a.projectName, a.serviceName].filter(Boolean).join(' · ');

/**
 * Everything Servify sent, grouped: a problem and its all-clear are one row (how long it lasted, or that it is still
 * going on), several of the same kind at once are one row ("12 sites went down"), and routine notices of a night
 * (backups) are one row. Problems still going on stay at the top; the rest is by day. Tap a row for the details.
 */
export function Alerts() {
  const { api, server } = useSession();
  const nav = useNav();
  const [alerts, setAlerts] = useState<AlertView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilterState] = useState<Filter>(() => (localStorage.getItem(FILTER_KEY) === 'problems' ? 'problems' : 'all'));
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  // Unread: newer than what this phone had seen when the screen opened (kept while it stays open).
  const seenAtOpen = useRef<number | null>(seenId(server.id));
  useTick();

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ alerts: AlertView[] }>(`/alerts?limit=${PAGE}`);
      setAlerts((prev) => {
        // Keep older pages already loaded.
        if (!prev?.length || !r.alerts.length) return r.alerts;
        const oldest = r.alerts[r.alerts.length - 1].id;
        return [...r.alerts, ...prev.filter((a) => a.id < oldest)];
      });
      setMore(r.alerts.length === PAGE);
      setError(null);
      if (r.alerts.length) markSeen(server.id, r.alerts[0].id);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, server.id]);
  useEffect(() => {
    void load();
  }, [load]);
  // A push or the background check brought something new while this screen is open.
  useEffect(() => onPushEvent('alert', (e) => (!e.instance || e.instance === server.id) && void load()), [load, server.id]);

  const older = async () => {
    if (!alerts?.length) return;
    setLoadingMore(true);
    try {
      const r = await api.get<{ alerts: AlertView[] }>(`/alerts?limit=${PAGE}&before=${alerts[alerts.length - 1].id}`);
      setAlerts([...alerts, ...r.alerts]);
      setMore(r.alerts.length === PAGE);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const setFilter = (f: Filter) => {
    setFilterState(f);
    localStorage.setItem(FILTER_KEY, f);
  };
  const toggle = (key: string) =>
    setOpenKeys((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const { ongoing, days } = useMemo(() => {
    const items = groupAlerts(alerts ?? []).filter((it) => filter === 'all' || isProblemItem(it));
    const ongoing = items.filter(isOpen);
    const days: { label: string; items: Item[] }[] = [];
    for (const it of items) {
      if (isOpen(it)) continue;
      const label = dayLabel(it.start);
      if (days[days.length - 1]?.label !== label) days.push({ label, items: [] });
      days[days.length - 1].items.push(it);
    }
    return { ongoing, days };
  }, [alerts, filter]);

  const openTarget = (a: AlertView) => {
    if (a.serviceId && a.serviceName) nav.push({ name: 'service', id: a.serviceId, title: a.serviceName });
    else if (a.projectId && a.projectName) nav.push({ name: 'project', id: a.projectId, title: a.projectName });
  };
  const unread = (it: Item) => seenAtOpen.current !== null && newestId(it) > seenAtOpen.current;
  const row = (it: Item, nested = false) => (
    <Row key={it.key} item={it} nested={nested} expanded={openKeys.has(it.key)} unread={!nested && unread(it)} onToggle={() => toggle(it.key)} onOpen={openTarget} renderChild={(c) => row(c, true)} />
  );
  const empty = alerts && !ongoing.length && !days.length;

  return (
    <>
      <TopBar
        title="Alerts"
        sub={server.label}
        onBack={nav.back}
        right={
          <button className="icon-btn" onClick={() => nav.push({ name: 'settings' })} aria-label="Alert settings">
            <Icon name="gear" size={20} />
          </button>
        }
      />
      <PullScroll onRefresh={load}>
        <div className="al-filter" role="group" aria-label="Show">
          {(['all', 'problems'] as const).map((f) => (
            <button key={f} className="chip-btn" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All' : 'Problems only'}
            </button>
          ))}
        </div>
        {error && (
          <div className="error" role="alert" style={{ marginTop: 0, marginBottom: 16 }}>
            <Icon name="alert" size={16} />
            <div>{error}</div>
          </div>
        )}
        {!alerts && !error && (
          <div className="empty">
            <Spinner />
          </div>
        )}
        {empty && (
          <div className="card empty">
            <Icon name="bell" size={22} className="ic" />
            <div>{filter === 'problems' && alerts.length ? 'No problems in these alerts.' : 'No alerts yet. When a service crashes, a deploy or backup fails or the disk fills up, it shows here.'}</div>
          </div>
        )}
        {ongoing.length > 0 && (
          <>
            <div className="section-title">
              <span className="label al-ongoing-label">Going on now · {ongoing.length}</span>
            </div>
            <div className="card list al-ongoing">{ongoing.map((it) => row(it))}</div>
          </>
        )}
        {days.map((d) => (
          <Fragment key={d.label}>
            <div className="section-title">
              <span className="label">{d.label}</span>
            </div>
            <div className="card list">{d.items.map((it) => row(it))}</div>
          </Fragment>
        ))}
        {alerts && more && (
          <button className="btn btn-block" style={{ marginTop: 12 }} disabled={loadingMore} aria-busy={loadingMore} onClick={() => void older()}>
            Older alerts
          </button>
        )}
      </PullScroll>
    </>
  );
}

type RowProps = { item: Item; nested: boolean; expanded: boolean; unread: boolean; onToggle: () => void; onOpen: (a: AlertView) => void; renderChild: (it: Incident | Single) => ReactNode };

function Row(p: RowProps) {
  const head = headOf(p.item);
  return (
    <div className="al-row" data-expanded={p.expanded} data-nested={p.nested}>
      <button className="item alert-item" onClick={p.onToggle} aria-expanded={p.expanded} style={{ ['--tone' as any]: head.tone }}>
        <span className="alert-ic">
          <Icon name={head.icon} size={16} />
          {head.count > 1 && <span className="al-count">{head.count}</span>}
        </span>
        <div className="grow">
          <div className="title">
            {p.unread && <span className="al-unread" aria-label="New" />}
            {head.title}
          </div>
          {head.state && (
            <div className="al-state" data-tone={head.stateTone}>
              {head.state}
            </div>
          )}
          {!p.expanded && head.message && <div className="meta alert-msg">{head.message}</div>}
          <div className="meta">{[head.where, head.when].filter(Boolean).join(' · ')}</div>
        </div>
        <Icon name="chevronDown" size={18} className="chev al-chev" />
      </button>
      {p.expanded && <Detail {...p} />}
    </div>
  );
}

/** What a row shows when folded. */
function headOf(it: Item): { title: string; state: string; stateTone: 'ok' | 'err' | 'plain'; message: string; where: string; when: string; tone: string; icon: string; count: number } {
  if (it.kind === 'burst') {
    const t = burstText(it);
    const open = isOpen(it);
    const problems = it.family !== null;
    const ends = Math.max(...it.members.map((m) => (m.kind === 'single' ? m.last.ts : m.alerts[m.alerts.length - 1].ts)));
    const names = [...new Set(it.members.map((m) => (m.kind === 'incident' ? m.problem : m.last).serviceName ?? '').filter(Boolean))];
    return {
      title: t.title,
      state: t.sub,
      stateTone: open ? 'err' : problems ? 'ok' : 'plain',
      message: names.slice(0, 4).join(', ') + (names.length > 4 ? ` +${names.length - 4}` : ''),
      where: '',
      when: ends - it.start > 60_000 ? `${hm(it.start)}–${hm(ends)}` : hm(it.start),
      tone: open ? TONE.err : problems ? TONE.ok : levelTone((it.members[0] as Single).last),
      icon: problems ? (open ? 'alert' : 'check') : levelIcon((it.members[0] as Single).last),
      count: it.members.length,
    };
  }
  if (it.kind === 'incident') {
    const open = it.end === null;
    return {
      title: it.problem.title,
      state: incidentState(it),
      stateTone: open ? 'err' : 'ok',
      message: it.problem.message,
      where: where(it.problem),
      when: hm(it.start),
      tone: open ? TONE.err : TONE.ok,
      icon: open ? 'alert' : 'check',
      count: 1,
    };
  }
  const a = it.last;
  return {
    title: a.title,
    state: it.alerts.length > 1 ? `${it.alerts.length}× since ${dayLabel(it.start).toLowerCase() === 'today' ? hm(it.start) : dayLabel(it.start)}` : '',
    stateTone: a.level === 'error' ? 'err' : 'plain',
    message: a.message,
    where: where(a),
    when: hm(a.ts),
    tone: levelTone(a),
    icon: levelIcon(a),
    count: 1,
  };
}

/** The unfolded part: a burst's members, or an incident's / repeated notice's timeline. */
function Detail(p: RowProps) {
  const it = p.item;
  if (it.kind === 'burst') return <div className="al-children">{(it as Burst).members.map((m) => p.renderChild(m))}</div>;
  const list = it.alerts;
  const target = list.find((a) => (a.serviceId && a.serviceName) || (a.projectId && a.projectName));
  return (
    <div className="al-detail">
      <ol className="al-timeline">
        {list.map((a) => (
          <li key={a.id} style={{ ['--tone' as any]: levelTone(a) }}>
            <div className="al-tl-head">
              <span className="al-tl-dot" />
              <span className="al-tl-time">{dayLabel(a.ts) === 'Today' ? hm(a.ts) : `${dayLabel(a.ts)} ${hm(a.ts)}`}</span>
              <span className="al-tl-title">{a.title}</span>
            </div>
            {a.message && <div className="al-tl-msg">{a.message.replace(/\n\s*\n+/g, '\n')}</div>}
          </li>
        ))}
      </ol>
      {target && (
        <button className="btn btn-small" onClick={() => p.onOpen(target)}>
          Open {target.serviceName ?? target.projectName}
          <Icon name="chevronRight" size={16} />
        </button>
      )}
    </div>
  );
}
