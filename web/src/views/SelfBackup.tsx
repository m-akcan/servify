import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api.ts';
import { timeAgo } from '../lib/format.ts';
import { Button, Switch, Badge, Modal, CopyButton, Field, confirmDialog, toast, toastError } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';

type Run = { id: string; at: number; finishedAt: number | null; trigger: 'schedule' | 'manual'; ok: boolean | null; destinationName: string | null; key: string | null; size: number | null; kid: string | null; error: string | null; deleted?: boolean };
type RecoveryItem = { serviceId: string; name: string; project: string | null; volumes: number; state: 'waiting' | 'deploying' | 'restoring' | 'done' | 'failed' | 'skipped'; note?: string };
type Status = {
  enabled: boolean;
  destinationId: string | null;
  hour: number;
  keep: number;
  includeUploads: boolean;
  kid: string | null;
  keyCreatedAt: number | null;
  destination: { id: string; name: string; type: 'local' | 's3'; offsite: boolean } | null;
  running: boolean;
  lastSuccessAt: number | null;
  nextRunAt: number | null;
  runs: Run[];
  recovery: { restoredAt: number; from: { created: string; host: string; version: string }; items: RecoveryItem[]; running?: boolean; finishedAt?: number | null } | null;
};
type NewKey = { kid: string; line: string; file: Record<string, unknown>; replaced: string | null };

function Card({ title, desc, right, children }: { title: string; desc?: ReactNode; right?: ReactNode; children?: ReactNode }) {
  return (
    <section className="card s-card rise-in">
      <div className="s-card-head">
        <div className="grow">
          <div className="h3">{title}</div>
          {desc && <div className="s-card-desc">{desc}</div>}
        </div>
        {right}
      </div>
      {children && <div className="s-card-body">{children}</div>}
    </section>
  );
}

