import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, sse } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import { navigate, projectPath } from '../lib/router.ts';
import { clock, copy } from '../lib/format.ts';
import type { ProjectListItem } from '../lib/types.ts';
import { Icon } from '../components/Icon.tsx';
import { ProjectMark } from '../components/ProjectMark.tsx';
import { Kbd, Segmented, Switch, Tooltip, toast, toastError } from '../components/ui.tsx';

// ───────────────────────────── data ─────────────────────────────

type Level = 'error' | 'warn';
type Hit = {
  /** A stable React key per hit as it arrives (live hits have no id yet). */
  k?: number;
  id: number | null;
  ts: number;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  projectId: string;
  projectName: string;
  deploymentId: string;
  replica: number;
  stream: 'stdout' | 'stderr';
  level: Level | null;
  text: string;
};
type Result = { hits: Hit[]; next: number | null; done: boolean; searchedTo: number | null; tookMs: number; method: 'index' | 'scan' | 'mixed' };
type CtxLine = { id: number; ts: number; replica: number; stream: string; text: string; level: Level | null };
type Ctx = { before: CtxLine[]; line: CtxLine; after: CtxLine[] };

const RANGES = [
  { value: '15m', label: '15 min', ms: 15 * 60_000 },
  { value: '1h', label: '1 hour', ms: 3600_000 },
  { value: '6h', label: '6 hours', ms: 6 * 3600_000 },
  { value: '24h', label: '24 hours', ms: 86400_000 },
  { value: '7d', label: '7 days', ms: 0 },
] as const;
type Range = (typeof RANGES)[number]['value'];

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const PAGE = 100;
const LIVE_MAX = 500;
let seq = 0;
const keyed = (arr: Hit[]) => arr.map((h) => ({ ...h, k: ++seq }));

/** The same words and "phrases" the server looks for, to mark them in the results. */
function matcher(q: string, regex: boolean): RegExp | null {
  if (!q.trim()) return null;
  try {
    if (regex) return new RegExp(q, 'gi');
    const terms: string[] = [];
    for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) if (m[1] ?? m[2]) terms.push((m[1] ?? m[2]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return terms.length ? new RegExp(terms.join('|'), 'gi') : null;
  } catch {
    return null;
  }
}

function marked(text: string, re: RegExp | null): ReactNode {
  const t = text.replace(ANSI, '');
  if (!re) return t;
  const out: ReactNode[] = [];
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(t), n = 0; m && n < 50; m = re.exec(t), n++) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    out.push(t.slice(last, m.index), <mark key={m.index}>{m[0]}</mark>);
    last = m.index + m[0].length;
  }
  out.push(t.slice(last));
  return out;
}

/** Remembered per browser: the filters, not the search text. */
function saved<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`servify:logs:${key}`);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try {
    localStorage.setItem(`servify:logs:${key}`, JSON.stringify(v));
  } catch {}
}

// "/" anywhere (not while typing) opens this page with the search box focused.
let focusOnMount = false;
if (typeof window !== 'undefined')
  window.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || location.pathname === '/logs') return;
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    e.preventDefault();
    focusOnMount = true;
    navigate('/logs');
  });

// ───────────────────────────── page ─────────────────────────────

