/**
 * "Bring in containers": move containers that run outside Servify (old docker compose / docker run setups) into a
 * project. List → plan with warnings → migrate (progress) → done, with links and "Remove the old containers".
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { useStore, loadProjects } from '../lib/store.ts';
import { navigate, projectPath } from '../lib/router.ts';
import { Button, Modal, Switch, Field, CopyButton, Badge, confirmDialog, toastError, toast } from '../components/ui.tsx';
import { Icon, ServiceGlyph } from '../components/Icon.tsx';
import type { PublicServer } from '../lib/types.ts';

type Mount = { type: string; name: string | null; source: string | null; destination: string; readOnly: boolean; anonymous: boolean };
type Found = {
  id: string;
  name: string;
  image: { ref: string; id: string; tagCurrent: boolean | null };
  state: string;
  startedAt: number | null;
  ports: { container: number; host: number | null; protocol: string; hostIp: string | null }[];
  mounts: Mount[];
  networks: { name: string; aliases: string[] }[];
  restartPolicy: string;
  healthcheck: { test: string; status: string | null } | null;
  compose: { project: string; service: string } | null;
  migration: { id: string; status: string; projectName: string } | null;
};
type Group = { id: string; kind: 'compose' | 'standalone'; name: string; workingDir: string | null; containers: Found[] };
type PlannedMount =
  | { kind: 'volume'; dockerName: string; name: string; mountPath: string; anonymous: boolean; sizeBytes: number | null; sharedFrom: string | null }
  | { kind: 'host'; hostPath: string; mountPath: string; readOnly: boolean }
  | { kind: 'copy'; hostPath: string; mountPath: string; readOnly: boolean; name: string; sizeBytes: number | null; files: number | null; sharedFrom: string | null }
  | { kind: 'file'; hostPath: string; mountPath: string; readOnly: boolean; sizeBytes: number | null; mode: string | null; uid: number | null; gid: number | null }
  | { kind: 'dropped'; what: string; mountPath: string };
type FolderChoice = 'keep' | 'copy' | 'volume';
type Folder = {
  key: string;
  /** A host folder, or a single file (copied into the service's config files instead of a volume). */
  kind?: 'folder' | 'file';
  mode?: string | null;
  uid?: number | null;
  gid?: number | null;
  container: string;
  service: string;
  hostPath: string;
  mountPath: string;
  readOnly: boolean;
  choice: FolderChoice | null;
  keep: { allowed: boolean; reason: string | null };
  copy: { allowed: boolean; reason: string | null };
  /** A file inside a volume of the same container: written into that volume instead. */
  volume?: { allowed: boolean; reason: string | null; dockerName: string | null; relPath: string | null; volumePath: string | null };
  volumeName: string | null;
  sharedFrom: string | null;
  sizeBytes: number | null;
  files: number | null;
  freeBytes: number | null;
};
type FileCopyRun = { key: string; service: string; hostPath: string; mountPath: string; readOnly: boolean; status: 'pending' | 'done'; sizeBytes: number | null; detail: string | null };
type CopyRun = { key: string; service: string; hostPath: string; mountPath: string; readOnly: boolean; sharedFrom: string | null; name: string; status: 'pending' | 'creating' | 'copying' | 'verifying' | 'done' | 'deleted'; sizeBytes: number | null; files: number | null; copiedBytes: number | null; detail: string | null };
type Planned = {
  containerId: string;
  container: string;
  slug: string;
  running: boolean;
  icon: string;
  image: { ref: string; pin: string; tagCurrent: boolean | null };
  entrypoint: string[] | null;
  cmd: string[] | null;
  user: string | null;
  workdir: string | null;
  env: { key: string; secret: boolean }[];
  protocol: string;
  port: number | null;
  ports: { container: number; host: number; protocol: string; hostIp?: string }[];
  health: string;
  mounts: PlannedMount[];
  aliases: string[];
  dependsOn: string[];
  backup: boolean;
  hardening?: { capAdd?: string[]; capDrop?: string[]; noNewPrivileges?: boolean; readOnlyRootfs?: boolean; tmpfs?: { path: string; sizeMb?: number | null }[] };
};
type Warning = { container: string; service: string; level: 'warn' | 'block'; setting: string; message: string };
type ServerRef = { id: string; name: string; online: boolean };
type Plan = {
  server?: ServerRef;
  project: { id: string | null; name: string; slug: string; isNew: boolean };
  group: { kind: string; name: string; workingDir: string | null } | null;
  services: Planned[];
  warnings: Warning[];
  blocked: boolean;
  backups: { destination: string; where: string | null; from?: string | null };
  folders?: Folder[];
  copy?: { folders: number; bytes: number | null; freeBytes: number | null; totalBytes: number | null; reserveBytes: number | null } | null;
  copyFiles?: { files: number; bytes: number } | null;
  steps: string[];
};
type Step = { key: string; label: string; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail: string | null };
type Run = {
  id: string;
  status: 'running' | 'rolling-back' | 'done' | 'rolled-back' | 'failed';
  createdAt: number;
  projectId: string | null;
  projectName: string;
  projectSlug: string | null;
  nodeId?: string | null;
  serverName?: string;
  resumeWhenOnline?: boolean;
  group: { kind: string; name: string; workingDir: string | null } | null;
  containers: { id: string; name: string; service: string; removed: boolean }[];
  services: { id: string; slug: string; started: boolean }[];
  backups: { service: string; destination: string; where: string | null; sizeBytes: number | null }[];
  copies?: CopyRun[];
  fileCopies?: FileCopyRun[];
  steps: Step[];
  log: string[];
  error: string | null;
  rollbackProblems: string[];
};

