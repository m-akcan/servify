import { useCallback, useEffect, useState } from 'react';
import { useSession, useNav } from '../session.tsx';
import { Icon, TopBar, Spinner, useTick } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { onPushEvent, type AlertView } from '../lib/push.ts';
import { timeAgo } from '../../../web/src/lib/format.ts';

const LEVEL_TONE: Record<string, string> = { error: 'var(--err)', success: 'var(--ok)', info: 'var(--text-3)' };
const LEVEL_ICON: Record<string, string> = { error: 'alert', success: 'check', info: 'bell' };

/** Everything Servify sent (crashes, failed deploys and backups, disk alerts …), newest first. Tap → the service. */
export function Alerts() {
  const { api, server } = useSession();
  const nav = useNav();
  const [alerts, setAlerts] = useState<AlertView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  useTick();

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ alerts: AlertView[] }>('/alerts?limit=50');
      setAlerts(r.alerts);
      setMore(r.alerts.length === 50);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  // A push or the background check brought something new while this screen is open.
  useEffect(() => onPushEvent('alert', (e) => (!e.instance || e.instance === server.id) && void load()), [load, server.id]);

  const older = async () => {
    if (!alerts?.length) return;
    setLoadingMore(true);
    try {
      const r = await api.get<{ alerts: AlertView[] }>(`/alerts?limit=50&before=${alerts[alerts.length - 1].id}`);
      setAlerts([...alerts, ...r.alerts]);
      setMore(r.alerts.length === 50);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const open = (a: AlertView) => {
    if (a.serviceId && a.serviceName) nav.push({ name: 'service', id: a.serviceId, title: a.serviceName });
    else if (a.projectId && a.projectName) nav.push({ name: 'project', id: a.projectId, title: a.projectName });
  };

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
        {alerts && alerts.length === 0 && (
          <div className="card empty">
            <Icon name="bell" size={22} className="ic" />
            <div>No alerts yet. When a service crashes, a deploy or backup fails or the disk fills up, it shows here.</div>
          </div>
        )}
        {alerts && alerts.length > 0 && (
          <div className="card list">
            {alerts.map((a) => {
              const target = (a.serviceId && a.serviceName) || (a.projectId && a.projectName);
              return (
                <button key={a.id} className="item alert-item" onClick={() => open(a)} disabled={!target} style={{ ['--tone' as any]: LEVEL_TONE[a.level] ?? 'var(--text-3)' }}>
                  <span className="alert-ic">
                    <Icon name={LEVEL_ICON[a.level] ?? 'bell'} size={16} />
                  </span>
                  <div className="grow">
                    <div className="title">{a.title}</div>
                    {a.message && <div className="meta alert-msg">{a.message}</div>}
                    <div className="meta">
                      {[a.projectName, a.serviceName].filter(Boolean).join(' · ')}
                      {a.projectName || a.serviceName ? ' · ' : ''}
                      {timeAgo(a.ts)}
                    </div>
                  </div>
                  {target && <Icon name="chevronRight" size={18} className="chev" />}
                </button>
              );
            })}
          </div>
        )}
        {alerts && more && (
          <button className="btn btn-block" style={{ marginTop: 12 }} disabled={loadingMore} aria-busy={loadingMore} onClick={() => void older()}>
            Older alerts
          </button>
        )}
      </PullScroll>
    </>
  );
}
