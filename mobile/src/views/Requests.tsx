import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from '../session.tsx';
import { Icon, Spinner, toastError, useTick } from '../ui/kit.tsx';
import { PullScroll } from '../ui/pull.tsx';
import { fetchAccessPage, fmtMs, statusTone, ago, refHostOf, NoTrafficApi, type AccessEntry, type AccessFilter } from '../lib/traffic.ts';

/**
 * One service's request log (the router's access log): newest first, filtered by status class, people or bots, a
 * search over path, host, referrer and user agent, or one visitor. New requests are picked up every few seconds while
 * the list sits at the top; older ones load as you scroll down.
 */

const STATUS_FILTERS = [
  { key: '', label: 'All' },
  { key: '2xx', label: '2xx' },
  { key: '3xx', label: '3xx' },
  { key: '4xx', label: '4xx' },
  { key: '5xx', label: '5xx' },
] as const;
type Who = 'all' | 'people' | 'bots';
const PAGE = 60;
const POLL_MS = 5000;
const MAX_ROWS = 1500;

const fmtBytes = (n?: number) => (n === undefined || n < 0 ? '—' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function Requests({ id }: { id: string }) {
  const { api } = useSession();
  const [status, setStatus] = useState('');
  const [who, setWho] = useState<Who>('all');
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [visitor, setVisitor] = useState<string | null>(null);
  const [rows, setRows] = useState<AccessEntry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'unsupported'>('loading');
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const atTop = useRef(true);
  const inner = useRef<HTMLDivElement>(null);
  const gen = useRef(0);
  useTick(15_000);
  const now = Date.now();

  // Typing settles for a moment before it becomes a search.
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 400);
    return () => clearTimeout(t);
  }, [query]);

  const filter = useCallback(
    (): AccessFilter => ({ status: status || undefined, q: q || undefined, bot: who === 'all' ? undefined : who === 'bots', visitor: visitor ?? undefined }),
    [status, q, who, visitor],
  );

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const page = await fetchAccessPage(api, id, { ...filter(), limit: PAGE });
      if (g !== gen.current) return;
      setRows(page.entries);
      setNext(page.next);
      setFresh(new Set());
      setState('ready');
    } catch (e) {
      if (g !== gen.current) return;
      if (e instanceof NoTrafficApi) setState('unsupported');
      else {
        setState('ready');
        toastError(e);
      }
    }
  }, [api, id, filter]);

  useEffect(() => {
    setState('loading');
    setOpen(null);
    void load();
  }, [load]);

  // New requests at the top, while the list is scrolled up and the app is in front.
  useEffect(() => {
    if (state !== 'ready') return;
    const t = setInterval(async () => {
      if (!atTop.current || document.visibilityState !== 'visible') return;
      const g = gen.current;
      const newest = rows[0];
      try {
        const page = await fetchAccessPage(api, id, { ...filter(), since: newest?.ts, limit: PAGE });
        if (g !== gen.current) return;
        // More arrived than one page holds: start over from the top rather than leave a gap in the list.
        if (page.next) return void load();
        const known = new Set(rows.map((r) => r.id));
        const add = page.entries.filter((e) => !known.has(e.id));
        if (!add.length) return;
        setFresh(new Set(add.map((e) => e.id)));
        setRows((cur) => [...add, ...cur].slice(0, MAX_ROWS));
      } catch {
        /* the next tick tries again */
      }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [state, rows, api, id, filter, load]);

  const loadMore = async () => {
    if (!next || loadingMore) return;
    const g = gen.current;
    setLoadingMore(true);
    try {
      const page = await fetchAccessPage(api, id, { ...filter(), before: next, limit: PAGE });
      if (g !== gen.current) return;
      setRows((cur) => {
        const known = new Set(cur.map((r) => r.id));
        return [...cur, ...page.entries.filter((e) => !known.has(e.id))];
      });
      setNext(page.next);
    } catch (e) {
      toastError(e);
    } finally {
      setLoadingMore(false);
    }
  };

  // PullScroll owns the scrolling element: watch it for "at the top" (new rows come in) and "near the end" (older ones).
  const more = useRef(loadMore);
  more.current = loadMore;
  useEffect(() => {
    const sc = inner.current?.closest('.rq-scroll') as HTMLElement | null;
    if (!sc) return;
    const h = () => {
      atTop.current = sc.scrollTop < 40;
      if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 300) void more.current();
    };
    sc.addEventListener('scroll', h, { passive: true });
    return () => sc.removeEventListener('scroll', h);
  }, []);

  const filtered = !!(status || q || who !== 'all' || visitor);

  return (
    <PullScroll onRefresh={load} className="scroll rq-scroll">
      <div className="rq" ref={inner}>
        <div className="rq-search">
          <Icon name="search" size={15} />
          <input
            className="rq-input"
            type="search"
            inputMode="search"
            placeholder="Search path, domain, referrer, user agent"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {query && (
            <button className="rq-clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
        <div className="rq-chips">
          {STATUS_FILTERS.map((s) => (
            <button
              key={s.key}
              className="chip-btn"
              aria-pressed={status === s.key}
              style={s.key ? { ['--tone' as any]: statusTone(Number(s.key[0]) * 100) } : undefined}
              onClick={() => setStatus(s.key)}
            >
              {s.key && <i className="rq-dot" />}
              {s.label}
            </button>
          ))}
          <span className="rq-sep" />
          {(['all', 'people', 'bots'] as const).map((w) => (
            <button key={w} className="chip-btn" aria-pressed={who === w} onClick={() => setWho(w)}>
              {w === 'bots' && <Icon name="bot" size={13} />}
              {w === 'people' && <Icon name="user" size={13} />}
              {w === 'all' ? 'Everyone' : w === 'people' ? 'People' : 'Bots'}
            </button>
          ))}
        </div>
        {visitor && (
          <div className="rq-visitor">
            <Icon name="user" size={13} />
            <span className="grow">One visitor's requests today</span>
            <button className="rq-clear" aria-label="Show all visitors" onClick={() => setVisitor(null)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        )}

        {state === 'loading' ? (
          <div className="empty">
            <Spinner />
          </div>
        ) : state === 'unsupported' ? (
          <div className="card empty rq-empty">
            <b>This Servify doesn't keep an access log yet</b>
            <div>Update Servify on your server (0.2.2 or newer) to see every request here.</div>
          </div>
        ) : rows.length === 0 ? (
          <div className="card empty rq-empty">
            {filtered ? 'No requests match these filters.' : 'No requests yet. They show up here once this service has a domain and gets visits.'}
          </div>
        ) : (
          <div className="card tr-feed">
            {rows.map((e) => {
              const isOpen = open === e.id;
              const ref = refHostOf(e.referrer ?? '');
              return (
                <div key={e.id} className="rq-item" data-open={isOpen || undefined}>
                  <button className="tr-req" data-fresh={fresh.has(e.id) || undefined} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : e.id)}>
                    <span className="tr-status-chip mono" style={{ ['--tone' as any]: statusTone(e.status) }}>
                      {e.status}
                    </span>
                    <div className="grow">
                      <div className="ellipsis mono tr-req-path">
                        <span className="faint">{e.method} </span>
                        {e.path}
                      </div>
                      <div className="ellipsis tr-req-meta">
                        {e.bot && (
                          <span className="tr-bot">
                            <Icon name="bot" size={11} />
                            bot
                          </span>
                        )}
                        {e.host}
                        {ref && ref !== e.host ? ` · from ${ref}` : ''}
                      </div>
                    </div>
                    <div className="tr-req-side mono">
                      <span>{e.ms > 0 ? fmtMs(e.ms) : '—'}</span>
                      <span className="faint">{ago(e.ts, now)}</span>
                    </div>
                  </button>
                  {isOpen && (
                    <div className="rq-detail">
                      <dl className="rq-kv">
                        <dt>Time</dt>
                        <dd>{new Date(e.ts).toLocaleString()}</dd>
                        <dt>Request</dt>
                        <dd className="mono rq-wrap">
                          {e.method} {e.host}
                          {e.path}
                        </dd>
                        <dt>Status</dt>
                        <dd className="mono" style={{ color: statusTone(e.status) }}>
                          {e.status}
                        </dd>
                        <dt>Time taken</dt>
                        <dd className="mono">{e.ms > 0 ? fmtMs(e.ms) : '—'}</dd>
                        <dt>Size</dt>
                        <dd className="mono">{fmtBytes(e.bytes)}</dd>
                        {e.referrer && (
                          <>
                            <dt>Referrer</dt>
                            <dd className="mono rq-wrap">{e.referrer}</dd>
                          </>
                        )}
                        <dt>User agent</dt>
                        <dd className="mono rq-wrap">{e.userAgent || '—'}</dd>
                        {e.replica != null && (
                          <>
                            <dt>Replica</dt>
                            <dd className="mono">#{e.replica + 1}</dd>
                          </>
                        )}
                      </dl>
                      {e.visitor && !visitor && (
                        <button
                          className="chip-btn"
                          onClick={() => {
                            setVisitor(e.visitor);
                            setOpen(null);
                          }}
                        >
                          <Icon name="user" size={13} />
                          This visitor's requests
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {state === 'ready' && rows.length > 0 && (
          <div className="rq-more">
            {next ? (
              <button className="chip-btn" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? <Spinner /> : 'Load older'}
              </button>
            ) : (
              <span className="faint">{filtered ? 'No more matches.' : 'No older requests.'}</span>
            )}
          </div>
        )}
      </div>
    </PullScroll>
  );
}
