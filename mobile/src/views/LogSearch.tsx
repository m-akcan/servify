import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSession, useNav } from '../session.tsx';
import { Icon, Live, Spinner, TopBar, toast, toastError } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { openStream } from '../lib/stream.ts';
import { ApiError } from '../lib/client.ts';
import type { ProjectListItem } from '../../../web/src/lib/types.ts';

/**
 * Search across every service's logs (Servify 0.5+): words in any order, "exact text" in quotes, filters for level,
 * stream, time and services; tap a line for the lines around it; Live adds new matching lines on top.
 */

type Level = 'error' | 'warn';
type Hit = { k?: number; id: number | null; ts: number; serviceId: string; serviceName: string; projectName: string; replica: number; stream: 'stdout' | 'stderr'; level: Level | null; text: string };
type Result = { hits: Hit[]; next: number | null; done: boolean; tookMs: number };
type CtxLine = { id: number; ts: number; text: string; level: Level | null };
type Ctx = { before: CtxLine[]; line: CtxLine; after: CtxLine[] };

const RANGES = [
  { key: '1h', label: '1 h', ms: 3600_000 },
  { key: '24h', label: '24 h', ms: 86400_000 },
  { key: '7d', label: '7 days', ms: 0 },
] as const;
const PAGE = 60;
/** A stable React key per hit as it arrives (live hits have no id yet; rows keep their open state as new ones come in). */
let seq = 0;
const keyed = (arr: Hit[]) => arr.map((h) => ({ ...h, k: ++seq }));

function matcher(q: string): RegExp | null {
  const terms: string[] = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) if (m[1] ?? m[2]) terms.push((m[1] ?? m[2]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return terms.length ? new RegExp(terms.join('|'), 'gi') : null;
}
function marked(text: string, re: RegExp | null): ReactNode {
  if (!re) return text;
  const out: ReactNode[] = [];
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text), n = 0; m && n < 30; m = re.exec(text), n++) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    out.push(text.slice(last, m.index), <mark key={m.index}>{m[0]}</mark>);
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}
const when = (ts: number) => (Date.now() - ts > 86400_000 ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : new Date(ts).toLocaleTimeString());

