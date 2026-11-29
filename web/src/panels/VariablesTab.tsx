import { useEffect, useMemo, useRef, useState } from 'react';
import type { ServiceView } from '../lib/types.ts';
import { api } from '../lib/api.ts';
import { Button, Segmented, Tooltip, toast, toastError, CopyButton, Modal, Switch, Badge, confirmDialog } from '../components/ui.tsx';
import { timeAgo } from '../lib/format.ts';
import { Icon } from '../components/Icon.tsx';
import { useStore } from '../lib/store.ts';

type Row = { id: number; key: string; value: string; secret: boolean };

function toRows(s: ServiceView): Row[] {
  return Object.entries(s.env).map(([key, value], i) => ({ id: i, key, value, secret: s.secretKeys.includes(key) }));
}

function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function toDotenv(rows: Row[]) {
  return rows
    .filter((r) => r.key)
    .map((r) => `${r.key}=${/[\s#"']/.test(r.value) ? JSON.stringify(r.value) : r.value}`)
    .join('\n');
}

/** Value input with ${{ service.VAR }} autocompletion. */
function RefInput({ value, onChange, secret, revealed, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; secret: boolean; revealed: boolean; placeholder?: string; autoFocus?: boolean }) {
  const current = useStore((s) => s.current);
  const ref = useRef<HTMLInputElement>(null);
  const [sugg, setSugg] = useState<{ items: { label: string; insert: string; hint: string }[]; active: number } | null>(null);

  const compute = (v: string, caret: number) => {
    const before = v.slice(0, caret);
    const m = before.match(/\$\{\{\s*([A-Za-z0-9_-]*)(?:\.([A-Za-z0-9_]*))?$/);
    if (!m || !current) return setSugg(null);
    const services = Object.values(current.services);
    let items: { label: string; insert: string; hint: string }[];
    if (m[2] === undefined) {
      items = services
        .filter((s) => s.slug.startsWith(m[1]) || s.name.toLowerCase().startsWith(m[1].toLowerCase()))
        .map((s) => ({ label: s.slug, insert: `${s.slug}.`, hint: `${Object.keys(s.env).length} vars` }));
    } else {
      const svc = services.find((s) => s.slug === m[1] || s.name === m[1]);
      const keys = svc ? [...Object.keys(svc.env), 'SERVIFY_PRIVATE_DOMAIN', 'PORT', 'SERVIFY_PUBLIC_URL'] : [];
      items = [...new Set(keys)].filter((k) => k.startsWith(m[2]!.toUpperCase()) || k.startsWith(m[2]!)).map((k) => ({ label: k, insert: `${k} }}`, hint: svc?.slug ?? '' }));
    }
    setSugg(items.length ? { items: items.slice(0, 8), active: 0 } : null);
  };

  const apply = (insert: string) => {
    const el = ref.current!;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const m = before.match(/\$\{\{\s*([A-Za-z0-9_-]*)(?:\.([A-Za-z0-9_]*))?$/)!;
    const start = caret - (m[2] !== undefined ? m[2].length : m[1].length);
    const next = value.slice(0, start) + insert + value.slice(caret);
    onChange(next);
    requestAnimationFrame(() => {
      const pos = start + insert.length;
      el.setSelectionRange(pos, pos);
      compute(next, pos);
    });
  };

  return (
    <div className="ref-input">
      <input
        ref={ref}
        className="input mono"
        type={secret && !revealed ? 'password' : 'text'}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        spellCheck={false}
        onChange={(e) => {
          onChange(e.target.value);
          compute(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onBlur={() => setTimeout(() => setSugg(null), 120)}
        onKeyDown={(e) => {
          if (!sugg) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setSugg({ ...sugg, active: (sugg.active + (e.key === 'ArrowDown' ? 1 : -1) + sugg.items.length) % sugg.items.length });
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            apply(sugg.items[sugg.active].insert);
          } else if (e.key === 'Escape') setSugg(null);
        }}
      />
      {sugg && (
        <div className="ref-sugg">
          {sugg.items.map((it, i) => (
            <button key={it.label} type="button" className={i === sugg.active ? 'on' : ''} onMouseDown={(e) => (e.preventDefault(), apply(it.insert))}>
              <Icon name={it.insert.endsWith('.') ? 'box' : 'braces'} size={12} />
              <span className="mono">{it.label}</span>
              <span className="faint" style={{ marginLeft: 'auto', fontSize: 11 }}>
                {it.hint}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type EnvFileView = { path: string; mode: 'sync' | 'watch'; redeploy?: boolean; keys: string[]; checkedAt: number | null; changedAt: number | null; error: string | null; diff?: { added: string[]; changed: string[]; removed: string[] } | null; skipped?: string[] };

const names = (l: string[]) => (l.length > 6 ? `${l.slice(0, 6).join(', ')} +${l.length - 6}` : l.join(', '));

/** The service's link to a dotenv file on its server (keep in step, or warn when they differ). */
function EnvFileCard({ s }: { s: ServiceView }) {
  const link = (s as unknown as { envFile?: EnvFileView | null }).envFile ?? null;
  const srv = (s as unknown as { server?: { id: string; name: string } | null }).server;
  const remote = !!srv && srv.id !== 'local';
  const server = remote ? srv!.name : 'this machine';
  const [editing, setEditing] = useState(false);
  const [path, setPath] = useState('');
  const [mode, setMode] = useState<'sync' | 'watch'>('sync');
  const [redeploy, setRedeploy] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const open = () => {
    setPath(link?.path ?? '');
    setMode(link?.mode ?? 'sync');
    setRedeploy(!!link?.redeploy);
    setEditing(true);
  };
  const run = async (what: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(what);
    try {
      await fn();
      if (ok) toast({ title: ok, tone: 'ok' });
      return true;
    } catch (e) {
      toastError(e);
      return false;
    } finally {
      setBusy(null);
    }
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await run('save', () => api.put(`/services/${s.id}/env-file`, { path: path.trim(), mode, redeploy: mode === 'sync' && redeploy }), 'Env file linked')) setEditing(false);
  };
  const unlink = async () => {
    const yes = await confirmDialog({ title: 'Unlink the env file?', body: 'The variables stay as they are now; they just stop following the file.', confirm: 'Unlink' });
    if (yes) void run('unlink', () => api.del(`/services/${s.id}/env-file`), 'Env file unlinked');
  };

  const diff = link?.diff;
  const diffText = diff ? [diff.changed.length ? `changed: ${names(diff.changed)}` : '', diff.added.length ? `only in the file: ${names(diff.added)}` : '', diff.removed.length ? `dropped from the file: ${names(diff.removed)}` : ''].filter(Boolean).join(' · ') : '';

  return (
    <>
      {!link ? (
        <div className="envfile-card row" style={{ gap: 10 }}>
          <Icon name="file" size={14} />
          <div className="grow faint" style={{ fontSize: 12 }}>
            Keep these variables in step with a <code className="inline-code">.env</code> file on {server}.
          </div>
          <Button size="sm" icon="link" onClick={open}>
            Link env file…
          </Button>
        </div>
      ) : (
        <div className={`envfile-card ${link.error ? 'err' : diff ? 'warn' : ''}`}>
          <div className="row" style={{ gap: 8 }}>
            <Icon name="file" size={14} />
            <code className="mono truncate grow" title={link.path} style={{ fontSize: 12 }}>
              {link.path}
            </code>
            <Badge tone={link.mode === 'sync' ? 'ok' : 'idle'}>{link.mode === 'sync' ? (link.redeploy ? 'In step · redeploys' : 'In step') : 'Warns only'}</Badge>
            <Tooltip label="Read the file now">
              <button className="btn btn-ghost btn-sm btn-icon" disabled={!!busy} onClick={() => void run('check', () => api.post(`/services/${s.id}/env-file/check`))}>
                <Icon name="refresh" size={14} />
              </button>
            </Tooltip>
            <Tooltip label="Change">
              <button className="btn btn-ghost btn-sm btn-icon" onClick={open}>
                <Icon name="edit" size={14} />
              </button>
            </Tooltip>
            <Tooltip label="Unlink">
              <button className="btn btn-ghost btn-sm btn-icon" disabled={!!busy} onClick={() => void unlink()}>
                <Icon name="x" size={14} />
              </button>
            </Tooltip>
          </div>
          <div className="faint" style={{ fontSize: 12, marginTop: 6, lineHeight: 1.5 }}>
            {link.error ? (
              <span className="envfile-err">Can’t be read: {link.error}. The variables keep their last values.</span>
            ) : diff ? (
              <>Differs from the variables — {diffText}.</>
            ) : link.mode === 'sync' ? (
              <>
                {link.keys.length} variable{link.keys.length === 1 ? '' : 's'} follow the file{link.changedAt ? `, last changed ${timeAgo(link.changedAt)}` : ''}. Change them in the file, not here.
              </>
            ) : (
              <>Matches the variables ({link.keys.length} keys).</>
            )}
            {link.checkedAt ? <> · read {timeAgo(link.checkedAt)}</> : null}
            {link.skipped?.length ? <> · left out (not valid names): {names(link.skipped)}</> : null}
          </div>
          {diff && link.mode === 'watch' && !link.error && (
            <div className="row" style={{ marginTop: 8 }}>
              <Button size="sm" icon="download" loading={busy === 'apply'} onClick={() => void run('apply', () => api.post(`/services/${s.id}/env-file/apply`), 'Took the file’s values')}>
                Take the file’s values
              </Button>
            </div>
          )}
        </div>
      )}

      <Modal open={editing} onClose={() => setEditing(false)} width={520}>
        <form onSubmit={save} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <h2 className="h2">Env file for {s.name}</h2>
          <label className="field">
            <span className="label">Path on {server}</span>
            <input className="input mono" autoFocus value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/me/app/.env" spellCheck={false} />
            <span className="field-hint">
              It must be under {remote ? <>the server’s host folders (Servers → ⋯ → Host folders)</> : <code className="inline-code">SERVIFY_HOST_MOUNTS</code>}. A single file can be allowed there on its own. Servify only reads it.
            </span>
          </label>
          <Segmented
            value={mode}
            onChange={setMode}
            options={[
              { value: 'sync', label: 'Keep in step' },
              { value: 'watch', label: 'Only warn' },
            ]}
          />
          <div className="faint" style={{ fontSize: 12, lineHeight: 1.5 }}>
            {mode === 'sync'
              ? 'The variables the file defines follow it: added, changed and dropped keys change here too (read every 30 s and when a deploy starts). Variables that are only set here stay.'
              : 'Nothing changes by itself. When the file and the variables differ, the tab and a notification say which keys, and you can take the file’s values.'}
          </div>
          {mode === 'sync' && (
            <div className="row" style={{ gap: 10 }}>
              <Switch checked={redeploy} onChange={setRedeploy} label="Redeploy by itself when the file changes" />
              <span style={{ fontSize: 13 }}>Redeploy by itself when the file changes</span>
            </div>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!path.trim().startsWith('/')}>
              {link ? 'Save' : 'Link'}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}

export function VariablesTab({ service: s }: { service: ServiceView }) {
  const fileLink = (s as unknown as { envFile?: EnvFileView | null }).envFile;
  const fileOwned = new Set(fileLink?.mode === 'sync' ? fileLink.keys : []);
  // Keys the file owned at some point while this tab was open: one it dropped meanwhile mustn't come back with a save.
  const fileSeen = useRef(new Set<string>());
  for (const k of fileOwned) fileSeen.current.add(k);
  const [rows, setRows] = useState<Row[]>(() => toRows(s));
  const [mode, setMode] = useState<'table' | 'raw'>('table');
  const [raw, setRaw] = useState(() => toDotenv(toRows(s)));
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const [newRow, setNewRow] = useState({ key: '', value: '' });
  const nextId = useRef(1000);

  const serverKey = JSON.stringify([s.env, s.secretKeys]);
  const dirty = useMemo(() => {
    const local = mode === 'raw' ? parseDotenv(raw) : Object.fromEntries(rows.filter((r) => r.key).map((r) => [r.key, r.value]));
    const secretsLocal = rows.filter((r) => r.secret).map((r) => r.key).sort();
    return JSON.stringify(local) !== JSON.stringify(s.env) || (mode === 'table' && JSON.stringify(secretsLocal) !== JSON.stringify([...s.secretKeys].sort()));
  }, [rows, raw, mode, serverKey]);

  // Adopt server changes when we have no local edits. With edits, still take what the env file owns (its keys can't
  // be edited here): new values, keys it added, keys it dropped.
  useEffect(() => {
    if (!dirty) {
      setRows(toRows(s));
      setRaw(toDotenv(toRows(s)));
    } else if (mode === 'table' && fileSeen.current.size) {
      setRows((rs) => {
        const out = rs.filter((r) => !(fileSeen.current.has(r.key) && !(r.key in s.env))).map((r) => (fileOwned.has(r.key) && r.key in s.env ? { ...r, value: s.env[r.key] } : r));
        for (const k of fileOwned) if (k in s.env && !out.some((r) => r.key === k)) out.push({ id: nextId.current++, key: k, value: s.env[k], secret: s.secretKeys.includes(k) });
        return out;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverKey]);

  useEffect(() => {
    api
      .get<{ env: Record<string, string> }>(`/services/${s.id}/variables/resolved`)
      .then((r) => setResolved(r.env))
      .catch(() => {});
  }, [s.id, serverKey]);

  const save = async () => {
    setSaving(true);
    try {
      let variables: Record<string, string>;
      let secretKeys: string[];
      if (mode === 'raw') {
        variables = parseDotenv(raw);
        secretKeys = s.secretKeys.filter((k) => k in variables).concat(Object.keys(variables).filter((k) => !(k in s.env) && /SECRET|PASSWORD|TOKEN|KEY/i.test(k)));
      } else {
        const valid = rows.filter((r) => r.key.trim());
        variables = Object.fromEntries(valid.map((r) => [r.key.trim(), r.value]));
        secretKeys = valid.filter((r) => r.secret).map((r) => r.key.trim());
      }
      // Keys the env file owns can't be edited here: send what the server has, even if the file changed them meanwhile.
      for (const k of fileOwned) if (k in s.env) variables[k] = s.env[k];
      for (const k of fileSeen.current) if (!fileOwned.has(k) && !(k in s.env)) delete variables[k];
      const saved = await api.put<ServiceView>(`/services/${s.id}/variables`, { variables, replace: true, secretKeys });
      setRows(toRows(saved));
      setRaw(toDotenv(toRows(saved)));
      toast({ title: 'Variables saved', body: s.activeDeploymentId ? 'Deploy to apply them to running replicas.' : undefined, tone: 'ok' });
    } catch (e) {
      toastError(e, 'Could not save variables');
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setRows(toRows(s));
    setRaw(toDotenv(toRows(s)));
  };

  const addRow = () => {
    const key = newRow.key.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    if (!key) return;
    setRows((r) => [...r.filter((x) => x.key !== key), { id: nextId.current++, key, value: newRow.value, secret: /SECRET|PASSWORD|TOKEN|KEY/i.test(key) }]);
    setNewRow({ key: '', value: '' });
  };

  const switchMode = (m: 'table' | 'raw') => {
    if (m === 'raw') setRaw(toDotenv(rows));
    else {
      const parsed = parseDotenv(raw);
      setRows(Object.entries(parsed).map(([key, value], i) => ({ id: nextId.current + i, key, value, secret: s.secretKeys.includes(key) || /SECRET|PASSWORD|TOKEN|KEY/i.test(key) })));
      nextId.current += 100;
    }
    setMode(m);
  };

  return (
    <div className="tab-pad col" style={{ gap: 14 }}>
      <div className="row">
        <div className="grow">
          <div className="h3">Environment variables</div>
          <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
            Reference other services with <code className="inline-code">{'${{ postgres.DATABASE_URL }}'}</code>
          </div>
        </div>
        <Segmented
          value={mode}
          onChange={switchMode}
          options={[
            { value: 'table', label: 'Table' },
            { value: 'raw', label: '.env' },
          ]}
        />
      </div>

      <EnvFileCard s={s} />

      {mode === 'table' ? (
        <>
          <form
            className="var-add"
            onSubmit={(e) => {
              e.preventDefault();
              addRow();
            }}
          >
            <input className="input mono" placeholder="KEY" value={newRow.key} onChange={(e) => setNewRow({ ...newRow, key: e.target.value })} style={{ textTransform: 'uppercase' }} spellCheck={false} />
            <RefInput value={newRow.value} onChange={(v) => setNewRow({ ...newRow, value: v })} secret={false} revealed placeholder="value or ${{ service.VAR }}" />
            <Button type="submit" icon="plus" disabled={!newRow.key.trim()}>
              Add
            </Button>
          </form>
          <div className="var-list">
            {rows.length === 0 && <div className="faint" style={{ fontSize: 12, padding: 12, textAlign: 'center' }}>No variables yet.</div>}
            {rows.map((r) => {
              const isRef = /\$\{\{/.test(r.value);
              const shown = revealed.has(r.key);
              return (
                <div key={r.id} className="var-row">
                  <div className="var-key mono truncate" title={fileOwned.has(r.key) ? `${r.key} — from the env file` : r.key}>
                    {r.secret && <Icon name="lock" size={11} />}
                    {r.key}
                    {fileOwned.has(r.key) && <Icon name="file" size={11} />}
                  </div>
                  <div className="var-val">
                    {fileOwned.has(r.key) ? (
                      <input className="input mono" type={r.secret && !shown ? 'password' : 'text'} value={r.value} readOnly title="Comes from the env file: change it there" />
                    ) : (
                      <RefInput value={r.value} onChange={(v) => setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, value: v } : x)))} secret={r.secret} revealed={shown} />
                    )}
                    {isRef && resolved[r.key] !== undefined && (
                      <div className="var-resolved mono truncate" title={resolved[r.key]}>
                        <Icon name="arrowRight" size={10} /> {r.secret && !shown ? '•'.repeat(Math.min(24, resolved[r.key].length || 8)) : resolved[r.key] || '(empty)'}
                      </div>
                    )}
                  </div>
                  <div className="var-actions">
                    {r.secret && (
                      <Tooltip label={shown ? 'Hide' : 'Reveal'}>
                        <button
                          className="btn btn-ghost btn-sm btn-icon"
                          onClick={() =>
                            setRevealed((set) => {
                              const n = new Set(set);
                              if (n.has(r.key)) n.delete(r.key);
                              else n.add(r.key);
                              return n;
                            })
                          }
                        >
                          <Icon name={shown ? 'eyeOff' : 'eye'} size={14} />
                        </button>
                      </Tooltip>
                    )}
                    <Tooltip label={r.secret ? 'Mark as plain' : 'Mark as secret'}>
                      <button className={`btn btn-ghost btn-sm btn-icon ${r.secret ? 'active' : ''}`} onClick={() => setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, secret: !x.secret } : x)))}>
                        <Icon name="lock" size={14} />
                      </button>
                    </Tooltip>
                    <CopyButton text={resolved[r.key] ?? r.value} />
                    <Tooltip label={fileOwned.has(r.key) ? 'Comes from the env file' : 'Remove'}>
                      <button className="btn btn-ghost btn-sm btn-icon var-del" disabled={fileOwned.has(r.key)} onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>
                        <Icon name="trash" size={14} />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <textarea className="textarea mono raw-env no-canvas-wheel" value={raw} onChange={(e) => setRaw(e.target.value)} spellCheck={false} placeholder={'KEY=value\nOTHER=${{ redis.REDIS_URL }}'} />
      )}

      <div className="builtin-vars">
        <div className="label" style={{ marginBottom: 6 }}>
          Injected automatically
        </div>
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {['PORT', 'SERVIFY_PRIVATE_DOMAIN', 'SERVIFY_PUBLIC_URL', 'SERVIFY_REPLICA_INDEX', 'SERVIFY_DEPLOYMENT_ID'].map((k) => (
            <span key={k} className="chip mono" style={{ fontSize: 11 }}>
              {k}
            </span>
          ))}
        </div>
      </div>

      <div className={`save-bar ${dirty ? 'show' : ''}`}>
        <Icon name="edit" size={14} />
        <span className="grow">Unsaved variable changes</span>
        <Button size="sm" variant="ghost" onClick={discard}>
          Discard
        </Button>
        <Button size="sm" variant="primary" loading={saving} onClick={save}>
          Save
        </Button>
      </div>
    </div>
  );
}
