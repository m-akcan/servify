/**
 * Error-spike rules: the pure part of traffic alerts (spikes.ts feeds it and acts on what it returns). No database,
 * settings or network here, so the rules can be checked with made-up minute series.
 *
 * Once a minute, per service, it looks at the last few minutes the router counted and decides:
 * - errors: the share of the service's own answers that were 5xx, over a sliding window, above the configured share
 *   (or well above the service's usual share), with enough requests and errors that 2 failures out of 3 requests at
 *   night don't page anyone;
 * - client: 4xx answers to people (bots, crawlers and scanners left out) well above the usual share. Scanners often send
 *   a browser's user agent, so two more things leave them out: a 4xx on a path only a vulnerability scan asks for
 *   (/.env, /phpinfo.php, /wp-login.php …, isProbePath) and a client that collects many 4xx answers in a minute without
 *   coming from a page (dropScanners);
 * - slow: p95 latency above the configured line and well above usual, for several minutes;
 * - down: the router itself couldn't reach the container (its own 502/503). That one supersedes the others: one clear
 *   alert instead of three.
 * Each opens after a few minutes over the line, closes after a few minutes clearly back under it (a margin, so a value
 * hovering at the line doesn't flap), and a service gets at most `maxPerHour` alerts an hour (each
 * still gets its all-clear).
 */
import { randomUUID } from 'node:crypto';

export type Kind = 'errors' | 'client' | 'slow' | 'down';
export const KINDS: Kind[] = ['down', 'errors', 'client', 'slow'];

/** What the router counted for one service in one minute (one "unit": a minute, shorter in tests). */
export type Minute = {
  t: number;
  /** Answered by the service itself (not Servify's own pages). */
  upstream: number;
  /** …of them 5xx. */
  s5: number;
  /** …5xx sent to bots. */
  bots5: number;
  /** Servify's router couldn't reach a replica (its own 502, or 503 "no healthy replicas"). */
  down: number;
  /** Upstream answers to people (not bots). */
  humans: number;
  /** …of them 4xx (not counting 499, a visitor who left before the answer). */
  h4: number;
  /** Latency samples of upstream answers (ms), bounded. */
  lat: number[];
  /** Path (no query) → count, bounded: 5xx answers, and 4xx answers to people. */
  paths5: Record<string, number>;
  pathsH4: Record<string, number>;
};

/**
 * Paths only a vulnerability scan asks for: dotfiles (/.env, /.git/config, /.aws/credentials; not /.well-known/),
 * script files of other stacks (.php, .asp, .jsp, .cgi …), backup copies (.sql, .bak, ~) and well-known admin and
 * exploit paths (/wp-login.php, /phpmyadmin, /cgi-bin, /vendor/phpunit, /actuator …). Only a 4xx answer to one of
 * these counts as a scan: a PHP site serving its own .php pages answers 200 and is counted as usual.
 */
const PROBE_RE =
  /(^|\/)\.(?!well-known(\/|$))[^/]|\.(php\d?|phtml|asp|aspx|ashx|jsp|cgi|cfm|sql|bak|old|swp)$|~$|(^|\/)(wp-admin|wp-login|wp-content|wp-includes|xmlrpc|wordpress|phpmyadmin|pma|myadmin|cgi-bin|vendor\/phpunit|actuator|server-status|hnap1|boaform|_ignition|telescope)(\/|\.|$)/i;
