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
  | { kind: 'dropped'; what: string; mountPath: string };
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
};
type Warning = { container: string; service: string; level: 'warn' | 'block'; setting: string; message: string };
type ServerRef = { id: string; name: string; online: boolean };
type Plan = { server?: ServerRef; project: { id: string | null; name: string; slug: string; isNew: boolean }; group: { kind: string; name: string; workingDir: string | null } | null; services: Planned[]; warnings: Warning[]; blocked: boolean; backups: { destination: string; where: string | null; from?: string | null }; steps: string[] };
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
const portText = (p: { host: number | null; container: number; protocol: string; hostIp?: string | null }) => `${p.hostIp ? `${p.hostIp}:` : ''}${p.host ?? '?'}→${p.container}${p.protocol === 'udp' ? '/udp' : ''}`;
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

  const review = async () => {
    setBusy(true);
    try {
      const p = await api.post<Plan>('/migrate/plan', { containers: [...picked], ...onServer, ...(target === 'new' ? { name: name.trim() || suggested } : { project: target }), skipBackup: !backup });
      setPlan(p);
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
          The old containers are stopped (not removed) while Servify takes over their volumes and ports, so they are offline for a moment{backup ? ' — and during the volume backup' : ''}. If anything fails, everything is put back and the old containers start again.
        </>
      ),
      confirm: 'Bring them in',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api.post<Run>('/migrate', { containers: plan.services.map((s) => s.containerId), ...(plan.server && plan.server.id !== 'local' ? { server: plan.server.id } : {}), ...(plan.project.isNew ? { name: plan.project.name } : { project: plan.project.id }), skipBackup: !backup });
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
            Move containers that run outside Servify (an old <code className="inline-code">docker compose</code> or <code className="inline-code">docker run</code>) into a project — same image, same ports, same data, nothing copied.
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
              <Button variant="primary" icon="eye" loading={busy} disabled={!picked.size} onClick={() => void review()}>
                Review the plan{picked.size ? ` (${picked.size})` : ''}
              </Button>
            </div>
          </>
        )}

        {stage === 'plan' && plan && <PlanView plan={plan} />}
        {stage === 'plan' && plan && (
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <Button variant="ghost" icon="chevronLeft" onClick={() => setStage('list')}>
              Back
            </Button>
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

function PlanView({ plan }: { plan: Plan }) {
  const blocks = plan.warnings.filter((w) => w.level === 'block');
  const warns = plan.warnings.filter((w) => w.level === 'warn');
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
      {run.error && (
        <div className="bringin-blocks">
          <b>{run.status === 'running' ? 'Problem' : 'It didn’t work'}</b>
          <div>{run.error}</div>
          {run.status === 'rolled-back' && <div className="faint">Nothing was lost: the new services were removed, the volumes released, and the old containers run again as before.</div>}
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
                The old containers ({left.map((c) => c.name).join(', ')}) are stopped with restart policy “no”. Once you are happy, remove them — their volumes stay. Until then, don’t start them or run <code className="inline-code">docker compose up</code> there: they would use the same data as Servify.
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
