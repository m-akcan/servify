import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { timeAgo } from '../lib/format.ts';
import { Button, Switch, Segmented, Field, confirmDialog, toast, toastError } from '../components/ui.tsx';
import type { DnsName } from '../lib/types.ts';

type Target = { type: 'auto' } | { type: 'ip'; value: string } | { type: 'cname'; value: string };
type Dns = {
  settings: { enabled: boolean; token: string; target: Target; proxied: boolean };
  status: { lastRun: number | null; ok: boolean; error: string | null; ip: string | null; target: string | null; zones: string[]; names: Record<string, DnsName>; removed: string[] };
  managedHosts: string[];
};

const STATE: Record<DnsName['state'], { label: string; tone: string }> = {
  created: { label: 'created', tone: 'ok' },
  updated: { label: 'updated', tone: 'ok' },
  ok: { label: 'in step', tone: 'ok' },
  matches: { label: 'points here, not Servify’s', tone: 'ok' },
  conflict: { label: 'conflict', tone: 'err' },
  outside: { label: 'not managed', tone: 'idle' },
  error: { label: 'error', tone: 'err' },
  pending: { label: 'waiting', tone: 'idle' },
};

/** Settings → DNS: Cloudflare records for every domain Servify routes. */
export function DnsSettings() {
  const [d, setD] = useState<Dns | null>(null);
  const [token, setToken] = useState('');
  const [kind, setKind] = useState<Target['type']>('auto');
  const [value, setValue] = useState('');
  const [proxied, setProxied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const adopt = (x: Dns) => {
    setD(x);
    setKind(x.settings.target.type);
    setValue(x.settings.target.type === 'auto' ? '' : x.settings.target.value);
    setProxied(x.settings.proxied);
    setToken('');
  };
  useEffect(() => {
    api.get<Dns>('/settings/dns').then(adopt).catch((e) => toastError(e));
  }, []);
  if (!d) return <div className="faint" style={{ padding: 24 }}>Loading…</div>;

  const target = (): Target => (kind === 'auto' ? { type: 'auto' } : { type: kind, value: value.trim() });
  const save = async (enabled: boolean, what: string) => {
    setBusy(what);
    try {
      adopt(await api.put<Dns>('/settings/dns', { enabled, target: target(), proxied, ...(token.trim() ? { token: token.trim() } : {}) }));
      toast({ title: enabled ? 'Automatic DNS saved' : 'Automatic DNS off', tone: 'ok' });
    } catch (e) {
      toastError(e, 'Could not save');
    } finally {
      setBusy(null);
    }
  };
  const sync = async () => {
    setBusy('sync');
    try {
      adopt(await api.post<Dns>('/settings/dns/sync'));
    } catch (e) {
      toastError(e, 'Sync failed');
    } finally {
      setBusy(null);
    }
  };
  const takeOver = async (hosts: string[]) => {
    const ok = await confirmDialog({
      title: `Take over ${hosts.length} record${hosts.length === 1 ? '' : 's'}?`,
      body: (
        <>
          These records were made outside Servify and already point here: {hosts.join(', ')}. Servify marks them as its own (in the record’s comment, keeping the old one) and changes nothing else now. From then on they follow the target — a new public IP included — and each one is deleted once nothing routes its name. Each keeps its own proxy setting.
        </>
      ),
      confirm: 'Take over',
    });
    if (!ok) return;
    setBusy('takeover');
    try {
      const r = await api.post<Dns & { taken: string[]; skipped: { host: string; why: string }[] }>('/settings/dns/take-over', { hosts });
      adopt(r);
      toast({ title: `Took over ${r.taken.length} record${r.taken.length === 1 ? '' : 's'}`, body: r.skipped.length ? r.skipped.map((x) => `${x.host}: ${x.why}`).join('\n') : undefined, tone: r.skipped.length ? 'warn' : 'ok' });
    } catch (e) {
      toastError(e, 'Could not take over');
    } finally {
      setBusy(null);
    }
  };
  const st = d.status;
  const names = d.managedHosts.map((h) => st.names[h] ?? ({ host: h, state: 'pending', zone: null, type: null, message: null, at: 0 } as DnsName));
  const matching = names.filter((n) => n.state === 'matches').map((n) => n.host);

  return (
    <>
      <section className="card s-card rise-in">
        <div className="s-card-head">
          <div className="grow">
            <div className="h3">Automatic DNS</div>
            <div className="s-card-desc">
              Servify creates a Cloudflare DNS record for every domain it routes — services’ domains, status pages and the dashboard domain — and deletes its own records once nothing routes them. Records made outside Servify are never changed or deleted: if one points elsewhere, the domain shows a conflict.
            </div>
          </div>
          <Switch checked={d.settings.enabled} disabled={!!busy || (!d.settings.token && !token.trim())} onChange={(v) => void save(v, 'toggle')} label="Automatic DNS" />
        </div>
        <div className="s-card-body col" style={{ gap: 14 }}>
          <Field label="Cloudflare API token" hint={<>Create one under My Profile → API Tokens with <b>Zone → Read</b> and <b>DNS → Edit</b>, limited to the zones Servify should manage. It is stored encrypted and never shown again.</>}>
            <input className="input mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={d.settings.token ? 'saved — paste a new one to replace it' : 'paste the token'} />
          </Field>
          <Field label="Records point at">
            <Segmented
              value={kind}
              onChange={setKind}
              options={[
                { value: 'auto', label: 'This machine’s public IP' },
                { value: 'ip', label: 'An IP address' },
                { value: 'cname', label: 'A host name (CNAME)' },
              ]}
            />
          </Field>
          {kind === 'auto' ? (
            <div className="faint" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
              Servify asks Cloudflare which address it comes from{st.ip ? <> (now <span className="mono">{st.ip}</span>)</> : null}, and moves its records along when that changes — like dynamic DNS for a home connection. Use a fixed IP or a host name when Servify is reached through another machine.
            </div>
          ) : (
            <input className="input mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder={kind === 'ip' ? '203.0.113.10' : 'proxy.example.com'} spellCheck={false} />
          )}
          <div className="row" style={{ gap: 10 }}>
            <Switch checked={proxied} onChange={setProxied} label="Through Cloudflare's proxy" />
            <span style={{ fontSize: 13 }}>Through Cloudflare’s proxy (orange cloud)</span>
          </div>
          <div className="faint" style={{ fontSize: 12, lineHeight: 1.5, marginTop: -8 }}>
            Off is the safe default: Servify’s certificates and plain TCP reach it directly. With the proxy on, set Cloudflare’s SSL mode to <i>Full</i>.
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            {d.settings.enabled && (
              <Button variant="ghost" icon="refresh" loading={busy === 'sync'} onClick={() => void sync()}>
                Sync now
              </Button>
            )}
            <Button variant="primary" loading={busy === 'save'} disabled={(kind !== 'auto' && !value.trim()) || (!d.settings.token && !token.trim())} onClick={() => void save(d.settings.enabled || !!token.trim(), 'save')}>
              {d.settings.enabled ? 'Save' : 'Save and turn on'}
            </Button>
          </div>
        </div>
      </section>

      {d.settings.enabled && (
        <section className="card s-card rise-in">
          <div className="s-card-head">
            <div className="grow">
              <div className="h3">Records</div>
              <div className="s-card-desc">
                {st.lastRun ? <>Last sync {timeAgo(st.lastRun)}</> : 'Not synced yet'}
                {st.target ? (
                  <>
                    {' '}
                    · pointing at <span className="mono">{st.target}</span>
                  </>
                ) : null}
                {st.zones.length ? <> · zones: {st.zones.join(', ')}</> : null}
              </div>
            </div>
            {matching.length > 0 && (
              <Button variant="ghost" icon="key" loading={busy === 'takeover'} onClick={() => void takeOver(matching)}>
                Take over {matching.length}
              </Button>
            )}
          </div>
          <div className="s-card-body">
            {st.error && <div className="dns-error">{st.error}</div>}
            {names.length === 0 ? (
              <div className="faint" style={{ fontSize: 12.5 }}>No domains yet. Add one to a service (Settings → Networking) or a status page.</div>
            ) : (
              <div className="dns-list">
                {names.map((n) => (
                  <div key={n.host} className="dns-row">
                    <span className="mono grow truncate">{n.host}</span>
                    {n.type && n.state !== 'outside' && <span className="faint mono" style={{ fontSize: 11 }}>{n.type}</span>}
                    <span className="dns-state" data-tone={STATE[n.state].tone}>
                      {STATE[n.state].label}
                    </span>
                    {n.message && <div className="dns-msg faint">{n.message}</div>}
                  </div>
                ))}
              </div>
            )}
            {st.removed.length > 0 && <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>Deleted in the last sync (nothing routes them any more): {st.removed.join(', ')}</div>}
          </div>
        </section>
      )}
    </>
  );
}