export function LogsView() {
  const projects = useStore((s) => s.projects);
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') ?? '');
  const [regex, setRegex] = useState(false);
  const [picked, setPicked] = useState<string[]>(() => saved('services', [] as string[]));
  const [level, setLevel] = useState<'' | Level>(() => saved('level', ''));
  const [stream, setStream] = useState<'' | 'stdout' | 'stderr'>(() => saved('stream', ''));
  const [range, setRange] = useState<Range>(() => saved('range', '24h'));
  const [grouped, setGrouped] = useState<boolean>(() => saved('grouped', false));
  const [live, setLive] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [hits, setHits] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveCount, setLiveCount] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  useEffect(() => save('services', picked), [picked]);
  useEffect(() => save('level', level), [level]);
  useEffect(() => save('stream', stream), [stream]);
  useEffect(() => save('range', range), [range]);
  useEffect(() => save('grouped', grouped), [grouped]);

  // "/" focuses the search box (anywhere on the page, unless typing elsewhere).
  useEffect(() => {
    if (focusOnMount) {
      focusOnMount = false;
      inputRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.shiftKey || e.metaKey || e.ctrlKey || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Services that no longer exist drop out of the filter.
  const known = useMemo(() => new Set(projects.flatMap((p) => p.services.map((s) => s.id))), [projects]);
  const services = picked.filter((id) => known.has(id) || !projects.length);

  const params = (extra: Record<string, string | number | undefined> = {}) => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (regex) p.set('regex', '1');
    if (services.length) p.set('services', services.join(','));
    if (level) p.set('level', level);
    if (stream) p.set('stream', stream);
    const r = RANGES.find((x) => x.value === range)!;
    if (r.ms) p.set('since', String(Date.now() - r.ms));
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) p.set(k, String(v));
    return p.toString();
  };

  const run = async (before?: number) => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const r = await api.get<Result>(`/logs/search?${params({ limit: PAGE, before })}`);
      if (my !== seq.current) return;
      setRes(r);
      setHits((prev) => (before ? [...prev, ...keyed(r.hits)] : keyed(r.hits)));
      if (!before) setLiveCount(0);
    } catch (e) {
      if (my !== seq.current) return;
      setError((e as Error).message);
      if (!before) setHits([]);
      setRes(null);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  };

  // Search as you type (debounced); filters apply at once.
  const key = `${q}|${regex}|${services.join(',')}|${level}|${stream}|${range}`;
  useEffect(() => {
    const t = setTimeout(() => void run(), q ? 250 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Live: new matching lines on top.
  useEffect(() => {
    if (!live) return;
    const stop = sse(`/logs/search/stream?${params()}`, {
      hits: (arr: Hit[]) => {
        const fresh = keyed([...arr].reverse());
        setLiveCount((n) => n + fresh.length);
        setHits((prev) => [...fresh, ...prev].slice(0, Math.max(LIVE_MAX, prev.length)));
      },
    });
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, key]);

  const re = useMemo(() => matcher(q, regex), [q, regex]);
  const byProject = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const groups = useMemo(() => {
    if (!grouped) return null;
    const m = new Map<string, Hit[]>();
    for (const h of hits) {
      const g = m.get(h.serviceId);
      if (g) g.push(h);
      else m.set(h.serviceId, [h]);
    }
    return [...m.values()];
  }, [hits, grouped]);

  return (
    <div className="page logsearch-page" data-scroll-root>
      <div className="page-inner">
        <div className="rise-in">
          <div className="label">All services</div>
          <h1 className="h1" style={{ marginTop: 6 }}>
            Logs
          </h1>
          <p className="muted" style={{ maxWidth: 660, marginTop: 8 }}>
            Search the output of every service at once. Words can appear in any order; put "exact text" in quotes. Logs are kept for 7 days.
          </p>
        </div>

        <div className="ls-searchbar rise-in" style={{ animationDelay: '40ms' }}>
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') (e.target as HTMLInputElement).blur();
              if (e.key === 'Enter') void run();
            }}
            placeholder={regex ? 'Regular expression, e.g. timeout after \\d+s' : 'Search every service… e.g. timeout "user 42"'}
            spellCheck={false}
            aria-label="Search logs"
          />
          {loading && <span className="ls-spin" aria-hidden />}
          {!q && <Kbd>/</Kbd>}
          <Tooltip label={regex ? 'Regular expression on — click for plain text' : 'Use a regular expression'}>
            <button className={`btn btn-ghost btn-sm ls-regex ${regex ? 'active' : ''}`} onClick={() => setRegex((v) => !v)} aria-pressed={regex} aria-label="Regular expression">
              .*
            </button>
          </Tooltip>
          <span className="ls-live">
            <Switch checked={live} onChange={setLive} label="Live" />
            <span className={live ? 'ls-live-on' : 'faint'}>Live</span>
          </span>
        </div>

        <div className="ls-filters rise-in" style={{ animationDelay: '60ms' }}>
          <ServicePicker projects={projects} picked={services} onChange={setPicked} />
          <Segmented size="sm" value={level || 'all'} onChange={(v) => setLevel(v === 'all' ? '' : v)} options={[{ value: 'all', label: 'All levels' }, { value: 'error', label: 'Errors' }, { value: 'warn', label: 'Warnings' }]} />
          <Segmented size="sm" value={stream || 'all'} onChange={(v) => setStream(v === 'all' ? '' : v)} options={[{ value: 'all', label: 'Both' }, { value: 'stdout', label: 'stdout' }, { value: 'stderr', label: 'stderr' }]} />
          <select className="select ls-range" value={range} onChange={(e) => setRange(e.target.value as Range)} aria-label="Time range">
            {RANGES.map((r) => (
              <option key={r.value} value={r.value}>
                Last {r.label}
              </option>
            ))}
          </select>
          <div className="spacer" />
          <Segmented size="sm" value={grouped ? 'grouped' : 'flat'} onChange={(v) => setGrouped(v === 'grouped')} options={[{ value: 'flat', label: 'Newest first' }, { value: 'grouped', label: 'By service' }]} />
        </div>

        <div className="ls-status faint">
          {error ? (
            <span className="ls-error">{error}</span>
          ) : res ? (
            <>
              {hits.length === 0 ? 'No matching lines' : `${hits.length}${res.done ? '' : '+'} line${hits.length === 1 ? '' : 's'}`}
              {` · ${res.tookMs} ms`}
              {res.method !== 'index' && q.trim() && !regex && q.trim().length < 3 ? ' · words of 3+ letters search faster' : ''}
              {live && liveCount > 0 && ` · ${liveCount} new while live`}
            </>
          ) : (
            'Searching…'
          )}
        </div>

        <div className="ls-results card rise-in" style={{ animationDelay: '80ms' }}>
          {hits.length === 0 && !loading && !error ? (
            <div className="ls-empty">
              <Icon name="logs" size={20} />
              <div>{q || level || stream || services.length ? 'Nothing matches in this time range.' : 'No logs yet. Running services write their output here.'}</div>
              {(q || level || stream || services.length > 0) && range !== '7d' && (
                <button className="link" onClick={() => setRange('7d')}>
                  Search all 7 days
                </button>
              )}
            </div>
          ) : groups ? (
            groups.map((g) => (
              <div key={g[0].serviceId} className="ls-group">
                <div className="ls-group-head">
                  <ServiceBadge hit={g[0]} project={byProject.get(g[0].projectId)} />
                  <span className="faint">
                    {g.length} line{g.length === 1 ? '' : 's'}
                  </span>
                </div>
                {g.map((h) => (
                  <HitRow key={h.k} hit={h} re={re} project={byProject.get(h.projectId)} showService={false} />
                ))}
              </div>
            ))
          ) : (
            hits.map((h) => <HitRow key={h.k} hit={h} re={re} project={byProject.get(h.projectId)} showService />)
          )}
        </div>

        {res && !res.done && hits.length > 0 && (
          <div className="ls-more">
            <button className="btn btn-sm" disabled={loading} onClick={() => void run(res.next ?? undefined)}>
              <Icon name="history" size={14} />
              Older matches
            </button>
            {res.searchedTo && hits.length < PAGE && <span className="faint">Searched back to {new Date(res.searchedTo).toLocaleString()} so far.</span>}
          </div>
        )}
      </div>
    </div>
  );
}