const mb = (n: number | null) => (n == null ? '—' : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Settings → Servify backup: Servify's own database, master key and settings, encrypted to the owner's recovery key. */
export function SelfBackup({ destinations }: { destinations: { id?: string; name: string; type: 'local' | 's3' }[] }) {
  const [st, setSt] = useState<Status | null>(null);
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = () =>
    api
      .get<Status>('/settings/self-backup')
      .then(setSt)
      .catch((e) => toastError(e));
  useEffect(() => {
    void load();
  }, []);
  // Follow a running backup or recovery.
  useEffect(() => {
    if (!st?.running && !st?.recovery?.running) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [st?.running, st?.recovery?.running]);
  if (!st) return <div className="faint" style={{ padding: 24 }}>Loading…</div>;

  const save = async (patch: Partial<Status>) => {
    setBusy('save');
    try {
      setSt(await api.put<Status>('/settings/self-backup', patch));
    } catch (e) {
      toastError(e, 'Could not save');
    } finally {
      setBusy(null);
    }
  };
  const makeKey = async () => {
    if (st.kid && !(await confirmDialog({ title: 'Replace the recovery key?', body: `Backups made from now on need the new key. The ones already made (with key ${st.kid}) still need the old key — keep it until they have been rotated out.`, confirm: 'Create a new key', danger: true }))) return;
    setBusy('key');
    try {
      setNewKey(await api.post<NewKey>('/settings/self-backup/key'));
      void load();
    } catch (e) {
      toastError(e, 'Could not create the key');
    } finally {
      setBusy(null);
    }
  };
  const runNow = async () => {
    setBusy('run');
    try {
      setSt(await api.post<Status>('/settings/self-backup/run'));
    } catch (e) {
      toastError(e, 'Could not start the backup');
    } finally {
      setBusy(null);
    }
  };
  const destName = st.destination?.name;

  return (
    <>
      {st.recovery && <Recovery st={st} reload={load} />}
      <Card
        title="Servify backup"
        desc={
          <>
            A copy of Servify itself — its database (projects, services, deployments, settings, encrypted secrets, certificates), the master key and the sources of upload services — so a broken disk doesn't mean setting everything up again. Your services' data has its own backups (each service's Backups tab). The copy is encrypted to a recovery key only you hold: Servify can make backups, but can't open them.
          </>
        }
        right={<Switch checked={st.enabled} disabled={!st.kid || !st.destinationId || busy === 'save'} onChange={(v) => void save({ enabled: v })} label="Back up Servify every day" />}
      >
        <div className="sb-grid">
          <div className="sb-step">
            <div className="sb-step-n">1</div>
            <div className="grow">
              <b>Recovery key</b>
              {st.kid ? (
                <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>
                  Key <span className="mono">{st.kid}</span>, created {st.keyCreatedAt ? timeAgo(st.keyCreatedAt) : ''}. Servify keeps only its public half: if you lose the key, the backups can't be opened.
                </div>
              ) : (
                <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>
                  Create it first and keep it in your password manager, apart from the backups, together with the access keys of the bucket they go to (Servify can't give those back once this machine is gone).
                </div>
              )}
            </div>
            <Button size="sm" variant={st.kid ? 'ghost' : 'primary'} icon="key" loading={busy === 'key'} onClick={() => void makeKey()}>
              {st.kid ? 'Replace key' : 'Create recovery key'}
            </Button>
          </div>
          <div className="sb-step">
            <div className="sb-step-n">2</div>
            <div className="grow">
              <b>Where and when</b>
              <div className="sb-fields">
                <Field label="Destination">
                  <select className="select" value={st.destinationId ?? ''} onChange={(e) => void save({ destinationId: e.target.value || null })}>
                    <option value="">Choose…</option>
                    {destinations.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                        {d.type === 'local' ? ' (this machine — not off-site)' : ''}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Every day at">
                  <select className="select" value={st.hour} onChange={(e) => void save({ hour: Number(e.target.value) })}>
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={h}>
                        {String(h).padStart(2, '0')}:00
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Keep">
                  <select className="select" value={st.keep} onChange={(e) => void save({ keep: Number(e.target.value) })}>
                    {[3, 7, 14, 30, 60, 90].map((n) => (
                      <option key={n} value={n}>
                        {n} backups
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <label className="row" style={{ gap: 8, marginTop: 8, fontSize: 12.5 }}>
                <Switch checked={st.includeUploads} onChange={(v) => void save({ includeUploads: v })} label="Include upload sources" />
                Include the sources of services deployed by upload (servify up)
              </label>
              {st.destination && !st.destination.offsite && (
                <div className="sb-warn">
                  <Icon name="alert" size={14} /> This machine's own disk isn't a safe place for this backup: it fails together with Servify. Add an off-site destination under Backup storage.
                </div>
              )}
            </div>
          </div>
          <div className="sb-step">
            <div className="sb-step-n">3</div>
            <div className="grow">
              <b>Backups</b>
              <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>
                {st.running
                  ? 'Backing up now…'
                  : st.lastSuccessAt
                    ? `Last successful backup ${timeAgo(st.lastSuccessAt)}${destName ? ` to ${destName}` : ''}.`
                    : 'No backup yet.'}{' '}
                {st.enabled && st.nextRunAt ? `Next: ${new Date(st.nextRunAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}.` : ''}
              </div>
            </div>
            <Button size="sm" icon="upload" loading={busy === 'run' || st.running} disabled={!st.kid || !st.destinationId} onClick={() => void runNow()}>
              Back up now
            </Button>
          </div>
        </div>
        {st.runs.length > 0 && (
          <div className="sb-runs">
            {st.runs.slice(0, 8).map((r) => (
              <div key={r.id} className="sb-run">
                <span className="dot" style={{ ['--tone' as any]: r.ok === null ? 'var(--build)' : r.ok ? 'var(--ok)' : 'var(--err)' }} />
                <span className="sb-run-when">{new Date(r.at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                <span className="grow truncate faint">{r.ok === null ? 'running' : r.ok ? `${mb(r.size)} · ${r.destinationName}${r.deleted ? ' · rotated out' : ''}` : r.error}</span>
                {r.trigger === 'manual' && <Badge tone="idle">manual</Badge>}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title="Bringing Servify back" desc="On a new or wiped machine: install Servify (don't start it), then restore it from the newest backup in your bucket with the recovery key:">
        <pre className="sb-cmd">
          {`servify recover --key servify-recovery-key.json \\
  --bucket <bucket> --endpoint <https://…> --region <region> --prefix <prefix> \\
  --access-key-id <key id> --secret-access-key-file <file>
# or from a downloaded file:  servify recover servify-….svfbak --key …
# --list shows the backups in the bucket`}
        </pre>
        <div className="faint" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
          Then start Servify. Services that ran on the old machine come back stopped and are listed here under <b>Recovery</b>: it redeploys each of them and restores its volumes from their latest off-site backups. Services on added servers keep running there and are taken over again when their agents reconnect (keep the same agent address).
        </div>
      </Card>

      <Modal open={!!newKey} onClose={() => undefined} width={600}>
        {newKey && <KeyShown k={newKey} onDone={() => setNewKey(null)} />}
      </Modal>
    </>
  );
}

function KeyShown({ k, onDone }: { k: NewKey; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const download = () => {
    const blob = new Blob([JSON.stringify(k.file, null, 2) + '\n'], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `servify-recovery-key-${k.kid}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="uptime-form">
      <h2 className="h2">Your recovery key</h2>
      <div className="faint" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
        This is the only time it is shown. Save it now — the file, or the line below in your password manager — somewhere apart from the backups. Without it the backups can't be opened; with it, anyone holding a backup can read every secret in it.
      </div>
      <div className="sb-key">
        <span className="mono">{k.line}</span>
        <CopyButton text={k.line} />
      </div>
      <div className="row" style={{ gap: 8 }}>
        <Button icon="download" onClick={download}>
          Download key file
        </Button>
        <span className="faint" style={{ fontSize: 12 }}>
          servify-recovery-key-{k.kid}.json
        </span>
      </div>
      {k.replaced && (
        <div className="sb-warn">
          <Icon name="alert" size={14} /> Backups made before now still need the previous key ({k.replaced}).
        </div>
      )}
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        I have saved the recovery key
      </label>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button variant="primary" disabled={!saved} onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

function Recovery({ st, reload }: { st: Status; reload: () => void }) {
  const r = st.recovery!;
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await api.post('/recovery/run', {});
      reload();
    } catch (e) {
      toastError(e, 'Could not start the recovery');
    } finally {
      setBusy(false);
    }
  };
  const dismiss = async () => {
    if (!(await confirmDialog({ title: 'Dismiss the recovery list?', body: 'Services still stopped stay stopped; start or redeploy them yourself.', confirm: 'Dismiss' }))) return;
    await api.post('/recovery/dismiss', {}).catch((e) => toastError(e));
    toast({ title: 'Recovery list dismissed', tone: 'ok' });
    reload();
  };
  const left = r.items.filter((i) => i.state !== 'done' && i.state !== 'skipped').length;
  return (
    <Card
      title="Recovery"
      desc={`Servify was restored from the backup of ${r.from.host} made ${r.from.created.replace('T', ' ').slice(0, 16)} UTC. These services ran on the old machine and wait stopped: bringing them back redeploys each (a fresh pull or build) and then restores its volumes from their latest off-site backup.`}
      right={
        <div className="row" style={{ gap: 8 }}>
          {!r.running && (
            <Button size="sm" variant="ghost" onClick={() => void dismiss()}>
              Dismiss
            </Button>
          )}
          {left > 0 && (
            <Button size="sm" variant="primary" icon="refresh" loading={busy || !!r.running} onClick={() => void run()}>
              {r.running ? 'Bringing them back…' : `Bring ${left} back`}
            </Button>
          )}
        </div>
      }
    >
      <div className="sb-runs">
        {r.items.length === 0 && <div className="faint">No service ran on the old machine itself.</div>}
        {r.items.map((i) => (
          <div key={i.serviceId} className="sb-run">
            <span className="dot" style={{ ['--tone' as any]: i.state === 'done' ? 'var(--ok)' : i.state === 'failed' ? 'var(--err)' : i.state === 'waiting' || i.state === 'skipped' ? 'var(--idle)' : 'var(--build)' }} data-busy={i.state === 'deploying' || i.state === 'restoring'} />
            <span className="sb-run-when">
              {i.project ? `${i.project} / ` : ''}
              <b>{i.name}</b>
            </span>
            <span className="grow truncate faint">{i.state === 'deploying' ? 'redeploying…' : i.state === 'restoring' ? 'restoring its data…' : i.note ?? (i.state === 'waiting' ? (i.volumes ? `${i.volumes} volume${i.volumes === 1 ? '' : 's'} to restore` : 'no volumes') : i.state)}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