export function isProbePath(raw: string): boolean {
  const q = raw.search(/[?#]/);
  let p = q >= 0 ? raw.slice(0, q) : raw;
  try {
    p = decodeURIComponent(p);
  } catch {}
  return PROBE_RE.test(p);
}

/**
 * One client's 4xx answers in a minute that didn't come from a page (no Referer): what dropScanners looks at. `ok`:
 * whether the same client got any normal (non-4xx) answer from the service that minute (unset: not known); `root`:
 * how many of the 4xx were for the home page itself.
 */
export type ClientTally = { n: number; paths: Record<string, number>; ok?: boolean; root?: number };
/** A client with this many such answers in one minute is scanning, not browsing. */
export const SCAN_MIN = 10;

/**
 * Take scans out of a finished minute: their 4xx answers come off `humans`, `h4` and the top paths. Only answers that
 * didn't come from a page (no Referer) are looked at, and of those, a client's are taken out when
 * - it collected `min` or more in the minute (one machine scanning), or
 * - it got nothing but errors that minute (`ok` false): scans spread over many addresses send only a few requests
 *   from each, or
 * - it asked once for an address no other client got an error on that minute: the rest of a spread-out scan, whose
 *   machines also fetch the home page and get a normal answer, but each probe a different address once (a person
 *   reloading a broken page asks for it again).
 * A page that is really broken shows up from several visitors on the same address, or with a Referer (a page with
 * missing images, a broken link from another site), so it still counts, and so does a 4xx on the home page itself
 * (a site broken for everyone). Returns how many answers were taken out.
 */
export function dropScanners(m: Minute, clients: Iterable<ClientTally>, min = SCAN_MIN): number {
  const list = [...clients];
  const askers = new Map<string, number>();
  for (const c of list) for (const p of Object.keys(c.paths)) askers.set(p, (askers.get(p) ?? 0) + 1);
  const lone = (p: string) => p !== '/' && p !== '(other)' && askers.get(p) === 1;
  let dropped = 0;
  const take = (n: number) => {
    n = Math.min(n, m.h4);
    m.h4 -= n;
    m.humans = Math.max(0, m.humans - n);
    dropped += n;
  };
  const off = (path: string, k: number) => {
    const key = path in m.pathsH4 ? path : '(other)';
    if (!(key in m.pathsH4)) return;
    m.pathsH4[key] -= k;
    if (m.pathsH4[key] <= 0) delete m.pathsH4[key];
  };
  for (const c of list) {
    if (c.n >= min) {
      take(c.n);
      for (const [p, k] of Object.entries(c.paths)) off(p, k);
    } else if (c.ok === false) {
      take(c.n - (c.root ?? 0));
      for (const [p, k] of Object.entries(c.paths)) if (p !== '/') off(p, k);
    } else {
      let n = 0;
      for (const [p, k] of Object.entries(c.paths))
        if (k === 1 && lone(p)) {
          n += k;
          off(p, k);
        }
      if (n) take(n);
    }
  }
  return dropped;
}

export const emptyMinute = (t: number): Minute => ({ t, upstream: 0, s5: 0, bots5: 0, down: 0, humans: 0, h4: 0, lat: [], paths5: {}, pathsH4: {} });

/** The service's usual figures (null: not enough history yet). Rates are fractions (0.002 = 0.2%). */
export type Baseline = { rate5: number | null; rateH4: number | null; p95: number | null };

export type SpikeConfig = {
  enabled: boolean;
  /** Server errors: alert at this share of requests (%), or well above the usual share. */
  errorPct: number;
  /** Fewer requests than this in the window never alert (errors, client errors, slow). */
  minRequests: number;
  /** 4xx answers to people well above usual. */
  clientErrors: boolean;
  /** p95 latency line in ms (0 = slow alerts off). */
  slowMs: number;
  /** Minutes clearly back to normal before the all-clear. */
  recoverMinutes: number;
  /** Alerts per service per hour (an alert held back goes out later if it is still going on; all-clears always go out). */
  maxPerHour: number;
};

export const DEFAULT_SPIKE_CONFIG: SpikeConfig = { enabled: true, errorPct: 10, minRequests: 20, clientErrors: true, slowMs: 1500, recoverMinutes: 3, maxPerHour: 6 };

/** Fixed rule shapes (the settings expose the lines above, not these). */
export const RULE = {
  window: 5, // minutes in the sliding window (errors, client errors, slow)
  downWindow: 2, // minutes for "unreachable"
  minErrors: 5, // 5xx in the window before the errors rule looks at shares
  minClientErrors: 10,
  openAfter: { errors: 2, client: 3, slow: 3, down: 1 } as Record<Kind, number>,
  jump5: 5, // "well above usual" for 5xx: 5× the usual share, and at least 2 points more
  jumpH4: 3, // for 4xx to people: 3×, and at least 15 points more
  clientPctNoBaseline: 40,
  slowFactor: 3, // p95 at least 3× the usual p95
  margin: 0.5, // errors / client: back under half the line to count as normal
  slowMargin: 0.7,
  idleCloseMinutes: 30, // no traffic at all for this long: close the alert, saying so
};

export type Figures = {
  /** errors / client / down: how many and out of how many requests in the window. */
  n: number;
  of: number;
  rate: number;
  /** slow: p95 in ms over the window. */
  p95?: number;
  /** errors / client: the paths that drove it. */
  paths?: { path: string; n: number }[];
  /** errors: share of the 5xx sent to bots. */
  botShare?: number;
};

export type Spike = {
  id: string;
  kind: Kind;
  startedAt: number;
  endedAt: number | null;
  /** The line it crossed (a share for errors/client/down, ms for slow) and the usual figure, as fractions/ms. */
  threshold: number;
  usual: number | null;
  first: Figures;
  peak: Figures;
  last?: Figures;
  notified: boolean;
  /** Why it was not notified (rate limit, the crash alert already said it…). */
  quiet?: string;
  /** Held back by the hourly limit: sent late if it's still going on once there is room. */
  held?: boolean;
  /** recovered | idle (no more traffic) | superseded (unreachable took over) | off (alerts off, service stopped) */
  closeReason?: 'recovered' | 'idle' | 'superseded' | 'off';
  title: string;
  message: string;
  endMessage?: string;
};

export type KindState = { over: number; normal: number; idle: number };
export type ServiceState = { kinds: Record<Kind, KindState>; open: Partial<Record<Kind, Spike>>; sent: number[] };

/** May this minute count toward the service's usual figures? Not while a spike is open or building up: an outage must never become the norm. */
export const countsTowardUsual = (st: ServiceState) => !Object.keys(st.open).length && KINDS.every((k) => st.kinds[k].over === 0);

export const newState = (): ServiceState => ({
  kinds: { errors: { over: 0, normal: 0, idle: 0 }, client: { over: 0, normal: 0, idle: 0 }, slow: { over: 0, normal: 0, idle: 0 }, down: { over: 0, normal: 0, idle: 0 } },
  open: {},
  sent: [],
});

export type Notice = { event: 'traffic.errors' | 'traffic.slow' | 'traffic.recovered'; level: 'error' | 'success' | 'info'; title: string; message: string };
export type SpikeEvent =
  | { type: 'open'; spike: Spike; notice: Notice | null }
  | { type: 'update'; spike: Spike }
  | { type: 'late'; spike: Spike; notice: Notice }
  | { type: 'close'; spike: Spike; notice: Notice | null };

export type EvalInput = {
  now: number;
  /** Length of a "minute" in ms (60 000; shorter in tests). */
  unitMs: number;
  name: string;
  /** Closed minutes, oldest first (only the last few are read). */
  minutes: Minute[];
  baseline: Baseline;
  cfg: SpikeConfig;
  /** The service is crashed (or its deploy failed) and Servify already said so: "unreachable" is recorded but not sent again. */
  crashed?: boolean;
  /** Stopped by its owner, or alerts muted / off: close everything quietly. */
  off?: boolean;
};

// ───────────────────────────── formatting ─────────────────────────────

const pct = (r: number) => {
  const p = r * 100;
  return p >= 10 ? `${Math.round(p)}%` : p >= 1 ? `${p.toFixed(1).replace(/\.0$/, '')}%` : p > 0 ? `${p < 0.1 ? '<0.1' : p.toFixed(1)}%` : '0%';
};
export const ms = (v: number) => (v >= 10_000 ? `${Math.round(v / 1000)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
export function span(msTotal: number): string {
  const s = Math.round(msTotal / 1000);
  if (s < 90) return `${s} seconds`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 6) / 10;
  return `${h} hour${h === 1 ? '' : 's'}`;
}
const paths = (p?: { path: string; n: number }[]) => (p?.length ? ` — top paths ${p.map((x) => `${x.path} (${x.n})`).join(', ')}` : '');

function describe(kind: Kind, name: string, f: Figures, usual: number | null, windowLabel: string): { title: string; message: string } {
  switch (kind) {
    case 'errors':
      return {
        title: `${name}: ${pct(f.rate)} server errors`,
        message:
          `${name}: ${pct(f.rate)} of requests failed with 5xx in the last ${windowLabel} (${f.n} of ${f.of})` +
          (usual != null ? `, usually ${pct(usual)}` : '') +
          paths(f.paths) +
          (f.botShare != null && f.botShare >= 0.5 ? `. Most of them (${pct(f.botShare)}) went to bots` : '') +
          '. Check its logs for what is failing.',
      };
    case 'client':
      return {
        title: `${name}: ${pct(f.rate)} of visitors get errors`,
        message:
          `${name}: ${pct(f.rate)} of requests from people got a 4xx answer in the last ${windowLabel} (${f.n} of ${f.of}; bots and vulnerability scans not counted)` +
          (usual != null ? `, usually ${pct(usual)}` : '') +
          paths(f.paths) +
          '. A broken link or a missing page after a deploy is the usual cause.',
      };
    case 'slow':
      return {
        title: `${name} is slow: p95 ${ms(f.p95 ?? 0)}`,
        message: `${name}: 95% of requests took up to ${ms(f.p95 ?? 0)} over the last ${windowLabel} (${f.of} requests)${usual != null ? `, usually ${ms(usual)}` : ''}. Check its CPU and memory, and what it waits on (a database, an outside API).`,
      };
    case 'down':
      return {
        title: `${name} is unreachable`,
        message: `${name}: Servify's router couldn't reach the service for ${f.n} of ${f.of} requests in the last ${windowLabel} (502/503 from the router). Check that it is running and look at its logs.`,
      };
  }
}

const LABEL: Record<Kind, string> = { errors: 'server errors', client: 'errors for visitors', slow: 'response times', down: 'reachable again' };

function describeEnd(s: Spike, name: string, f: Figures | null, reason: Spike['closeReason'], unitMs: number, now: number): { title: string; message: string } {
  const lasted = span(now - s.startedAt);
  const peak = s.kind === 'slow' ? `p95 up to ${ms(s.peak.p95 ?? 0)}` : s.kind === 'down' ? `${s.peak.n} requests failed` : `peak ${pct(s.peak.rate)}`;
  if (reason === 'idle')
    return {
      title: `${name}: no more traffic`,
      message: `${name}: no requests for ${span(RULE.idleCloseMinutes * unitMs)}, so Servify can't tell whether the ${s.kind === 'down' ? 'outage' : LABEL[s.kind]} problem is over. Closed the alert (it lasted ${lasted}, ${peak}).`,
    };
  const now_ =
    s.kind === 'slow'
      ? f?.p95 != null && f.of
        ? `p95 ${ms(f.p95)} now`
        : 'few requests now'
      : s.kind === 'down'
        ? 'requests reach it again'
        : f && f.of
          ? `${pct(f.rate)} now (${f.n} of ${f.of})`
          : 'no errors now';
  return {
    title: s.kind === 'down' ? `${name} is reachable again` : `${name}: ${LABEL[s.kind]} back to normal`,
    message: `${name}: ${s.kind === 'down' ? 'reachable again' : `${LABEL[s.kind]} back to normal`} — ${now_}. It lasted ${lasted}, ${peak}.`,
  };
}

// ───────────────────────────── figures ─────────────────────────────

function merge(ms: Minute[]) {
  const out = emptyMinute(0);
  for (const m of ms) {
    out.upstream += m.upstream;
    out.s5 += m.s5;
    out.bots5 += m.bots5;
    out.down += m.down;
    out.humans += m.humans;
    out.h4 += m.h4;
    for (const v of m.lat) out.lat.push(v);
    for (const [p, n] of Object.entries(m.paths5)) out.paths5[p] = (out.paths5[p] ?? 0) + n;
    for (const [p, n] of Object.entries(m.pathsH4)) out.pathsH4[p] = (out.pathsH4[p] ?? 0) + n;
  }
  return out;
}

const top = (m: Record<string, number>, n = 3) =>
  Object.entries(m)
    .filter(([p]) => p !== '(other)')
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([path, c]) => ({ path, n: c }));