export function LogSearch() {
  const { api, server, token } = useSession();
  const nav = useNav();
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [level, setLevel] = useState<'' | Level>('');
  const [stream, setStream] = useState<'' | 'stdout' | 'stderr'>('');
  const [range, setRange] = useState<(typeof RANGES)[number]['key']>('24h');
  const [picked, setPicked] = useState<string[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [live, setLive] = useState(false);
  const [liveOn, setLiveOn] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const [res, setRes] = useState<Result | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'unsupported'>('loading');
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const gen = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 400);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => {
    void api.get<ProjectListItem[]>('/projects').then(setProjects, () => {});
  }, [api]);

  const params = useCallback(
    (extra: Record<string, string | number | undefined> = {}) => {
      const p = new URLSearchParams();
      if (q) p.set('q', q);
      if (picked.length) p.set('services', picked.join(','));
      if (level) p.set('level', level);
      if (stream) p.set('stream', stream);
      const r = RANGES.find((x) => x.key === range)!;
      if (r.ms) p.set('since', String(Date.now() - r.ms));
      for (const [k, v] of Object.entries(extra)) if (v !== undefined) p.set(k, String(v));
      return p.toString();
    },
    [q, picked, level, stream, range],
  );

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const r = await api.get<Result>(`/logs/search?${params({ limit: PAGE })}`);
      if (g !== gen.current) return;
      setRes(r);
      setHits(keyed(r.hits));
      setOpen(null);
      setState('ready');
    } catch (e) {
      if (g !== gen.current) return;
      if (e instanceof ApiError && e.status === 404 && !/not found:/.test(e.message)) return setState('unsupported');
      setError((e as Error).message);
      setState('error');
    }
  }, [api, params]);
  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (!res?.next || loadingMore) return;
    setLoadingMore(true);
    const g = gen.current;
    try {
      const r = await api.get<Result>(`/logs/search?${params({ limit: PAGE, before: res.next })}`);
      if (g !== gen.current) return;
      setRes(r);
      setHits((h) => [...h, ...keyed(r.hits)]);
    } catch (e) {
      toastError(e);
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!live) return;
    return openStream(
      server.url,
      token,
      `/logs/search/stream?${params()}`,
      { hits: (arr: Hit[]) => setHits((h) => [...keyed([...arr].reverse()), ...h].slice(0, 600)) },
      { onState: setLiveOn },
    );
  }, [live, server.url, token, params]);

  const re = useMemo(() => matcher(q), [q]);
  const names = projects.flatMap((p) => p.services.filter((s) => picked.includes(s.id)).map((s) => s.name));
  const filtered = !!(q || level || stream || picked.length);

  return (
    <>
      <TopBar
        title="Search logs"
        onBack={nav.back}
        sub={
          <span className="row" style={{ gap: 10 }}>
            {live ? <Live on={liveOn} /> : <span>All services</span>}
            <span className="ellipsis">{server.label}</span>
          </span>
        }
      />
      <PullScroll onRefresh={load} className="scroll rq-scroll">
        <div className="rq">
          <div className="rq-search">
            <Icon name="search" size={15} />
            <input
              className="rq-input"
              type="search"
              inputMode="search"
              placeholder='Words, or "exact text"'
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && setQ(query.trim())}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Search logs"
            />
            {query && (
              <button className="rq-clear" aria-label="Clear search" onClick={() => setQuery('')}>
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
          <div className="rq-chips">
            <button className="chip-btn" aria-pressed={live} onClick={() => setLive((v) => !v)}>
              <i className="ls-live-dot" data-on={live && liveOn} />
              Live
            </button>
            <span className="rq-sep" />
            {(['', 'error', 'warn'] as const).map((l) => (
              <button key={l || 'all'} className="chip-btn" aria-pressed={level === l} onClick={() => setLevel(l)} style={l ? { ['--tone' as any]: l === 'error' ? 'var(--err)' : 'var(--warn)' } : undefined}>
                {l && <i className="rq-dot" />}
                {l === '' ? 'All' : l === 'error' ? 'Errors' : 'Warnings'}
              </button>
            ))}
            <span className="rq-sep" />
            {RANGES.map((r) => (
              <button key={r.key} className="chip-btn" aria-pressed={range === r.key} onClick={() => setRange(r.key)}>
                {r.label}
              </button>
            ))}
            <span className="rq-sep" />
            {(['stdout', 'stderr'] as const).map((s) => (
              <button key={s} className="chip-btn mono" aria-pressed={stream === s} onClick={() => setStream(stream === s ? '' : s)}>
                {s}
              </button>
            ))}
          </div>
          <button className="ls-svc-toggle" aria-expanded={showPicker} onClick={() => setShowPicker((v) => !v)}>
            <Icon name="layers" size={14} />
            <span className="grow ellipsis">{picked.length === 0 ? 'All services' : names.length === 1 ? names[0] : `${picked.length} services`}</span>
            {picked.length > 0 && (
              <span
                className="link"
                onClick={(e) => {
                  e.stopPropagation();
                  setPicked([]);
                }}
              >
                Clear
              </span>
            )}
            <Icon name={showPicker ? 'chevronUp' : 'chevronDown'} size={14} />
          </button>
          {showPicker && (
            <div className="card ls-picker">
              {projects.filter((p) => p.services.length).map((p) => (
                <div key={p.id} className="ls-picker-proj">
                  <div className="label">{p.name}</div>
                  <div className="ls-picker-chips">
                    {p.services.map((s) => {
                      const on = picked.includes(s.id);
                      return (
                        <button key={s.id} className="chip-btn" aria-pressed={on} onClick={() => setPicked(on ? picked.filter((x) => x !== s.id) : [...picked, s.id])}>
                          {s.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {state === 'loading' ? (
            <div className="empty">
              <Spinner />
            </div>
          ) : state === 'unsupported' ? (
            <div className="card empty rq-empty">
              <b>This Servify can't search all logs yet</b>
              <div>Update Servify on your server to search every service's logs from here.</div>
            </div>
          ) : state === 'error' ? (
            <div className="error" role="alert">
              <Icon name="alert" size={16} />
              <div>{error}</div>
            </div>
          ) : hits.length === 0 ? (
            <div className="card empty rq-empty">
              {filtered ? 'No lines match in this time range.' : 'No logs yet. Running services write their output here.'}
              {filtered && range !== '7d' && (
                <button className="link" style={{ alignSelf: 'center' }} onClick={() => setRange('7d')}>
                  Search all 7 days
                </button>
              )}
            </div>
          ) : (
            <div className="card ls-list">
              {hits.map((h) => {
                const key = String(h.k);
                return <HitRow key={key} hit={h} re={re} open={open === key} onToggle={() => setOpen(open === key ? null : key)} />;
              })}
            </div>
          )}

          {state === 'ready' && hits.length > 0 && (
            <div className="rq-more">
              {res && !res.done ? (
                <button className="chip-btn" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? <Spinner /> : 'Older matches'}
                </button>
              ) : (
                <span className="faint">That's everything{filtered ? ' that matches' : ''}.</span>
              )}
            </div>
          )}
        </div>
      </PullScroll>
    </>
  );
}

function HitRow({ hit, re, open, onToggle }: { hit: Hit; re: RegExp | null; open: boolean; onToggle: () => void }) {
  const { api } = useSession();
  const [ctx, setCtx] = useState<Ctx | null>(null);
  useEffect(() => {
    if (!open || ctx) return;
    const p = new URLSearchParams({ before: '6', after: '6' });
    if (hit.id != null) p.set('id', String(hit.id));
    else {
      p.set('service', hit.serviceId);
      p.set('ts', String(hit.ts));
      p.set('stream', hit.stream);
      p.set('replica', String(hit.replica));
      if (hit.text.length < 2000) p.set('text', hit.text);
    }
    api.get<Ctx>(`/logs/context?${p}`).then(setCtx, toastError);
  }, [open, ctx, api, hit]);
  return (
    <div className="ls-item" data-open={open || undefined}>
      <button className="ls-row" aria-expanded={open} onClick={onToggle}>
        <div className="ls-row-head">
          <span className="ls-svc ellipsis">{hit.serviceName}</span>
          <span className="faint ellipsis">{hit.projectName}</span>
          <span className="grow" />
          <span className="faint mono">{when(hit.ts)}</span>
        </div>
        <div className="ls-text mono" data-level={hit.level ?? undefined}>
          {marked(hit.text, re)}
        </div>
      </button>
      {open && (
        <div className="ls-ctx mono">
          {!ctx ? (
            <Spinner />
          ) : (
            [...ctx.before, ctx.line, ...ctx.after].map((l) => (
              <div key={l.id} className="ls-ctx-line" data-hit={l.id === ctx.line.id || undefined} data-level={l.level ?? undefined}>
                <span className="ts">{new Date(l.ts).toLocaleTimeString()}</span>
                {l.id === ctx.line.id ? marked(l.text, re) : l.text}
              </div>
            ))
          )}
          <div className="ls-ctx-foot">
            <span className="faint">
              #{hit.replica} · {hit.stream}
            </span>
            <span className="grow" />
            <button
              className="chip-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(hit.text).then(() => toast('Line copied'), () => toast('Could not copy', 'err'));
              }}
            >
              <Icon name="copy" size={13} />
              Copy
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
