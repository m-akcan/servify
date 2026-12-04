import { useCallback, useEffect, useState } from 'react';
import { useSession } from '../session.tsx';
import { Icon, toast, toastError } from '../ui/kit.tsx';
import { timeAgo } from '../../../web/src/lib/format.ts';
import {
  pushAvailable,
  serverSupportsPush,
  nativeStatus,
  enablePush,
  disablePush,
  syncPush,
  requestPermission,
  openNotificationSettings,
  checkNow,
  onPushEvent,
  EVENT_LABELS,
  type DevicePush,
  type NativeStatus,
} from '../lib/push.ts';

/** Settings → Alerts: push alerts on this phone for the signed-in server. */
export function AlertSettings() {
  const { server, api } = useSession();
  const [state, setState] = useState<DevicePush | null>(null);
  const [nat, setNat] = useState<NativeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = pushAvailable && serverSupportsPush(server.url);

  const refresh = useCallback(async () => {
    if (!supported) return;
    try {
      const [s, n] = await Promise.all([api.get<DevicePush>('/push/device'), nativeStatus(server.id)]);
      setState(s);
      setNat(n);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, server.id, supported]);

  useEffect(() => {
    void refresh();
    // Back from Android settings or the distributor app (installed ntfy, allowed notifications).
    const onVisible = () => document.visibilityState === 'visible' && void refresh();
    document.addEventListener('visibilitychange', onVisible);
    const off = onPushEvent('endpoint', () => void refresh());
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      off();
    };
  }, [refresh]);

  if (!pushAvailable || !serverSupportsPush(server.url)) {
    return (
      <>
        <div className="section-title">
          <span className="label">Alerts</span>
        </div>
        <div className="card" style={{ padding: 14, fontSize: 13 }}>
          <div className="dim">
            {pushAvailable
              ? `Push alerts need a newer Servify on ${server.label}. Until it is updated, add an ntfy channel in the dashboard (Settings → Notifications) and install the ntfy app on this phone.`
              : 'Push alerts work in the Android app.'}
          </div>
        </div>
      </>
    );
  }

  const run = async (f: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await f();
      if (done) toast(done);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const on = !!state && state.mode !== 'off';
  const distributorName = state?.distributor ?? nat?.distributorName ?? null;
  const toggle = () =>
    run(async () => {
      if (on) {
        setState(await disablePush(server, api));
        toast('Alerts are off on this phone');
      } else {
        const s = await enablePush(server, api);
        setState(s);
        toast(s.mode === 'push' ? `Instant alerts via ${s.distributor ?? 'your distributor'}` : 'Alerts are on: checked every 15 minutes');
      }
    });
  const setEvents = (events: string[]) => run(async () => setState(await api.put<DevicePush>('/push/device', { events })));
  const setMuted = (muted: boolean) => run(async () => setState(await api.put<DevicePush>('/push/device', { muted })), muted ? 'Alerts muted on this phone' : 'Alerts unmuted');
  const test = () =>
    run(async () => {
      const r = await api.post<{ mode: string; sent: boolean; health: DevicePush['health'] }>('/push/device/test');
      if (r.sent && r.health?.ok) toast('Test alert sent');
      else if (r.sent) toast(r.health?.problem ?? 'The push server refused the test alert', 'err');
      else {
        await checkNow();
        toast('Test alert queued: it arrives with the next check (in a moment)');
      }
    });

  return (
    <>
      <div className="section-title">
        <span className="label">Alerts</span>
      </div>
      <div className="card">
        <button className="item" role="switch" aria-checked={on} disabled={busy || !state} onClick={() => void toggle()}>
          <Icon name="bell" size={18} />
          <div className="grow">
            <div className="title">Alerts on this phone</div>
            <div className="meta">
              {!state ? '…' : state.mode === 'push' ? `instant via ${distributorName ?? 'UnifiedPush'}` : state.mode === 'poll' ? 'checked every 15 minutes' : 'off'}
            </div>
          </div>
          <span className="switch" aria-checked={on} />
        </button>
        {on && nat?.permission !== 'granted' && (
          <button
            className="item"
            onClick={() =>
              void run(async () => {
                const p = await requestPermission();
                if (p !== 'granted') await openNotificationSettings();
              })
            }
          >
            <Icon name="alert" size={18} style={{ color: 'var(--warn)' }} />
            <div className="grow">
              <div className="title">Allow notifications</div>
              <div className="meta">Android blocks Servify's notifications. Tap to allow them.</div>
            </div>
            <Icon name="chevronRight" size={18} className="chev" />
          </button>
        )}
        {on && (
          <>
            <button className="item" role="switch" aria-checked={state!.muted} disabled={busy} onClick={() => void setMuted(!state!.muted)}>
              <Icon name="moon" size={18} />
              <div className="grow">
                <div className="title">Mute</div>
                <div className="meta">Alerts still show in the list, without notifications</div>
              </div>
              <span className="switch" aria-checked={state!.muted} />
            </button>
            <button className="item" disabled={busy} aria-busy={busy} onClick={() => void test()}>
              <Icon name="send" size={18} />
              <div className="grow">
                <div className="title">Send a test alert</div>
                <div className="meta">
                  {state!.health
                    ? state!.health.ok
                      ? `last push delivered ${timeAgo(state!.health.ts)}`
                      : `last push failed ${timeAgo(state!.health.ts)}`
                    : state!.lastCheckAt
                      ? `last checked ${timeAgo(state!.lastCheckAt)}`
                      : 'not checked yet'}
                </div>
              </div>
            </button>
          </>
        )}
      </div>
      {error && (
        <div className="error" role="alert">
          <Icon name="alert" size={16} />
          <div>{error}</div>
        </div>
      )}
      {on && state!.health && !state!.health.ok && (
        <div className="error" role="alert">
          <Icon name="alert" size={16} />
          <div>
            {state!.health.problem} {state!.health.fix}
          </div>
        </div>
      )}
      {on && state!.mode === 'poll' && (
        <div className="hint" style={{ margin: '8px 2px 0' }}>
          {nat?.distributors.length ? (
            <>
              {nat.distributors.map((d) => d.name).join(', ')} is installed.{' '}
              <button className="link" disabled={busy} onClick={() => void run(async () => setState(await enablePush(server, api, nat.distributors[0].id)))}>
                Use it for instant alerts
              </button>
              .
            </>
          ) : (
            <>
              For instant alerts, install <b>ntfy</b> (from F-Droid or Google Play), then come back here: Servify uses it through UnifiedPush, without Google
              services, and the push server only sees encrypted messages. Without it, this phone checks for alerts every 15 minutes.
            </>
          )}
        </div>
      )}
      {on && state!.mode === 'push' && (
        <div className="hint" style={{ margin: '8px 2px 0' }}>
          Alerts arrive instantly through {distributorName ?? 'your UnifiedPush distributor'}, end-to-end encrypted. The phone also checks every 15 minutes in case a push
          was missed.
        </div>
      )}
      {!on && state && (
        <div className="hint" style={{ margin: '8px 2px 0' }}>
          Get a notification when a service crashes, a deploy or backup fails, or the disk or memory runs out. Instant with the ntfy app installed, otherwise every 15 minutes.
        </div>
      )}
      {on && (
        <>
          <div className="section-title">
            <span className="label">Notify me when</span>
          </div>
          <div className="card list">
            {state!.eventChoices.map((ev) => {
              const checked = state!.events.includes(ev);
              return (
                <button
                  key={ev}
                  className="item"
                  role="switch"
                  aria-checked={checked}
                  disabled={busy}
                  style={{ minHeight: 48 }}
                  onClick={() => void setEvents(checked ? state!.events.filter((e) => e !== ev) : [...state!.events, ev])}
                >
                  <div className="grow title" style={{ fontWeight: 450 }}>
                    {state!.eventLabels?.[ev] ?? EVENT_LABELS[ev] ?? ev}
                  </div>
                  <span className="switch" aria-checked={checked} />
                </button>
              );
            })}
          </div>
          <div className="hint" style={{ margin: '8px 2px 0' }}>
            <button className="link" disabled={busy} onClick={() => void setEvents(state!.defaultEvents)}>
              Back to the default
            </button>{' '}
            (problems only).{' '}
            <button className="link" disabled={busy} onClick={() => void run(() => syncPush(server, api), 'Alerts set up again')}>
              Set up again
            </button>
          </div>
        </>
      )}
    </>
  );
}