export function p95Of(lat: number[]): number | null {
  if (!lat.length) return null;
  const s = [...lat].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
}

/** The line each rule uses for this baseline (shares as fractions, slow in ms). Exported for the checks and the UI. */
export function thresholds(cfg: SpikeConfig, b: Baseline) {
  const abs5 = cfg.errorPct / 100;
  // No history: the configured share. With history: the lower of that and "5× usual, +2 points" — but always at least
  // twice the usual share, so a service that normally fails 8% doesn't alert at 10%.
  const errors = b.rate5 == null ? abs5 : Math.max(Math.min(abs5, Math.max(b.rate5 * RULE.jump5, b.rate5 + 0.02)), b.rate5 * 2);
  const client = b.rateH4 == null ? RULE.clientPctNoBaseline / 100 : Math.min(0.9, Math.max(b.rateH4 * RULE.jumpH4, b.rateH4 + 0.15));
  // Slow needs a usual p95: plenty of services are slow by design (downloads, streams, long polls).
  const slow = b.p95 == null || !cfg.slowMs ? null : Math.max(cfg.slowMs, b.p95 * RULE.slowFactor);
  return { errors, client, slow };
}

// ───────────────────────────── the rules ─────────────────────────────

/**
 * One evaluation for one service. Mutates `st` (counters, open spikes, the notices sent in the last hour) and returns
 * what happened, with the notices to send.
 */