// ───────────────────────────── pieces ─────────────────────────────

function ServiceBadge({ hit, project }: { hit: Hit; project?: ProjectListItem }) {
  return (
    <span className="ls-svc" title={`${hit.projectName} / ${hit.serviceName}`}>
      {project ? <ProjectMark project={project} size={14} /> : <span className="crumb-dot" />}
      <span className="truncate">{hit.serviceName}</span>
    </span>
  );
}

function HitRow({ hit, re, project, showService }: { hit: Hit; re: RegExp | null; project?: ProjectListItem; showService: boolean }) {
  const [open, setOpen] = useState(false);
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [more, setMore] = useState(5);

  const load = async (n: number) => {
    try {
      const p = new URLSearchParams({ before: String(n), after: String(n) });
      if (hit.id != null) p.set('id', String(hit.id));
      else {
        p.set('service', hit.serviceId);
        p.set('ts', String(hit.ts));
        p.set('stream', hit.stream);
        p.set('replica', String(hit.replica));
        if (hit.text.length < 2000) p.set('text', hit.text);
      }
      setCtx(await api.get<Ctx>(`/logs/context?${p}`));
    } catch (e) {
      toastError(e, 'Could not load the lines around it');
    }
  };
  const toggle = () => {
    if (!open && !ctx) void load(more);
    setOpen((v) => !v);
  };
  const openService = () => {
    try {
      sessionStorage.setItem('servify:logs-focus', JSON.stringify({ serviceId: hit.serviceId, ts: hit.ts }));
    } catch {}
    navigate(projectPath(project?.slug ?? hit.projectId, hit.serviceSlug || hit.serviceId, 'logs'));
  };

  return (
    <div className={`ls-hit ${open ? 'open' : ''}`}>
      <div className="ls-row" role="button" tabIndex={0} onClick={toggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())} aria-expanded={open}>
        <span className="ls-ts mono" title={new Date(hit.ts).toLocaleString()}>
          {Date.now() - hit.ts > 86400_000 ? `${new Date(hit.ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ` : ''}
          {clock(hit.ts)}
        </span>
        {showService && <ServiceBadge hit={hit} project={project} />}
        <span className={`ls-text mono ${hit.level ?? ''}`}>{marked(hit.text, re)}</span>
        <span className="ls-actions" onClick={(e) => e.stopPropagation()}>
          <Tooltip label="Copy line">
            <button
              className="btn btn-ghost btn-sm btn-icon"
              aria-label="Copy line"
              onClick={() => {
                copy(hit.text);
                toast({ title: 'Line copied', tone: 'ok', duration: 1500 });
              }}
            >
              <Icon name="copy" size={13} />
            </button>
          </Tooltip>
          <Tooltip label="Open in the service's logs">
            <button className="btn btn-ghost btn-sm btn-icon" aria-label="Open in service logs" onClick={openService}>
              <Icon name="arrowUpRight" size={13} />
            </button>
          </Tooltip>
        </span>
      </div>
      {open && (
        <div className="ls-context mono">
          {!ctx ? (
            <div className="faint ls-ctx-line">Loading…</div>
          ) : (
            <>
              {ctx.before.length >= more && (
                <button
                  className="link ls-ctx-more"
                  onClick={() => {
                    setMore(more + 20);
                    void load(more + 20);
                  }}
                >
                  More lines
                </button>
              )}
              {[...ctx.before, ctx.line, ...ctx.after].map((l) => (
                <Fragment key={l.id}>
                  <div className={`ls-ctx-line ${l.id === ctx.line.id ? 'hit' : ''} ${l.level ?? ''}`}>
                    <span className="ls-ts">{clock(l.ts)}</span>
                    <span className="ls-ctx-text">{l.id === ctx.line.id ? marked(l.text, re) : l.text.replace(ANSI, '')}</span>
                  </div>
                </Fragment>
              ))}
              <div className="ls-ctx-foot faint">
                {hit.projectName} / {hit.serviceName} · replica #{hit.replica} · {hit.stream} · deployment {hit.deploymentId.slice(-6)}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Projects and their services as toggles; nothing picked = everything. */
function ServicePicker({ projects, picked, onChange }: { projects: ProjectListItem[]; picked: string[]; onChange: (ids: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const set = new Set(picked);
  const toggle = (ids: string[], on: boolean) => onChange(on ? [...new Set([...picked, ...ids])] : picked.filter((id) => !ids.includes(id)));
  const names = projects.flatMap((p) => p.services.filter((s) => set.has(s.id)).map((s) => s.name));
  const label = !picked.length ? 'All services' : names.length === 1 ? names[0] : `${picked.length} services`;
  return (
    <div className="ls-picker" ref={ref}>
      <button className={`btn btn-sm ${picked.length ? 'active' : ''}`} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-haspopup="listbox">
        <Icon name="layers" size={14} />
        <span className="truncate" style={{ maxWidth: 180 }}>
          {label}
        </span>
        <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div className="ls-picker-pop card" role="listbox" aria-multiselectable>
          <div className="ls-picker-top">
            <button className="link" onClick={() => onChange([])} disabled={!picked.length}>
              All services
            </button>
          </div>
          {projects.length === 0 && <div className="faint" style={{ padding: 10 }}>No projects yet.</div>}
          {projects.map((p) => {
            const ids = p.services.map((s) => s.id);
            if (!ids.length) return null;
            const all = ids.every((id) => set.has(id));
            const some = !all && ids.some((id) => set.has(id));
            return (
              <div key={p.id} className="ls-picker-proj">
                <label className="ls-picker-item proj">
                  <input type="checkbox" checked={all} ref={(el) => { if (el) el.indeterminate = some; }} onChange={(e) => toggle(ids, e.target.checked)} />
                  <ProjectMark project={p} size={14} />
                  <span className="truncate">{p.name}</span>
                </label>
                {p.services.map((s) => (
                  <label key={s.id} className="ls-picker-item">
                    <input type="checkbox" checked={set.has(s.id)} onChange={(e) => toggle([s.id], e.target.checked)} />
                    <span className="truncate">{s.name}</span>
                  </label>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