function formatBytes(n: number) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

const live = (r: Run) => r.status === 'running' || r.status === 'rolling-back';
const hardeningText = (h: Planned['hardening']) =>
  [
    h?.capDrop?.length && `drops ${h.capDrop.join(', ')}`,
    h?.capAdd?.length && `adds ${h.capAdd.join(', ')}`,
    h?.noNewPrivileges && 'no-new-privileges',
    h?.readOnlyRootfs && 'read-only root filesystem',
    h?.tmpfs?.length && `tmpfs ${h.tmpfs.map((t) => t.path + (t.sizeMb ? ` (${t.sizeMb} MB)` : '')).join(', ')}`,
  ]
    .filter(Boolean)
    .join(', ');
const portText = (p:{ host: number | null; container: number; protocol: string; hostIp?: string | null }) => `${p.hostIp ? `${p.hostIp}:` : ''}${p.host ?? '?'}→${p.container}${p.protocol === 'udp' ? '/udp' : ''}`;
const stepIcon: Record<Step['status'], string> = { pending: 'dot', running: 'refresh', done: 'check', failed: 'x', skipped: 'minus' };

export function BringInModal({ open, onClose, initialRun }: { open: boolean; onClose: () => void; initialRun?: string | null }) {
  const [stage, setStage] = useState<'list' | 'plan' | 'run'>('list');
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<string>('new');
  const [name, setName] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [backup, setBackup] = useState(true);
  const [folders, setFolders] = useState<Record<string, FolderChoice>>({});
  const [busy, setBusy] = useState(false);
  const [runId, setRunId] = useState<string | null>(initialRun ?? null);
  const [servers, setServers] = useState<PublicServer[]>([]);
  const [server, setServer] = useState('local');
  const [offline, setOffline] = useState<string | null>(null);
  const projects = useStore((s) => s.projects).filter((p) => !p.parentId);
  const serverName = servers.find((x) => x.id === server)?.name ?? 'This machine';
  const onServer = server !== 'local' ? { server } : {};

  const load = async (on = server) => {
    setGroups(null);
    setOffline(null);
    try {
      const [list, recent] = await Promise.all([api.get<{ groups: Group[]; offline?: boolean; message?: string }>(`/migrate/containers${on !== 'local' ? `?server=${encodeURIComponent(on)}` : ''}`), api.get<Run[]>('/migrate/runs')]);
      setGroups(list.groups);
      setOffline(list.offline ? (list.message ?? 'This server is offline.') : null);
      setRuns(recent);
    } catch (e) {
      setGroups([]);
      toastError(e, 'Could not list the Docker containers');
    }
  };
  const pickServer = (id: string) => {
    setServer(id);
    setPicked(new Set());
    void load(id);
  };
  useEffect(() => {
    if (!open) return;
    if (initialRun) {
      setRunId(initialRun);
      setStage('run');
    } else {
      setStage('list');
      setPlan(null);
      setPicked(new Set());
      void load();
    }
    if (open)
      api
        .get<PublicServer[]>('/servers')
        .then(setServers)
        .catch(() => setServers([]));
  }, [open, initialRun]);

  const all = useMemo(() => (groups ?? []).flatMap((g) => g.containers), [groups]);
  const pickedList = all.filter((c) => picked.has(c.id));
  // Containers the plan can't bring in (anything marked "block"): the button leaves them out and plans the rest.
  const blockedNames = [...new Set((plan?.warnings ?? []).filter((w) => w.level === 'block').map((w) => w.container))];
  const blockedIds = pickedList.filter((c) => blockedNames.includes(c.name)).map((c) => c.id);
  const firstGroup = groups?.find((g) => g.containers.some((c) => picked.has(c.id)));
  const suggested = firstGroup?.kind === 'compose' ? firstGroup.name : (pickedList[0]?.name ?? '');
  const q = query.trim().toLowerCase();
  const matches = (c: Found) => !q || c.name.toLowerCase().includes(q) || c.image.ref.toLowerCase().includes(q) || (c.compose?.project ?? '').toLowerCase().includes(q);
  const toggle = (ids: string[], on: boolean) =>
    setPicked((cur) => {
      const next = new Set(cur);
      for (const x of ids) on ? next.add(x) : next.delete(x);
      return next;
    });

  const review = async (choices: Record<string, FolderChoice> = {}, only?: Set<string>) => {
    setBusy(true);
    try {
      const p = await api.post<Plan>('/migrate/plan', { containers: [...(only ?? picked)], ...onServer, ...(target === 'new' ? { name: name.trim() || suggested } : { project: target }), skipBackup: !backup, folders: choices });
      setPlan(p);
      setFolders(choices);
      setStage('plan');
    } catch (e) {
      toastError(e, 'Could not plan the move');
    } finally {
      setBusy(false);
    }
  };
  const migrate = async () => {
    if (!plan) return;
    const ok = await confirmDialog({
      title: `Bring ${plan.services.length} container${plan.services.length === 1 ? '' : 's'} into ${plan.project.name}${plan.server && plan.server.id !== 'local' ? ` on ${plan.server.name}` : ''}?`,
      body: (
        <>
          The old containers are stopped (not removed) while Servify takes over their volumes and ports, so they are offline for a moment{backup ? ' — and during the volume backup' : ''}{plan.copy ? ` and while ${plan.copy.folders === 1 ? 'the host folder is' : `${plan.copy.folders} host folders are`} copied (${plan.copy.bytes === null ? 'size unknown' : formatBytes(plan.copy.bytes)})` : ''}. If anything fails, everything is put back and the old containers start again.
        </>
      ),
      confirm: 'Bring them in',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const chosen = Object.fromEntries((plan.folders ?? []).filter((f) => f.choice).map((f) => [f.key, f.choice!]));
      const r = await api.post<Run>('/migrate', { containers: plan.services.map((s) => s.containerId), ...(plan.server && plan.server.id !== 'local' ? { server: plan.server.id } : {}), ...(plan.project.isNew ? { name: plan.project.name } : { project: plan.project.id }), skipBackup: !backup, folders: chosen });
      setRunId(r.id);
      setStage('run');
    } catch (e) {
      toastError(e, 'Could not start');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} width={760} className="bringin-modal">
      <div className="modal-body bringin">
        <div>
          <h2 className="h2">Bring in existing containers</h2>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            Move containers that run outside Servify (an old <code className="inline-code">docker compose</code> or <code className="inline-code">docker run</code>) into a project — same image, same ports, same data. Volumes are taken over in place; host folders stay in place or are copied into new volumes, your choice.
          </p>
        </div>

        {stage === 'list' && (
          <>
            {runs.filter((r) => live(r) || r.resumeWhenOnline || (r.status === 'done' && r.containers.some((c) => !c.removed))).slice(0, 3).map((r) => (
              <button key={r.id} className="bringin-run-row" onClick={() => { setRunId(r.id); setStage('run'); }}>
                <Icon name={live(r) ? 'refresh' : r.resumeWhenOnline ? 'server' : 'archive'} size={14} />
                <span className="grow truncate">
                  {live(r) ? `Bringing containers into ${r.projectName}…` : r.resumeWhenOnline ? `${r.projectName}: waiting for ${r.serverName ?? 'its server'} to finish putting things back` : `${r.projectName}: ${r.containers.filter((c) => !c.removed).length} old container(s) kept stopped`}
                  {r.nodeId && r.nodeId !== 'local' && r.serverName ? <span className="faint"> · {r.serverName}</span> : null}
                </span>
                <Icon name="chevronRight" size={14} />
              </button>
            ))}
            {servers.length > 1 && (
              <div className="ns-server row">
                <Icon name="server" size={14} />
                <span className="faint">Containers on</span>
                <select className="select" value={server} onChange={(e) => pickServer(e.target.value)} aria-label="Server">
                  {servers.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                      {x.status !== 'online' ? ' (offline)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <label className="project-filter">
              <Icon name="search" size={14} />
              <input placeholder="Search containers, images, compose projects" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search containers" />
            </label>
            <div className="bringin-list">
              {groups === null && <div className="faint" style={{ padding: 16 }}>Reading Docker…</div>}
              {groups?.length === 0 && !offline && <div className="faint" style={{ padding: 16 }}>No containers outside Servify on {server === 'local' ? 'this machine' : serverName}.</div>}
              {offline && <div className="faint" style={{ padding: 16 }}>{offline}</div>}
              {groups?.map((g) => {
                const shown = g.containers.filter(matches);
                if (!shown.length) return null;
                const selectable = shown.filter((c) => !c.migration).map((c) => c.id);
                const allOn = selectable.length > 0 && selectable.every((x) => picked.has(x));
                const someOn = selectable.some((x) => picked.has(x));
                return (
                  <div className="bringin-group" key={g.id}>
                    <label className="bringin-group-head">
                      <input type="checkbox" checked={allOn} disabled={!selectable.length} ref={(el) => { if (el) el.indeterminate = someOn && !allOn; }} onChange={(e) => toggle(selectable, e.target.checked)} />
                      <Icon name={g.kind === 'compose' ? 'layers' : 'box'} size={14} />
                      <b className="truncate">{g.name}</b>
                      {g.workingDir && <span className="faint mono truncate" style={{ fontSize: 11 }}>{g.workingDir}</span>}
                      <span className="spacer" />
                      <span className="faint" style={{ fontSize: 12 }}>{g.containers.length}</span>
                    </label>
                    {shown.map((c) => (
                      <label className={`bringin-row ${c.migration ? 'is-off' : ''}`} key={c.id}>
                        <input type="checkbox" checked={picked.has(c.id)} disabled={!!c.migration} onChange={(e) => toggle([c.id], e.target.checked)} />
                        <span className={`bringin-state ${c.state === 'running' ? 'on' : ''}`} title={c.state} />
                        <div className="grow" style={{ minWidth: 0 }}>
                          <div className="truncate">
                            <b>{c.compose?.service ?? c.name}</b> <span className="faint mono" style={{ fontSize: 11 }}>{c.name}</span>
                          </div>
                          <div className="faint mono truncate" style={{ fontSize: 11 }}>
                            {c.image.ref}
                            {c.image.tagCurrent === false ? ' (older than the tag)' : ''}
                            {c.ports.length ? ` · ${c.ports.map(portText).join(', ')}` : ''}
                            {c.mounts.filter((m) => m.type !== 'tmpfs').length ? ` · ${c.mounts.filter((m) => m.type !== 'tmpfs').map((m) => (m.type === 'bind' ? m.source : m.anonymous ? 'anonymous volume' : m.name)).join(', ')}` : ''}
                          </div>
                          {c.migration && <div className="faint" style={{ fontSize: 11 }}>Already brought into {c.migration.projectName} — this is the old, stopped container</div>}
                        </div>
                        <span className="faint" style={{ fontSize: 12 }}>{c.state}</span>
                      </label>
                    ))}
                  </div>
                );
              })}
            </div>
            <div className="bringin-target">
              <Field label="Into">
                <select className="select" value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="new">A new project</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              {target === 'new' && (
                <Field label="Project name">
                  <input className="input" placeholder={suggested || 'my-stack'} value={name} onChange={(e) => setName(e.target.value)} />
                </Field>
              )}
            </div>
            <label className="row" style={{ gap: 10, fontSize: 13 }}>
              <Switch checked={backup} onChange={setBackup} /> Back up the volumes before starting them in Servify (recommended)
            </label>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" icon="eye" loading={busy} disabled={!picked.size} onClick={() => void review({})}>
                Review the plan{picked.size ? ` (${picked.size})` : ''}
              </Button>
            </div>
          </>
        )}

        {stage === 'plan' && plan && <PlanView plan={plan} busy={busy} onChoose={(key, choice) => void review({ ...folders, [key]: choice })} />}
        {stage === 'plan' && plan && (
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <Button variant="ghost" icon="chevronLeft" onClick={() => setStage('list')}>
              Back
            </Button>
            {plan.blocked && blockedIds.length > 0 && blockedIds.length < picked.size && (
              <Button
                variant="ghost"
                icon="x"
                loading={busy}
                onClick={() => {
                  const next = new Set([...picked].filter((x) => !blockedIds.includes(x)));
                  setPicked(next);
                  void review(folders, next);
                }}
                title={`Leave out ${blockedNames.join(', ')} and review the rest`}
              >
                Leave out {blockedIds.length === 1 ? blockedNames[0] : `${blockedIds.length} blocked containers`}
              </Button>
            )}
            <Button variant="primary" icon="download" loading={busy} disabled={plan.blocked} onClick={() => void migrate()} title={plan.blocked ? 'Fix the items marked “can’t bring in” first' : undefined}>
              Bring them in
            </Button>
          </div>
        )}

        {stage === 'run' && runId && <RunView runId={runId} onClose={onClose} onBack={() => { setStage('list'); void load(); }} />}
      </div>
    </Modal>
  );
}

function PlanView({ plan, busy, onChoose }: { plan: Plan; busy: boolean; onChoose: (key: string, choice: FolderChoice) => void }) {
  const blocks = plan.warnings.filter((w) => w.level === 'block');
  // The per-folder copy notes are shown with the folders themselves.
  const warns = plan.warnings.filter((w) => w.level === 'warn' && !(w.setting === 'folders' && /is copied into the new volume/.test(w.message)) && w.setting !== 'files');
  return (
    <div className="bringin-plan rise-in">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Icon name="layers" size={15} />
        <b>{plan.project.isNew ? `New project ${plan.project.name}` : `Into ${plan.project.name}`}</b>
        {plan.server && plan.server.id !== 'local' && (
          <Badge tone="idle">
            <Icon name="server" size={11} /> on {plan.server.name}
          </Badge>
        )}
        <span className="faint" style={{ fontSize: 12 }}>
          {plan.services.length} service{plan.services.length === 1 ? '' : 's'}, started in this order
        </span>
      </div>
      {blocks.length > 0 && (
        <div className="bringin-blocks">
          <b>Can’t bring in yet</b>
          <ul>
            {blocks.map((w, i) => (
              <li key={i}>
                <b>{w.container}</b>: {w.message}
              </li>
            ))}
          </ul>
          <span className="faint">Deselect those containers, or fix what is described and review again.</span>
        </div>
      )}
      <div className="bringin-services">
        {plan.services.map((s, i) => (
          <div className="bringin-svc" key={s.containerId}>
            <div className="row" style={{ gap: 10 }}>
              <span className="bringin-order mono">{i + 1}</span>
              <ServiceGlyph icon={s.icon} name={s.slug} size={26} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="truncate">
                  <b>{s.slug}</b> <span className="faint">← {s.container}</span>
                  {!s.running && <Badge tone="idle">not running — set up, not started</Badge>}
                </div>
                <div className="faint mono truncate" style={{ fontSize: 11 }} title={s.image.pin}>
                  {s.image.ref} → pinned as {s.image.pin}
                </div>
              </div>
            </div>
            <dl className="bringin-facts">
              {(s.entrypoint || s.cmd) && (
                <>
                  <dt>Command</dt>
                  <dd className="mono">{[...(s.entrypoint ?? []), ...(s.cmd ?? [])].join(' ')}</dd>
                </>
              )}
              {(s.user || s.workdir) && (
                <>
                  <dt>Runs as</dt>
                  <dd className="mono">{[s.user && `user ${s.user}`, s.workdir && `in ${s.workdir}`].filter(Boolean).join(', ')}</dd>
                </>
              )}
              {hardeningText(s.hardening) && (
                <>
                  <dt>Security</dt>
                  <dd>kept as before: {hardeningText(s.hardening)}</dd>
                </>
              )}
              <dt>Ports</dt>
              <dd>{s.ports.length ? <>published as before: <span className="mono">{s.ports.map(portText).join(', ')}</span> (no routing change)</> : s.port ? `port ${s.port} inside the project network` : 'none (a worker)'}</dd>
              <dt>Health</dt>
              <dd>{s.health}</dd>
              {s.mounts.length > 0 && (
                <>
                  <dt>Data</dt>
                  <dd>
                    {s.mounts.map((m, j) => (
                      <div key={j} className="truncate">
                        {m.kind === 'volume' ? (
                          <>
                            <Icon name="database" size={12} /> {m.sharedFrom ? `shares ${m.dockerName} with ${m.sharedFrom}` : `takes over ${m.anonymous ? 'its anonymous volume' : m.dockerName}`} at <span className="mono">{m.mountPath}</span>
                            {m.sizeBytes !== null && !m.sharedFrom ? <span className="faint"> · {formatBytes(m.sizeBytes)}</span> : null}
                          </>
                        ) : m.kind === 'host' ? (
                          <>
                            <Icon name="folder" size={12} /> host folder <span className="mono">{m.hostPath}</span> at <span className="mono">{m.mountPath}</span>
                            {m.readOnly ? ' (read-only)' : ''}
                          </>
                        ) : m.kind === 'file' ? (
                          <>
                            <Icon name="edit" size={12} /> copies the file <span className="mono">{m.hostPath}</span> into its config files at <span className="mono">{m.mountPath}</span>
                            {m.readOnly ? ' (read-only)' : ''}
                            <span className="faint"> · {m.sizeBytes !== null ? formatBytes(m.sizeBytes) : 'size unknown'}{m.mode ? `, mode ${m.mode}` : ''}</span>
                          </>
                        ) : m.kind === 'copy' ? (
                          <>
                            <Icon name="database" size={12} /> {m.sharedFrom ? `shares ${m.sharedFrom}'s copy of` : 'copies'} <span className="mono">{m.hostPath}</span> into <b>{m.name}</b> at <span className="mono">{m.mountPath}</span>
                            {m.readOnly ? ' (read-only)' : ''}
                            {m.sizeBytes !== null && !m.sharedFrom ? <span className="faint"> · {formatBytes(m.sizeBytes)}</span> : null}
                          </>
                        ) : (
                          <span className="faint">
                            {m.what} at {m.mountPath} — not kept
                          </span>
                        )}
                      </div>
                    ))}
                  </dd>
                </>
              )}
              {s.env.length > 0 && (
                <>
                  <dt>Variables</dt>
                  <dd>
                    {s.env.map((e) => (
                      <span key={e.key} className="bringin-env mono">
                        {e.secret && <Icon name="lock" size={10} />}
                        {e.key}
                      </span>
                    ))}
                  </dd>
                </>
              )}
              {(s.aliases.length > 0 || s.dependsOn.length > 0) && (
                <>
                  <dt>Names</dt>
                  <dd>
                    {s.aliases.length > 0 && <>also reachable as {s.aliases.join(', ')}</>}
                    {s.dependsOn.length > 0 && <>{s.aliases.length ? ' · ' : ''}after {s.dependsOn.join(', ')}</>}
                  </dd>
                </>
              )}
            </dl>
          </div>
        ))}
      </div>
      {(plan.folders?.length ?? 0) > 0 && <FoldersView plan={plan} busy={busy} onChoose={onChoose} />}
      {warns.length > 0 && (
        <ul className="compose-warnings">
          {warns.map((w, i) => (
            <li key={i}>
              <b>{w.service}</b>: {w.message}
            </li>
          ))}
        </ul>
      )}
      <div className="bringin-steps-preview">
        <div className="label">What happens</div>
        <ol>
          {plan.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        {plan.backups.where && <div className="faint" style={{ fontSize: 12 }}>Backups go to {plan.backups.destination}{plan.backups.from ? ` (streamed from ${plan.backups.from})` : ''}: <span className="mono">{plan.backups.where}</span> (listed in each service’s Backups tab).</div>}
      </div>
    </div>
  );
}

/** The bind-mounted host folders: keep each in place, or copy it into a new volume (with its size and the free space). */
function FoldersView({ plan, busy, onChoose }: { plan: Plan; busy: boolean; onChoose: (key: string, choice: FolderChoice) => void }) {
  const where = plan.server && plan.server.id !== 'local' ? plan.server.name : 'this machine';
  const copy = plan.copy;
  return (
    <div className="bringin-folders">
      <div className="label">{plan.folders!.some((f) => f.kind === 'file') ? (plan.folders!.every((f) => f.kind === 'file') ? 'Host files' : 'Host folders and files') : 'Host folders'}</div>
      {plan.folders!.map((f) => (f.kind === 'file' ? <FileChoice key={f.key} f={f} where={where} busy={busy} onChoose={onChoose} /> : (
        <div className="bringin-folder" key={f.key}>
          <div className="truncate" style={{ fontSize: 13 }}>
            <Icon name="folder" size={12} /> <span className="mono">{f.hostPath}</span> <span className="faint">→ {f.service} at</span> <span className="mono">{f.mountPath}</span>
            {f.readOnly ? <span className="faint"> (read-only)</span> : null}
          </div>
          <div className="bringin-folder-choices">
            <button type="button" className={`vol-choice ${f.choice === 'keep' ? 'on' : ''}`} disabled={busy || (!f.keep.allowed && f.choice !== 'keep')} aria-pressed={f.choice === 'keep'} onClick={() => f.choice !== 'keep' && onChoose(f.key, 'keep')}>
              <Icon name="folder" size={13} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div>Keep the folder in place</div>
                <div className="faint">{f.keep.allowed ? `the service uses ${f.hostPath} on ${where}, as before` : `not possible: ${f.keep.reason}`}</div>
              </div>
            </button>
            <button type="button" className={`vol-choice ${f.choice === 'copy' ? 'on' : ''}`} disabled={busy || (!f.copy.allowed && f.choice !== 'copy')} aria-pressed={f.choice === 'copy'} onClick={() => f.choice !== 'copy' && onChoose(f.key, 'copy')}>
              <Icon name="database" size={13} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div>Copy into a volume</div>
                <div className="faint">
                  {!f.copy.allowed
                    ? `not possible: ${f.copy.reason}`
                    : f.choice !== 'copy'
                      ? `a new Servify volume on ${where}, filled while the container is stopped`
                      : f.sharedFrom
                        ? `shares ${f.sharedFrom}'s copy (${f.volumeName})`
                        : `new volume ${f.volumeName}: ${f.sizeBytes === null ? 'size unknown' : formatBytes(f.sizeBytes)}${f.files !== null ? `, ${f.files.toLocaleString()} files and folders` : ''}${f.freeBytes !== null ? ` · ${formatBytes(f.freeBytes)} free on the Docker disk` : ''}`}
                </div>
              </div>
            </button>
          </div>
        </div>
      )))}
      {plan.copyFiles && (
        <div className="faint" style={{ fontSize: 12 }}>
          Copied files are read while the containers are stopped and kept by Servify (encrypted) as config files of the new services: Servify puts them back at the same path on every start, so changes the app writes to them inside the container don’t survive a redeploy — edit them in the service’s settings (Files) instead. The original files are left untouched.
        </div>
      )}
      {copy && (
        <div className="faint" style={{ fontSize: 12 }}>
          Copies are taken while the containers are stopped ({copy.bytes !== null ? `${formatBytes(copy.bytes)} in all` : 'size unknown'}
          {copy.freeBytes !== null ? `, ${formatBytes(copy.freeBytes)} free${copy.reserveBytes ? `, ${formatBytes(copy.reserveBytes)} kept in reserve` : ''}` : ''}), so they add to the downtime. From then on the service uses the volume: other programs on {where} that use the old folder won’t see its changes. The original folder is left untouched — it is the way back, so the copies aren’t backed up separately — and you can delete it yourself once you are happy.
        </div>
      )}
    </div>
  );
}

/** A bind-mounted single file: keep it in place, or copy it into the new service's config files. */
function FileChoice({ f, where, busy, onChoose }: { f: Folder; where: string; busy: boolean; onChoose: (key: string, choice: FolderChoice) => void }) {
  const facts = `${f.sizeBytes === null ? 'size unknown' : formatBytes(f.sizeBytes)}${f.mode ? `, mode ${f.mode}` : ''}${f.uid != null ? `, owner ${f.uid}:${f.gid ?? 0}` : ''}`;
  return (
    <div className="bringin-folder">
      <div className="truncate" style={{ fontSize: 13 }}>
        <Icon name="edit" size={12} /> <span className="mono">{f.hostPath}</span> <span className="faint">→ {f.service} at</span> <span className="mono">{f.mountPath}</span>
        {f.readOnly ? <span className="faint"> (read-only)</span> : null}
      </div>
      <div className="bringin-folder-choices">
        <button type="button" className={`vol-choice ${f.choice === 'keep' ? 'on' : ''}`} disabled={busy || (!f.keep.allowed && f.choice !== 'keep')} aria-pressed={f.choice === 'keep'} onClick={() => f.choice !== 'keep' && onChoose(f.key, 'keep')}>
          <Icon name="folder" size={13} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div>Keep the file in place</div>
            <div className="faint">{f.keep.allowed ? `the service uses ${f.hostPath} on ${where}, as before` : `not possible: ${f.keep.reason}`}</div>
          </div>
        </button>
        <button type="button" className={`vol-choice ${f.choice === 'copy' ? 'on' : ''}`} disabled={busy || (!f.copy.allowed && f.choice !== 'copy')} aria-pressed={f.choice === 'copy'} onClick={() => f.choice !== 'copy' && onChoose(f.key, 'copy')}>
          <Icon name="download" size={13} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div>Copy into Servify</div>
            <div className="faint">{!f.copy.allowed ? `not possible: ${f.copy.reason}` : `a config file of ${f.service} at ${f.mountPath} (${facts}); the original stays untouched`}</div>
          </div>
        </button>
        {f.volume?.dockerName && (
          <button type="button" className={`vol-choice ${f.choice === 'volume' ? 'on' : ''}`} disabled={busy || (!f.volume.allowed && f.choice !== 'volume')} aria-pressed={f.choice === 'volume'} onClick={() => f.choice !== 'volume' && onChoose(f.key, 'volume')}>
            <Icon name="database" size={13} />
            <div className="grow" style={{ minWidth: 0 }}>
              <div>Copy into the volume</div>
              <div className="faint">
                {!f.volume.allowed ? `not possible: ${f.volume.reason}` : `written into the volume at ${f.volume.volumePath} (as ${f.volume.relPath}, ${facts}), so ${f.service} finds it where it was; from then on it lives in the volume. The original stays untouched`}
              </div>
            </div>
          </button>
        )}
      </div>
    </div>
  );
}

function RunView({ runId, onClose, onBack }: { runId: string; onClose: () => void; onBack: () => void }) {
  const [run, setRun] = useState<Run | null>(null);
  const [removing, setRemoving] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const r = await api.get<Run>(`/migrate/runs/${runId}`);
        if (stop) return;
        setRun(r);
        if (live(r)) timer.current = window.setTimeout(tick, 1500);
        else {
          void loadProjects();
          // Waiting for an offline server: the rollback finishes by itself once it is back.
          if (r.resumeWhenOnline) timer.current = window.setTimeout(tick, 5000);
        }
      } catch (e) {
        if (!stop) toastError(e, 'Could not read the progress');
      }
    };
    void tick();
    return () => {
      stop = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [runId]);
  if (!run) return <div className="faint">Loading…</div>;
  const left = run.containers.filter((c) => !c.removed);
  const removeOld = async () => {
    const ok = await confirmDialog({
      title: `Remove ${left.length} old container${left.length === 1 ? '' : 's'}?`,
      body: <>This deletes {left.map((c) => c.name).join(', ')} with Docker. Their volumes stay — Servify uses them now. There is no way back to the old containers afterwards.</>,
      confirm: 'Remove them',
      danger: true,
    });
    if (!ok) return;
    setRemoving(true);
    try {
      const r = await api.post<{ removed: string[]; problems: string[]; compose: { hint: string } | null; migration: Run }>(`/migrate/runs/${run.id}/remove-old`);
      setRun(r.migration);
      setHint(r.compose?.hint ?? null);
      toast({ title: `Removed ${r.removed.length} old container${r.removed.length === 1 ? '' : 's'}`, body: r.problems[0], tone: r.problems.length ? 'warn' : 'ok' });
    } catch (e) {
      toastError(e, 'Could not remove the old containers');
    } finally {
      setRemoving(false);
    }
  };
  return (
    <div className="bringin-run rise-in">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <b>{run.projectName}</b>
        {run.nodeId && run.nodeId !== 'local' && run.serverName && (
          <span className="faint" style={{ fontSize: 12 }}>
            <Icon name="server" size={11} /> {run.serverName}
          </span>
        )}
        <Badge tone={run.status === 'done' ? 'ok' : run.status === 'rolled-back' ? 'warn' : run.status === 'failed' ? 'err' : 'build'} live={live(run)}>
          {{ running: 'bringing in…', 'rolling-back': 'putting things back…', done: 'done', 'rolled-back': 'rolled back', failed: 'rollback had problems' }[run.status]}
        </Badge>
      </div>
      <ol className="bringin-steps">
        {run.steps.map((s) => (
          <li key={s.key} data-status={s.status}>
            <span className="bringin-step-icon">
              <Icon name={stepIcon[s.status]} size={13} className={s.status === 'running' ? 'spin' : ''} />
            </span>
            <div className="grow" style={{ minWidth: 0 }}>
              <div>{s.label}</div>
              {s.detail && <div className="faint" style={{ fontSize: 12, wordBreak: 'break-word' }}>{s.detail}</div>}
            </div>
          </li>
        ))}
      </ol>
      {(run.copies?.length ?? 0) > 0 && (
        <ul className="bringin-copies">
          {run.copies!.map((c) => (
            <li key={c.key} data-status={c.status}>
              <Icon name={c.status === 'done' ? 'check' : c.status === 'deleted' ? 'trash' : c.status === 'pending' ? 'dot' : 'refresh'} size={12} className={['creating', 'copying', 'verifying'].includes(c.status) && live(run) ? 'spin' : ''} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="truncate">
                  <span className="mono">{c.hostPath}</span> → <b>{c.name}</b> <span className="faint">({c.service} at {c.mountPath})</span>
                </div>
                <div className="faint">
                  {c.status === 'deleted' ? 'copy deleted — the folder is untouched' : c.status === 'pending' ? (c.sharedFrom ? `shares ${c.sharedFrom}'s copy` : 'waiting') : (c.detail ?? c.status)}
                  {c.status === 'copying' && c.copiedBytes !== null && c.sizeBytes ? ` (${Math.min(100, Math.round((c.copiedBytes / c.sizeBytes) * 100))}%)` : ''}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(run.fileCopies?.length ?? 0) > 0 && (
        <ul className="bringin-copies">
          {run.fileCopies!.map((c) => (
            <li key={c.key} data-status={c.status}>
              <Icon name={c.status === 'done' ? 'check' : 'dot'} size={12} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="truncate">
                  <span className="mono">{c.hostPath}</span> → <b>{c.service}</b> <span className="faint">config file at {c.mountPath}</span>
                </div>
                <div className="faint">{c.status === 'pending' ? 'waiting' : c.detail}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {run.error && (
        <div className="bringin-blocks">
          <b>{run.status === 'running' ? 'Problem' : 'It didn’t work'}</b>
          <div>{run.error}</div>
          {run.status === 'rolled-back' && <div className="faint">Nothing was lost: the new services were removed, the volumes released{run.copies?.length ? ', the copied volumes deleted (the original folders were never touched)' : ''}{run.fileCopies?.length ? ', the copied files went with the services (the original files were never touched)' : ''}, and the old containers run again as before.</div>}
          {run.rollbackProblems.length > 0 && (
            <div>
              {run.resumeWhenOnline ? 'Waiting for the server:' : 'Check these by hand:'} <ul>{run.rollbackProblems.map((p, i) => <li key={i}>{p}</li>)}</ul>
            </div>
          )}
        </div>
      )}
      {run.status === 'done' && (
        <div className="bringin-done">
          <div className="label">Now in Servify{run.nodeId && run.nodeId !== 'local' && run.serverName ? `, running on ${run.serverName}` : ''}</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Button size="sm" variant="primary" iconRight="arrowRight" onClick={() => { onClose(); navigate(projectPath(run.projectSlug ?? run.projectName)); }}>
              Open {run.projectName}
            </Button>
            {run.services.map((s) => (
              <Button key={s.id} size="sm" iconRight="arrowRight" onClick={() => { onClose(); navigate(projectPath(run.projectSlug ?? run.projectName, s.slug)); }}>
                {s.slug}
              </Button>
            ))}
          </div>
          {run.backups.length > 0 && (
            <div className="faint" style={{ fontSize: 12 }}>
              Backups taken before the start: {run.backups.map((b) => `${b.service} → ${b.where ?? b.destination}${b.sizeBytes ? ` (${formatBytes(b.sizeBytes)})` : ''}`).join('; ')}
            </div>
          )}
          {left.length > 0 ? (
            <div className="bringin-old">
              <div>
                The old containers ({left.map((c) => c.name).join(', ')}) are stopped with restart policy “no”. Once you are happy, remove them — their volumes stay{run.copies?.some((c) => c.status === 'done' && !c.sharedFrom) ? `, and so do the original host folders (${[...new Set(run.copies.filter((c) => !c.sharedFrom).map((c) => c.hostPath))].join(', ')}): Servify uses its copies now, so delete those folders yourself when you no longer need them` : ''}. Until then, don’t start them or run <code className="inline-code">docker compose up</code> there: they would use the same data as Servify.
              </div>
              <Button variant="danger" icon="trash" loading={removing} onClick={() => void removeOld()}>
                Remove the old containers
              </Button>
            </div>
          ) : (
            <div className="faint" style={{ fontSize: 12 }}>The old containers are removed.</div>
          )}
          {(hint || (!left.length && run.group?.kind === 'compose')) && (
            <div className="bringin-hint">
              <span className="faint">To remove the rest of the Compose project (its network) — without <code className="inline-code">-v</code>, the volumes belong to Servify now:</span>
              <div className="row" style={{ gap: 6 }}>
                <code className="inline-code grow truncate">{`cd ${run.group?.workingDir ?? '<compose folder>'} && docker compose down`}</code>
                <CopyButton text={`cd ${run.group?.workingDir ?? '.'} && docker compose down`} />
              </div>
            </div>
          )}
        </div>
      )}
      <details className="bringin-log">
        <summary className="faint">Details</summary>
        <pre className="mono">{run.log.join('\n')}</pre>
      </details>
      <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
        {!live(run) && (
          <Button variant="ghost" onClick={onBack}>
            Bring in more
          </Button>
        )}
        <Button variant={live(run) ? 'ghost' : 'primary'} onClick={onClose}>
          {live(run) ? 'Hide (keeps running)' : 'Close'}
        </Button>
      </div>
    </div>
  );
}