export function evaluate(st: ServiceState, input: EvalInput): SpikeEvent[] {
  const { now, unitMs, name, cfg } = input;
  const out: SpikeEvent[] = [];
  st.sent = st.sent.filter((t) => now - t < 3600_000);
  const canSend = () => st.sent.length < cfg.maxPerHour;
  const send = (n: Notice) => {
    st.sent.push(now);
    return n;
  };

  const close = (kind: Kind, reason: NonNullable<Spike['closeReason']>, f: Figures | null) => {
    const s = st.open[kind];
    if (!s) return;
    delete st.open[kind];
    st.kinds[kind] = { over: 0, normal: 0, idle: 0 };
    s.endedAt = now;
    s.closeReason = reason;
    if (f) s.last = f;
    const text = describeEnd(s, name, f, reason, unitMs, now);
    s.endMessage = text.message;
    // An all-clear only answers an alert that was sent; superseded and switched-off alerts end quietly.
    const say = s.notified && (reason === 'recovered' || reason === 'idle');
    // Not counted against the hourly limit: every alert that went out gets its all-clear.
    const notice: Notice | null = say ? { event: 'traffic.recovered', level: reason === 'idle' ? 'info' : 'success', title: text.title, message: text.message } : null;
    out.push({ type: 'close', spike: s, notice });
  };

  if (input.off || !cfg.enabled) {
    for (const k of KINDS) close(k, 'off', null);
    st.kinds = newState().kinds;
    return out;
  }

  const recent = (n: number) => input.minutes.filter((m) => m.t > now - (n - 0.5) * unitMs);
  const win = merge(recent(RULE.window));
  const short = merge(recent(RULE.downWindow));
  const th = thresholds(cfg, input.baseline);
  const windowLabel = span(RULE.window * unitMs);

  // Figures and the hot / clearly-normal / no-evidence verdict per rule.
  type Verdict = { f: Figures; hot: boolean; cool: boolean; idle: boolean; threshold: number; usual: number | null };
  const v: Partial<Record<Kind, Verdict>> = {};

  {
    const of = short.upstream + short.down;
    const f: Figures = { n: short.down, of, rate: of ? short.down / of : 0 };
    v.down = { f, hot: short.down >= 3 && f.rate >= 0.5, cool: short.upstream > 0 && f.rate < 0.1, idle: of === 0, threshold: 0.5, usual: null };
  }
  {
    const f: Figures = { n: win.s5, of: win.upstream, rate: win.upstream ? win.s5 / win.upstream : 0, paths: top(win.paths5), botShare: win.s5 ? win.bots5 / win.s5 : 0 };
    const hot = win.upstream >= cfg.minRequests && win.s5 >= RULE.minErrors && f.rate >= th.errors;
    v.errors = { f, hot, cool: win.upstream > 0 && f.rate < th.errors * RULE.margin, idle: win.upstream === 0, threshold: th.errors, usual: input.baseline.rate5 };
  }
  if (cfg.clientErrors) {
    const f: Figures = { n: win.h4, of: win.humans, rate: win.humans ? win.h4 / win.humans : 0, paths: top(win.pathsH4) };
    const hot = win.humans >= cfg.minRequests && win.h4 >= RULE.minClientErrors && f.rate >= th.client;
    v.client = { f, hot, cool: win.humans > 0 && f.rate < th.client * RULE.margin, idle: win.humans === 0, threshold: th.client, usual: input.baseline.rateH4 };
  }
  {
    const p = p95Of(win.lat);
    const f: Figures = { n: 0, of: win.upstream, rate: 0, p95: p ?? undefined };
    const line = th.slow;
    const hot = line != null && win.upstream >= cfg.minRequests && p != null && p >= line;
    // Too few requests to judge counts as normal for slow: the alert was about the service being slow under load.
    const cool = line == null || win.upstream < cfg.minRequests || p == null || p < line * RULE.slowMargin;
    v.slow = { f, hot, cool: cool && win.upstream > 0, idle: win.upstream === 0, threshold: line ?? 0, usual: input.baseline.p95 };
  }

  // Unreachable first: while the router can't reach the service, the other rules say nothing (one clear alert).
  const downNow = !!st.open.down || !!v.down?.hot;

  for (const kind of KINDS) {
    const r = v[kind];
    const ks = st.kinds[kind];
    const open = st.open[kind];
    if (!r) {
      // Rule switched off (client errors): close what it had open, quietly.
      if (open) close(kind, 'off', null);
      continue;
    }
    if (kind !== 'down' && downNow) {
      ks.over = 0;
      if (open) close(kind, 'superseded', r.f);
      continue;
    }
    if (!open) {
      ks.over = r.hot ? ks.over + 1 : 0;
      if (ks.over >= RULE.openAfter[kind]) {
        const text = describe(kind, name, r.f, r.usual, kind === 'down' ? span(RULE.downWindow * unitMs) : windowLabel);
        const s: Spike = { id: `spk_${randomUUID().replace(/-/g, '').slice(0, 14)}`, kind, startedAt: now, endedAt: null, threshold: r.threshold, usual: r.usual, first: r.f, peak: r.f, notified: false, title: text.title, message: text.message };
        st.open[kind] = s;
        ks.normal = 0;
        ks.idle = 0;
        let notice: Notice | null = null;
        if (kind === 'down' && input.crashed) s.quiet = 'Servify already sent the “is down” (or failed deploy) alert for this service';
        else if (!canSend()) {
          s.quiet = `more than ${cfg.maxPerHour} traffic alerts for this service in an hour`;
          s.held = true;
        }
        else {
          s.notified = true;
          notice = send({ event: kind === 'slow' ? 'traffic.slow' : 'traffic.errors', level: 'error', title: text.title, message: text.message });
        }
        out.push({ type: 'open', spike: s, notice });
        // A fresh outage takes over: whatever else was open ends quietly, the outage alert speaks for it.
        if (kind === 'down') for (const k of KINDS) if (k !== 'down') close(k, 'superseded', v[k]?.f ?? null);
      }
      continue;
    }
    // Open: track the peak, count clearly-normal minutes (with the margin), and idle ones apart.
    if (worse(kind, r.f, open.peak)) {
      open.peak = r.f;
      out.push({ type: 'update', spike: open });
    }
    if (r.idle) {
      ks.idle++;
      if (ks.idle >= RULE.idleCloseMinutes) close(kind, 'idle', r.f);
      continue;
    }
    ks.idle = 0;
    ks.normal = r.cool ? ks.normal + 1 : 0;
    if (ks.normal >= cfg.recoverMinutes) {
      close(kind, 'recovered', r.f);
      continue;
    }
    // Opened while over the hourly limit (or the crash alert was speaking): say it once there is room again.
    // (Not one the crash alert spoke for: that one ends with the crash alert's own "recovered".)
    if (!open.notified && open.held && canSend()) {
      open.notified = true;
      open.held = false;
      open.quiet = undefined;
      const text = describe(kind, name, r.hot ? r.f : open.peak, open.usual, kind === 'down' ? span(RULE.downWindow * unitMs) : windowLabel);
      const since = new Date(open.startedAt).toISOString().slice(11, 16);
      out.push({ type: 'late', spike: open, notice: send({ event: kind === 'slow' ? 'traffic.slow' : 'traffic.errors', level: 'error', title: text.title, message: `${text.message} (Going on since ${since} UTC.)` }) });
    }
  }
  return out;
}

function worse(kind: Kind, a: Figures, b: Figures) {
  if (kind === 'slow') return (a.p95 ?? 0) > (b.p95 ?? 0);
  if (kind === 'down') return a.n > b.n;
  return a.rate > b.rate && a.n >= b.n * 0.5;
}
