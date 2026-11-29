import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { timeAgo } from '../lib/format.ts';
import { useStore } from '../lib/store.ts';
import { Button, Modal, Segmented, CopyButton, Field, Badge, confirmDialog, toast, toastError } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';

type Role = 'viewer' | 'deployer' | 'admin';
type Member = { id: string; name: string; role: Role; projects: string[] | null; createdAt: number; lastSignInAt: number | null; disabled?: boolean };

const ROLES: { value: Role; label: string; desc: string }[] = [
  { value: 'viewer', label: 'Viewer', desc: 'Sees projects, services, logs, metrics and traffic. Changes nothing.' },
  { value: 'deployer', label: 'Deployer', desc: 'Also deploys, restarts, rolls back, and runs jobs and backups.' },
  { value: 'admin', label: 'Admin', desc: 'Also changes services: settings, variables, volumes, domains. Sees secret values.' },
];

/** Settings → Team: people who sign in with their own name and password, with a role and optionally only some projects. */
export function TeamSettings() {
  const projects = useStore((s) => s.projects);
  const bases = (projects ?? []).filter((p) => !(p as { parentId?: string | null }).parentId);
  const [list, setList] = useState<Member[] | null>(null);
  const [editing, setEditing] = useState<Member | 'new' | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [limit, setLimit] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<{ name: string; password: string } | null>(null);

  const load = () => api.get<Member[]>('/members').then(setList).catch((e) => toastError(e));
  useEffect(() => {
    void load();
  }, []);

  const open = (m: Member | 'new') => {
    setEditing(m);
    setName(m === 'new' ? '' : m.name);
    setRole(m === 'new' ? 'viewer' : m.role);
    setLimit(m !== 'new' && !!m.projects);
    setPicked(m !== 'new' && m.projects ? m.projects : []);
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { role, projects: limit ? picked : null };
      if (editing === 'new') {
        const r = await api.post<{ member: Member; password: string }>('/members', { name: name.trim(), ...body });
        setShown({ name: r.member.name, password: r.password });
      } else if (editing) {
        await api.patch(`/members/${editing.id}`, body);
        toast({ title: `${editing.name} updated`, tone: 'ok' });
      }
      setEditing(null);
      void load();
    } catch (err) {
      toastError(err, 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  const reset = async (m: Member) => {
    if (!(await confirmDialog({ title: `New password for ${m.name}?`, body: 'Their current password stops working and they are signed out everywhere.', confirm: 'New password' }))) return;
    try {
      const r = await api.post<{ password: string }>(`/members/${m.id}/password`);
      setShown({ name: m.name, password: r.password });
    } catch (err) {
      toastError(err);
    }
  };
  const toggle = async (m: Member) => {
    try {
      await api.patch(`/members/${m.id}`, { disabled: !m.disabled });
      void load();
    } catch (err) {
      toastError(err);
    }
  };
  const remove = async (m: Member) => {
    if (!(await confirmDialog({ title: `Remove ${m.name}?`, body: 'They are signed out and can’t sign in any more. What they did stays in the activity log.', confirm: 'Remove', danger: true }))) return;
    try {
      await api.del(`/members/${m.id}`);
      void load();
    } catch (err) {
      toastError(err);
    }
  };
  const projectName = (id: string) => bases.find((p) => p.id === id)?.name ?? id;

  return (
    <>
      <section className="card s-card rise-in">
        <div className="s-card-head">
          <div className="grow">
            <div className="h3">Team</div>
            <div className="s-card-desc">
              People who sign in to this dashboard with their own name and password (“Sign in as a team member”). Each has a role, and can be limited to some projects. Servers, settings, API tokens and the team itself stay yours alone.
            </div>
          </div>
          <Button variant="primary" icon="plus" onClick={() => open('new')}>
            Add member
          </Button>
        </div>
        <div className="s-card-body">
          {!list ? (
            <div className="faint">Loading…</div>
          ) : list.length === 0 ? (
            <div className="faint" style={{ fontSize: 12.5 }}>
              Nobody yet. Add someone and hand them the password Servify shows you.
            </div>
          ) : (
            <div className="dns-list">
              {list.map((m) => (
                <div key={m.id} className="dns-row">
                  <Icon name="user" size={14} />
                  <b className="mono">{m.name}</b>
                  <Badge tone={m.role === 'admin' ? 'warn' : m.role === 'deployer' ? 'ok' : 'idle'}>{m.role}</Badge>
                  {m.disabled && <Badge tone="err">disabled</Badge>}
                  <span className="faint grow truncate" style={{ fontSize: 12 }}>
                    {m.projects ? m.projects.map(projectName).join(', ') : 'all projects'} · {m.lastSignInAt ? `signed in ${timeAgo(m.lastSignInAt)}` : 'never signed in'}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => open(m)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" icon="key" onClick={() => void reset(m)}>
                    New password
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void toggle(m)}>
                    {m.disabled ? 'Enable' : 'Disable'}
                  </Button>
                  <button className="btn btn-ghost btn-sm btn-icon" aria-label={`Remove ${m.name}`} onClick={() => void remove(m)}>
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <Modal open={!!editing} onClose={() => setEditing(null)} width={520}>
        <form onSubmit={save} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <h2 className="h2">{editing === 'new' ? 'Add a team member' : `Edit ${editing ? editing.name : ''}`}</h2>
          {editing === 'new' && (
            <Field label="Name" hint="What they type to sign in: lowercase letters, digits, dot, dash or underscore.">
              <input className="input mono" autoFocus value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="alex" maxLength={40} />
            </Field>
          )}
          <Field label="Role">
            <Segmented value={role} onChange={setRole} options={ROLES.map((r) => ({ value: r.value, label: r.label }))} />
          </Field>
          <div className="faint" style={{ fontSize: 12.5, marginTop: -6 }}>
            {ROLES.find((r) => r.value === role)!.desc}
          </div>
          <Field label="Projects">
            <Segmented
              value={limit ? 'some' : 'all'}
              onChange={(v) => setLimit(v === 'some')}
              options={[
                { value: 'all', label: 'All projects' },
                { value: 'some', label: 'Only some' },
              ]}
            />
          </Field>
          {limit && (
            <div className="col" style={{ gap: 6, maxHeight: 200, overflow: 'auto' }}>
              {bases.map((p) => (
                <label key={p.id} className="row" style={{ gap: 8, fontSize: 13 }}>
                  <input type="checkbox" checked={picked.includes(p.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} />
                  {p.name}
                </label>
              ))}
              <div className="faint" style={{ fontSize: 12 }}>Their environments and previews come with them.</div>
            </div>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={(editing === 'new' && name.trim().length < 2) || (limit && !picked.length)}>
              {editing === 'new' ? 'Add' : 'Save'}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!shown} onClose={() => setShown(null)} width={460}>
        {shown && (
          <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h2 className="h2">Password for {shown.name}</h2>
            <p className="muted" style={{ margin: 0 }}>
              Shown only now. Hand it over safely; they can change it after signing in (click their name at the top).
            </p>
            <div className="row" style={{ gap: 6 }}>
              <input className="input mono" readOnly value={shown.password} onFocus={(e) => e.currentTarget.select()} />
              <CopyButton text={shown.password} label="Copy" />
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <Button variant="primary" onClick={() => setShown(null)}>
                Done
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
