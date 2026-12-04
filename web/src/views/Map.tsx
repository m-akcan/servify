import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { useStore, loadProject, onServerEvent, useTraffic, traffic } from '../lib/store.ts';
import { navigate, projectPath, mapPath } from '../lib/router.ts';
import type { Deployment, Project, Replica, ServiceView } from '../lib/types.ts';
import { SpringGroup, Spring, springs } from '../motion/spring.ts';
import { registry, screenToWorld, bounds, INGRESS_ID, GRID, NODE_W, type Camera, type Rect, type Bezier, type Pt } from '../canvas/geometry.ts';
import { ServiceNode } from '../canvas/ServiceNode.tsx';
import { EdgesLayer, type EdgeSpec } from '../canvas/Edges.tsx';
import { Particles } from '../canvas/Particles.tsx';
import { ServicePanel } from '../panels/ServicePanel.tsx';
import { VolumeDialogHost } from '../lib/volumes.tsx';
import { ProjectMark } from '../components/ProjectMark.tsx';
import { Icon } from '../components/Icon.tsx';
import { Tooltip, openMenu, Button } from '../components/ui.tsx';
import { serviceMenu } from '../lib/actions.ts';
import { serviceTone, num } from '../lib/format.ts';

// ───────────────────────────── data ─────────────────────────────

type MapProject = { project: Project; services: ServiceView[]; replicas: Record<string, Replica[]>; latest: Record<string, Deployment | null>; edges: { from: string; to: string }[] };
type MapData = { proxyPort: number; projects: MapProject[] };

// ───────────────────────────── layout ─────────────────────────────

/** World-space room a service node takes when laying out a block (nodes grow a little with content). */
const NODE_H = 150;
const PAD = 56;
/** The block's title strip, above its services. */
const HEAD = 84;
const GAP = 140;
const MIN_W = 460;
const MIN_H = 260;
const MIN_Z = 0.05;
const MAX_Z = 2;
/** Semantic zoom: blocks open into their services from OPEN_AT, close again below CLOSE_AT (hysteresis). */
const OPEN_AT = 0.42;
const CLOSE_AT = 0.36;
const DETAIL_FULL = 0.56;
/** Lines run on into the services once these are mostly faded in (hysteresis again). */
const DEEP_AT = 0.48;
const SHALLOW_AT = 0.44;
const CAM_KEY = 'servify.cam.__map';
const PANEL_W_KEY = 'servify.panelWidth';

const blockId = (pid: string) => `map:${pid}`;

/** `rowTop`: where the block's row starts; the router's lines run along the gap above it. */
type Block = { p: MapProject; label: string; x: number; y: number; w: number; h: number; ox: number; oy: number; rowTop: number };

/** The services the edge router sends requests to, by the same rules as the project canvas. */
function routedServices(services: ServiceView[]) {
  return services.filter((s) => {
    if (!s.activeDeploymentId && s.status === 'idle') return false;
    if (s.deployedSchedule) return false;
    return (s.protocol === 'http' && s.publicHttp) || !!s.publicTcpPort;
  });
}

/**
 * Each project becomes a block sized to its services' saved positions (so opening it shows the project canvas as laid
 * out there), packed in rows: projects in the order they were made, each environment right after its project.
 */
function layout(projects: MapProject[]): Block[] {
  const byId = new Map(projects.map((p) => [p.project.id, p]));
  const ordered: MapProject[] = [];
  for (const p of projects) {
    if (p.project.parentId && byId.has(p.project.parentId)) continue;
    ordered.push(p);
    for (const e of projects) if (e.project.parentId === p.project.id) ordered.push(e);
  }
  const sized = ordered.map((p) => {
    const parent = p.project.parentId ? byId.get(p.project.parentId) : null;
    const label = parent ? `${parent.project.name} · ${p.project.envName ?? 'environment'}` : p.project.name;
    const b = bounds(p.services.map((s) => ({ x: s.x, y: s.y, w: NODE_W, h: NODE_H })));
    const w = Math.max(MIN_W, (b?.w ?? 0) + PAD * 2);
    const h = Math.max(MIN_H, (b?.h ?? 0) + HEAD + PAD);
    // Services keep their relative layout, centred if the block is wider or taller than they need.
    const ox = b ? (w - b.w) / 2 - b.x : 0;
    const oy = b ? HEAD + (h - HEAD - PAD - b.h) / 2 - b.y : 0;
    return { p, label, w, h, ox, oy };
  });
  const area = sized.reduce((a, s) => a + (s.w + GAP) * (s.h + GAP), 0);
  const rowW = Math.max(...sized.map((s) => s.w), Math.sqrt(area * 1.7));
  const out: Block[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const s of sized) {
    if (x > 0 && x + s.w > rowW) {
      x = 0;
      y += rowH + GAP;
      rowH = 0;
    }
    out.push({ p: s.p, label: s.label, x, y, w: s.w, h: s.h, ox: x + s.ox, oy: y + s.oy, rowTop: y });
    x += s.w + GAP;
    rowH = Math.max(rowH, s.h);
  }
  return out;
}

/** The edge router sits left of the blocks, level with their middle, as large as a small project. */
function routerRect(blocks: Block[]): Rect {
  const w = 500;
  const h = 300;
  const b = bounds(blocks.map((x) => ({ x: x.x, y: x.y, w: x.w, h: x.h })));
  if (!b) return { x: -w - GAP * 2, y: 0, w, h };
  return { x: b.x - w - GAP * 3, y: b.y + b.h / 2 - h / 2, w, h };
}

/** The ${{ service.VAR }} references in a service's variables (they make the reference edges). */
const refsOf = (s: ServiceView) => Object.values(s.env ?? {}).flatMap((v) => String(v).match(/\$\{\{[^}]*\}\}/g) ?? []).sort().join('|');

/** Where a line enters a block, inside its left margin. */
const ENTRY_X = 20;

const straight = (a: Pt, b: Pt): Bezier => ({ p0: a, p1: { x: a.x + (b.x - a.x) / 3, y: a.y + (b.y - a.y) / 3 }, p2: { x: a.x + ((b.x - a.x) * 2) / 3, y: a.y + ((b.y - a.y) * 2) / 3 }, p3: b });

/**
 * The router's line to a block, metro-style: out of the router, along the gap above the block's row (lines to one row
 * share it), then down into the block — so lines never cross another project. `into`: continue through the block's
 * title strip to fan out to its services.
 */
function routeFor(router: Rect, gridLeft: number, b: Block, into: boolean): Bezier[] {
  const start = { x: router.x + router.w, y: router.y + router.h / 2 };
  const laneY = b.rowTop - GAP / 2;
  const laneStart = { x: gridLeft - GAP / 2, y: laneY };
  const dx = (laneStart.x - start.x) * 0.5;
  const segs: Bezier[] = [{ p0: start, p1: { x: start.x + dx, y: start.y }, p2: { x: laneStart.x - dx, y: laneY }, p3: laneStart }];
  const entryX = b.x + (into ? ENTRY_X : 36);
  const laneEnd = { x: entryX - GAP / 2, y: laneY };
  if (laneEnd.x > laneStart.x + 1) segs.push(straight(laneStart, laneEnd));
  if (!into) return segs; // routeTo bends it down into the block's top
  const from = segs[segs.length - 1].p3;
  const c = GAP / 2;
  const top = { x: entryX, y: b.y };
  segs.push({ p0: from, p1: { x: from.x + c * 0.55, y: from.y }, p2: { x: top.x, y: top.y - c * 0.55 }, p3: top });
  segs.push(straight(top, { x: entryX, y: b.y + HEAD }));
  return segs;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const worst = (services: ServiceView[]) => {
  const tones = services.map((s) => serviceTone[s.status]);
  for (const t of ['err', 'warn', 'build', 'ok'] as const) if (tones.includes(t)) return t;
  return 'idle';
};

// ───────────────────────────── the view ─────────────────────────────

/**
 * The map: every project on one canvas. Far out, each project is a block with its name, health and live request
 * rate; zoomed in, a block opens into its services, laid out as on the project's own canvas. Requests run from the
 * edge router into each block, and into each service once it opens — the same live traffic the canvas and the
 * Traffic board draw.
 */
export function MapView({ project, service, tab }: { project?: string; service?: string; tab?: string }) {
  const [data, setData] = useState<MapData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;

  const load = useCallback(() => {
    api
      .get<MapData>('/map')
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => load(), [load]);

  // Live: the same server events the project canvas follows, applied to every project here.
  useEffect(() => {
    let reloadTimer: number | undefined;
    const reload = () => {
      window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(load, 400);
    };
    const patch = (projectId: string, fn: (p: MapProject) => MapProject | null) =>
      setData((d) => {
        if (!d) return d;
        let hit = false;
        const projects = d.projects.map((p) => {
          if (p.project.id !== projectId) return p;
          const next = fn(p);
          if (next) hit = true;
          return next ?? p;
        });
        return hit ? { ...d, projects } : d;
      });
    const off = onServerEvent((ev) => {
      switch (ev.type) {
        case 'service.updated': {
          const svc = ev.service as ServiceView;
          const prev = dataRef.current?.projects.find((p) => p.project.id === svc.projectId)?.services.find((s) => s.id === svc.id);
          // New, or moved between projects: fetch the map again.
          if (!prev) return reload();
          patch(svc.projectId, (p) => ({ ...p, services: p.services.map((s) => (s.id === svc.id ? svc : s)) }));
          if (refsOf(prev) !== refsOf(svc)) reloadEdgesSoon();
          return;
        }
        case 'service.deleted':
          patch(ev.projectId, (p) => ({ ...p, services: p.services.filter((s) => s.id !== ev.serviceId), edges: p.edges.filter((e) => e.from !== ev.serviceId && e.to !== ev.serviceId) }));
          return;
        case 'deployment.updated': {
          const d = ev.deployment;
          patch(d.projectId, (p) => {
            const cur = p.latest[d.serviceId];
            if (cur && cur.id !== d.id && cur.createdAt > d.createdAt) return null;
            return { ...p, latest: { ...p.latest, [d.serviceId]: d } };
          });
          return;
        }
        case 'replicas':
          patch(ev.projectId, (p) => ({ ...p, replicas: { ...p.replicas, [ev.serviceId]: ev.replicas } }));
          return;
        case 'project.updated':
        case 'project.deleted':
          reload();
          return;
      }
    });
    // Reference edges come from variables: when a service's variables change, fetch the map again (at most every 5 s).
    let edgesTimer: number | undefined;
    function reloadEdgesSoon() {
      if (edgesTimer) return;
      edgesTimer = window.setTimeout(() => {
        edgesTimer = undefined;
        load();
      }, 5000);
    }
    return () => {
      off();
      window.clearTimeout(reloadTimer);
      window.clearTimeout(edgesTimer);
    };
  }, [load]);

  const blocks = useMemo(() => (data ? layout(data.projects) : []), [data]);

  if (error && !data) {
    return (
      <div className="project-view map-view">
        <div className="canvas-empty">
          <div className="canvas-empty-card">
            <h2 className="h2">Could not load the map</h2>
            <p className="muted">{error}</p>
            <Button onClick={load}>Try again</Button>
          </div>
        </div>
      </div>
    );
  }
  if (!data) return <div className="project-view map-view" />;
  return <MapCanvas data={data} blocks={blocks} routeProject={project} routeService={service} tab={tab} />;
}

function MapCanvas({ data, blocks, routeProject, routeService, tab }: { data: MapData; blocks: Block[]; routeProject?: string; routeService?: string; tab?: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const zoomLabel = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const camSubs = useRef(new Set<() => void>());
  const cam = useRef<SpringGroup<'x' | 'y' | 'z'> | null>(null);
  const [panning, setPanning] = useState(false);
  const panMovedAt = useRef(0);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const [panelW] = useState(() => {
    try {
      return Number(localStorage.getItem(PANEL_W_KEY)) || 620;
    } catch {
      return 620;
    }
  });

  // ── the open service panel (route /map/:project/:service/:tab), fed by the project's own snapshot ──
  useEffect(() => {
    if (routeProject && routeService) void loadProject(routeProject).catch(() => {});
  }, [routeProject, routeService]);
  const current = useStore((s) => s.current);
  const state = current && routeProject && (current.project.slug === routeProject || current.project.id === routeProject) ? current : null;
  const selected = state && routeService ? Object.values(state.services).find((s) => s.slug === routeService || s.id === routeService) ?? null : null;
  const open = !!selected;
  const panelWidth = open ? panelW : 0;
  const panelWidthRef = useRef(panelWidth);
  panelWidthRef.current = panelWidth;

  const panelSpring = useRef<Spring | null>(null);
  useEffect(() => {
    if (!panelSpring.current) {
      panelSpring.current = new Spring(open ? 1 : 0, springs.panel);
      panelSpring.current.onChange((v) => {
        const el = panelRef.current;
        if (!el) return;
        el.style.transform = `translate3d(${(1 - v) * 104}%, 0, 0)`;
        el.style.opacity = String(Math.min(1, v * 2));
        el.style.visibility = v < 0.001 ? 'hidden' : 'visible';
      });
      const el = panelRef.current;
      if (el) {
        el.style.transform = `translate3d(${open ? 0 : 104}%, 0, 0)`;
        el.style.visibility = open ? 'visible' : 'hidden';
      }
    } else panelSpring.current.set(open ? 1 : 0);
  }, [open]);

  const serviceIndex = useMemo(() => {
    const m = new Map<string, { p: MapProject; s: ServiceView }>();
    for (const p of data.projects) for (const s of p.services) m.set(s.id, { p, s });
    return m;
  }, [data]);
  const indexRef = useRef(serviceIndex);
  indexRef.current = serviceIndex;

  const select = useCallback((id: string | null, t?: string) => {
    if (Date.now() - panMovedAt.current < 80) return; // the end of a drag, not a click
    if (!id) return navigate(mapPath());
    const hit = indexRef.current.get(id);
    if (hit) navigate(mapPath(hit.p.project.slug, hit.s.slug, t));
  }, []);

  // ── camera ──
  if (!cam.current) {
    let init = { x: 0, y: 0, z: 0.2 };
    try {
      const saved = localStorage.getItem(CAM_KEY);
      if (saved) init = JSON.parse(saved);
    } catch {}
    cam.current = new SpringGroup(init, springs.camera);
  }
  const getCamera = useCallback((): Camera => cam.current!.values, []);
  const subscribeCamera = useCallback((fn: () => void) => {
    camSubs.current.add(fn);
    return () => {
      camSubs.current.delete(fn);
    };
  }, []);

  // Which blocks are open (zoomed in far enough, and on screen): only those mount their service nodes.
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const openRef = useRef(openIds);
  openRef.current = openIds;
  const [deep, setDeep] = useState(false);
  const deepRef = useRef(deep);
  deepRef.current = deep;
  const computeOpen = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const v = cam.current!.values;
    const W = root.clientWidth - panelWidthRef.current;
    const H = root.clientHeight;
    const a = screenToWorld({ x: -W * 0.25, y: -H * 0.25 }, v);
    const b = screenToWorld({ x: W * 1.25, y: H * 1.25 }, v);
    const next = new Set<string>();
    const opening: { id: string; d: number }[] = [];
    const c = screenToWorld({ x: W / 2, y: H / 2 }, v);
    for (const bl of blocksRef.current) {
      const id = bl.p.project.id;
      const was = openRef.current.has(id);
      if (v.z < (was ? CLOSE_AT : OPEN_AT)) continue;
      if (bl.x > b.x || bl.x + bl.w < a.x || bl.y > b.y || bl.y + bl.h < a.y) continue;
      if (was) next.add(id);
      else opening.push({ id, d: Math.hypot(bl.x + bl.w / 2 - c.x, bl.y + bl.h / 2 - c.y) });
    }
    // Open a couple of blocks per frame, nearest the middle first, so zooming in never mounts every service at once.
    opening.sort((x, y) => x.d - y.d);
    for (const o of opening.slice(0, 2)) next.add(o.id);
    if (opening.length > 2) requestAnimationFrame(() => computeOpenRef.current());
    const same = next.size === openRef.current.size && [...next].every((id) => openRef.current.has(id));
    if (!same) {
      openRef.current = next;
      setOpenIds(next);
    }
    const d = v.z >= (deepRef.current ? SHALLOW_AT : DEEP_AT);
    if (d !== deepRef.current) setDeep(d);
  }, []);

  const computeOpenRef = useRef(computeOpen);
  computeOpenRef.current = computeOpen;

  useLayoutEffect(() => {
    const g = cam.current!;
    let saveTimer: number | undefined;
    let openRaf = 0;
    const apply = (v: Camera) => {
      if (worldRef.current) worldRef.current.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.z})`;
      if (gridRef.current) {
        const size = GRID * v.z * (v.z < 0.3 ? 5 : 1);
        const major = size * 5;
        const s = gridRef.current.style;
        s.backgroundSize = `${size}px ${size}px, ${major}px ${major}px`;
        s.backgroundPosition = `${v.x}px ${v.y}px, ${v.x}px ${v.y}px`;
        s.setProperty('--minor-alpha', String(Math.max(0, Math.min(1, (v.z - 0.35) / 0.4))));
      }
      if (zoomLabel.current) zoomLabel.current.textContent = `${Math.round(v.z * 100)}%`;
      const root = rootRef.current;
      if (root) {
        // Titles keep a readable size on screen however far out; the face fades into the services as you zoom in.
        root.style.setProperty('--inv', String(Math.min(16, Math.max(1, 1 / v.z))));
        root.style.setProperty('--detail', smooth(CLOSE_AT, DETAIL_FULL, v.z).toFixed(3));
        const lod = v.z < 0.55 ? 'far' : 'near';
        if (root.dataset.lod !== lod) root.dataset.lod = lod;
      }
      for (const fn of camSubs.current) fn();
      if (!openRaf)
        openRaf = requestAnimationFrame(() => {
          openRaf = 0;
          computeOpen();
        });
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        try {
          localStorage.setItem(CAM_KEY, JSON.stringify(g.targets));
        } catch {}
      }, 400);
    };
    const off = g.onChange(apply);
    apply(g.values);
    return () => {
      off();
      window.clearTimeout(saveTimer);
      cancelAnimationFrame(openRaf);
    };
  }, [computeOpen]);

  // Re-check open blocks when the layout or the panel changes.
  useEffect(() => computeOpen(), [blocks, panelWidth, computeOpen]);

  const viewport = () => {
    const r = rootRef.current!.getBoundingClientRect();
    return { w: r.width - panelWidthRef.current, h: r.height };
  };

  const fitRect = useCallback((b: Rect, opts: { pad?: number; minZ?: number; maxZ?: number; animate?: boolean } = {}) => {
    const vp = viewport();
    const pad = opts.pad ?? 80;
    const z = Math.max(opts.minZ ?? MIN_Z, Math.min(opts.maxZ ?? 1, Math.min((vp.w - pad * 2) / b.w, (vp.h - pad * 2) / b.h)));
    const target = { x: vp.w / 2 - (b.x + b.w / 2) * z, y: vp.h / 2 - (b.y + b.h / 2) * z, z };
    if (opts.animate === false) cam.current!.jump(target);
    else cam.current!.set(target, springs.camera);
  }, []);

  const fit = useCallback(
    (animate = true) => {
      const rects: Rect[] = blocksRef.current.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
      rects.push(routerRect(blocksRef.current));
      // The lane above the first row, where the router's lines run.
      const top = Math.min(...rects.map((r) => r.y));
      rects.push({ x: rects[0].x, y: top - GAP, w: 1, h: 1 });
      const b = bounds(rects);
      if (b) fitRect(b, { pad: 60, animate });
    },
    [fitRect],
  );

  const zoomToBlock = useCallback(
    (b: Block) => {
      // Far enough in that the block opens, and no further than the services' own size.
      fitRect({ x: b.x, y: b.y, w: b.w, h: b.h }, { pad: 60, minZ: DETAIL_FULL + 0.04, maxZ: 1 });
    },
    [fitRect],
  );

  // First visit: fit everything.
  useEffect(() => {
    let has = false;
    try {
      has = !!localStorage.getItem(CAM_KEY);
    } catch {}
    if (!has) {
      const t = setTimeout(() => fit(false), 30);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const zoomAt = (factor: number, sx: number, sy: number, animate: boolean) => {
    const g = cam.current!;
    const cur = animate ? g.targets : g.values;
    const z = Math.max(MIN_Z, Math.min(MAX_Z, cur.z * factor));
    const k = z / cur.z;
    const next = { x: sx - (sx - cur.x) * k, y: sy - (sy - cur.y) * k, z };
    if (animate) g.set(next, springs.snappy);
    else g.jump(next);
  };
  const zoomCenter = (f: number) => {
    const vp = viewport();
    zoomAt(f, vp.w / 2, vp.h / 2, true);
  };

  // Wheel: trackpad pan; pinch or ⌘-wheel zooms at the cursor.
  useEffect(() => {
    const el = rootRef.current!;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest('.no-canvas-wheel, .panel-wrap')) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      const g = cam.current!;
      if (e.ctrlKey || e.metaKey) {
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.0105 : 0.0025)), sx, sy, false);
      } else {
        const k = e.deltaMode === 1 ? 16 : 1;
        const v = g.values;
        g.jump({ x: v.x - e.deltaX * k, y: v.y - e.deltaY * k });
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Keys: F fits, + / − / 0 zoom, Esc closes the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable], .panel-wrap')) return;
      if (e.key === 'f' || e.key === 'F') fit(true);
      else if (e.key === '+' || e.key === '=') zoomCenter(1.25);
      else if (e.key === '-') zoomCenter(1 / 1.25);
      else if (e.key === '0') zoomCenter(1 / cam.current!.targets.z);
      else if (e.key === 'Escape' && open) select(null);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Drag anywhere (blocks and services included) pans, with a little momentum.
  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button, a, input, .canvas-chrome, .panel-wrap')) return;
    if (e.button !== 0 && e.button !== 1) return;
    const el = rootRef.current!;
    const g = cam.current!;
    const start = { x: e.clientX, y: e.clientY };
    const origin = g.values;
    const onItem = !!(e.target as HTMLElement).closest('.node, .map-block, .ingress');
    let last = { x: e.clientX, y: e.clientY, t: performance.now() };
    let vel = { x: 0, y: 0 };
    let moved = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) > 3) {
        moved = true;
        setPanning(true);
        // Captured only once it's a drag, so a plain click still reaches the block or service under it.
        try {
          el.setPointerCapture(ev.pointerId);
        } catch {}
      }
      if (!moved) return;
      const now = performance.now();
      const dt = Math.max(1, now - last.t);
      vel = { x: 0.8 * ((ev.clientX - last.x) / dt) + 0.2 * vel.x, y: 0.8 * ((ev.clientY - last.y) / dt) + 0.2 * vel.y };
      last = { x: ev.clientX, y: ev.clientY, t: now };
      g.jump({ x: origin.x + dx, y: origin.y + dy });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setPanning(false);
      if (!moved) {
        if (!onItem && open) select(null);
        return;
      }
      panMovedAt.current = Date.now();
      if (performance.now() - last.t < 60) {
        const speed = Math.hypot(vel.x, vel.y);
        const k = speed > 2.2 ? 2.2 / speed : 1;
        const v = g.values;
        g.set({ x: v.x + vel.x * k * 160, y: v.y + vel.y * k * 160 }, springs.gentle);
      }
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  // Keep the selected service visible beside the panel.
  useEffect(() => {
    if (!selected) return;
    const t = setTimeout(() => {
      const r = registry.rects.get(selected.id);
      const root = rootRef.current;
      if (!root) return;
      if (!r) {
        // Its block is closed (or off screen): zoom into the block first.
        const hit = serviceIndex.get(selected.id);
        const b = hit && blocksRef.current.find((x) => x.p.project.id === hit.p.project.id);
        if (b) zoomToBlock(b);
        return;
      }
      const c = cam.current!.targets;
      const W = root.clientWidth - panelW;
      const sx = r.x * c.z + c.x;
      const ex = (r.x + r.w) * c.z + c.x;
      const sy = r.y * c.z + c.y;
      const ey = (r.y + r.h) * c.z + c.y;
      let dx = 0;
      let dy = 0;
      if (ex > W - 40) dx = W - 40 - ex;
      if (sx + dx < 40) dx = 40 - sx;
      if (sy < 80) dy = 80 - sy;
      if (ey > root.clientHeight - 40) dy = root.clientHeight - 40 - ey;
      if (dx || dy) cam.current!.set({ x: c.x + dx, y: c.y + dy }, springs.camera);
    }, 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  // ── world contents ──

  // Blocks are targets for the router's lines while closed.
  const router = useMemo(() => routerRect(blocks), [blocks]);
  useLayoutEffect(() => {
    for (const b of blocks) registry.set(blockId(b.p.project.id), { x: b.x, y: b.y, w: b.w, h: b.h });
    registry.set(INGRESS_ID, router);
    const ids = blocks.map((b) => blockId(b.p.project.id));
    return () => {
      for (const id of ids) registry.delete(id);
      registry.delete(INGRESS_ID);
    };
  }, [blocks, router]);

  // Services in world coordinates: their saved canvas position, moved into their block.
  const placed = useMemo(() => {
    const out = new Map<string, ServiceView[]>();
    for (const b of blocks) out.set(b.p.project.id, b.p.services.map((s) => ({ ...s, x: s.x + b.ox, y: s.y + b.oy })));
    return out;
  }, [blocks]);

  const gridLeft = blocks.length ? Math.min(...blocks.map((b) => b.x)) : 0;
  const edges: EdgeSpec[] = useMemo(() => {
    const out: EdgeSpec[] = [];
    for (const b of blocks) {
      const pid = b.p.project.id;
      const routed = routedServices(b.p.services);
      if (openIds.has(pid) && deep) {
        const route = routeFor(router, gridLeft, b, true);
        for (const s of routed) out.push({ id: `in-${s.id}`, from: INGRESS_ID, to: s.id, kind: 'ingress', label: s.protocol === 'http' && s.publicHttp ? undefined : `tcp :${s.publicTcpPort}`, active: s.status === 'running', route });
        const byId = new Map(b.p.services.map((s) => [s.id, s]));
        for (const e of b.p.edges) {
          const x = byId.get(e.from);
          const y = byId.get(e.to);
          if (x && y) out.push({ id: `ref-${e.from}-${e.to}`, from: e.from, to: e.to, kind: 'ref', active: x.status === 'running' && y.status === 'running' });
        }
      } else if (routed.length) {
        out.push({ id: `inp-${pid}`, from: INGRESS_ID, to: blockId(pid), kind: 'ingress', active: routed.some((s) => s.status === 'running'), ids: routed.map((s) => s.id), route: routeFor(router, gridLeft, b, false) });
      }
    }
    return out;
  }, [blocks, openIds, deep, router]);
  const hasIngress = edges.some((e) => e.kind === 'ingress');

  // A click on a block (not the end of a drag) zooms into it; until its services are mostly in, the block takes the click.
  const zoomBlockClick = useCallback(
    (b: Block) => {
      if (Date.now() - panMovedAt.current < 80) return;
      zoomToBlock(b);
    },
    [zoomToBlock],
  );

  const onNodeMenu = useCallback(
    (id: string, x: number, y: number) => {
      const hit = indexRef.current.get(id);
      if (!hit) return;
      openMenu(x, y, [
        ...serviceMenu(hit.s, { open: (t) => select(id, t) }),
        { type: 'sep' },
        { label: 'Open project canvas', icon: 'arrowUpRight', onSelect: () => navigate(projectPath(hit.p.project.slug, hit.s.slug)) },
      ]);
    },
    [select],
  );
  const focusNode = useCallback((id: string) => {
    const r = registry.rects.get(id);
    if (r) fitRect(r, { pad: 200, minZ: 1, maxZ: 1 });
  }, [fitRect]);
  const noop = useCallback(() => {}, []);
  const noMulti = useCallback(() => new Set<string>(), []);

  const totalServices = data.projects.reduce((n, p) => n + p.services.length, 0);

  return (
    <div className="project-view map-view">
      <div ref={rootRef} className={`canvas map-canvas ${panning ? 'panning' : ''}`} onPointerDown={onPointerDown}>
        <div className="canvas-grid" ref={gridRef} />
        <div className="canvas-vignette" />
        <Particles edges={edges} getCamera={getCamera} subscribeCamera={subscribeCamera} />
        <div className="world" ref={worldRef}>
          {blocks.map((b) => (
            <ProjectBlock key={b.p.project.id} block={b} open={openIds.has(b.p.project.id) && deep} onZoom={zoomBlockClick} />
          ))}
          <EdgesLayer edges={edges} highlight={selected?.id ?? null} />
          <RouterBlock rect={router} proxyPort={data.proxyPort} blocks={blocks} visible={hasIngress} />
          <div className={`map-nodes ${deep ? '' : 'faded'}`}>
            {blocks.map((b) =>
              openIds.has(b.p.project.id)
                ? placed.get(b.p.project.id)!.map((s, i) => (
                    <ServiceNode
                      key={s.id}
                      index={i}
                      service={s}
                      replicas={b.p.replicas[s.id] ?? []}
                      latest={b.p.latest[s.id] ?? null}
                      selected={selected?.id === s.id}
                      getCamera={getCamera}
                      onSelect={select}
                      onOpenMenu={onNodeMenu}
                      onMoved={noop}
                      onDragState={noop}
                      onStartConnect={noop}
                      onFocusNode={focusNode}
                      connectTarget={false}
                      inMulti={false}
                      getMulti={noMulti}
                      onToggleMulti={noop}
                      readOnly
                    />
                  ))
                : null,
            )}
          </div>
        </div>

        {blocks.length === 0 && (
          <div className="canvas-empty">
            <div className="canvas-empty-card rise-in">
              <h2 className="h2">No projects yet</h2>
              <p className="muted">Every project shows up here, with its services and the requests flowing into them.</p>
              <Button variant="primary" icon="plus" onClick={() => navigate('/')}>
                Projects
              </Button>
            </div>
          </div>
        )}

        <div className="canvas-topleft">
          <div className="project-chip glass canvas-chrome" style={{ position: 'static' }}>
            <Icon name="grid" size={15} />
            <span className="project-chip-name">All projects</span>
            <span className="faint mono" style={{ fontSize: 11 }}>
              {blocks.length} projects · {totalServices} svc
            </span>
          </div>
        </div>
        <div className="canvas-chrome map-hint faint" style={{ right: 16 + panelWidth }}>
          Click a project to open it · scroll or pinch to zoom
        </div>

        <div className="canvas-chrome canvas-controls glass" style={{ left: 16 }}>
          <Tooltip label="Zoom out" kbd="−">
            <button className="cc-btn" onClick={() => zoomCenter(1 / 1.25)} aria-label="Zoom out">
              <Icon name="minus" size={15} />
            </button>
          </Tooltip>
          <Tooltip label="Reset to 100%" kbd="0">
            <button className="cc-zoom mono" onClick={() => zoomCenter(1 / cam.current!.targets.z)}>
              <span ref={zoomLabel}>100%</span>
            </button>
          </Tooltip>
          <Tooltip label="Zoom in" kbd="+">
            <button className="cc-btn" onClick={() => zoomCenter(1.25)} aria-label="Zoom in">
              <Icon name="plus" size={15} />
            </button>
          </Tooltip>
          <span className="cc-sep" />
          <Tooltip label="Show every project" kbd="F">
            <button className="cc-btn" onClick={() => fit(true)} aria-label="Fit">
              <Icon name="fit" size={15} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="panel-wrap" ref={panelRef} style={{ width: panelW }}>
        {selected && state && (
          <ServicePanel key={selected.id} service={selected} tab={tab} onClose={() => select(null)} onTab={(t) => navigate(mapPath(state.project.slug, selected.slug, t))} />
        )}
      </div>
      <VolumeDialogHost />
    </div>
  );
}

// ───────────────────────────── a project block ─────────────────────────────

function ProjectBlock({ block: b, open, onZoom }: { block: Block; open: boolean; onZoom: (b: Block) => void }) {
  useTraffic(null); // re-render once per router tick for the live rate
  const services = b.p.services;
  const routed = routedServices(services);
  let rps = 0;
  let errors = 0;
  for (const s of routed) {
    rps += traffic.data[s.id]?.rps ?? 0;
    errors += traffic.data[s.id]?.errors ?? 0;
  }
  const running = services.filter((s) => s.status === 'running').length;
  const tone = worst(services);
  const live = rps > 0.05;
  return (
    <div
      className={`map-block ${open ? 'open' : ''} ${live ? 'live' : ''}`}
      data-tone={tone}
      style={{ transform: `translate3d(${b.x}px, ${b.y}px, 0)`, width: b.w, height: b.h }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, .node')) return;
        if (!open) onZoom(b);
      }}
    >
      <div className="map-block-card" />
      <div className="map-block-frame" />
      <div className="map-block-scale">
        <div className="map-block-head">
          <ProjectMark project={b.p.project} size={20} />
          <span className="map-block-name truncate">{b.label}</span>
          <span className="map-block-count faint mono">
            {running}/{services.length}
          </span>
          <span className="spacer" />
          <Tooltip label="Open the project canvas" side="bottom">
            <button className="cc-btn map-block-open" onClick={() => navigate(projectPath(b.p.project.slug))} aria-label={`Open ${b.label}`}>
              <Icon name="arrowUpRight" size={14} />
            </button>
          </Tooltip>
        </div>
        <div className="map-block-body">
          {live && (
            <div className={`map-block-rate tnum ${errors > 0.01 ? 'err' : ''}`}>
              {num(rps)} <span className="faint">req/s</span>
              {errors > 0.01 && <span> · {num(errors)} errors/s</span>}
            </div>
          )}
          {services.length === 0 ? (
            <span className="faint">No services yet</span>
          ) : (
            services.map((s) => (
              <span key={s.id} className="map-chip" data-tone={serviceTone[s.status]}>
                <span className="map-dot" />
                <span className="truncate">{s.name}</span>
              </span>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────── the edge router ─────────────────────────────

/** Where outside traffic enters: the map's counterpart of the canvas's Edge node, readable at any zoom. */
function RouterBlock({ rect, proxyPort, blocks, visible }: { rect: Rect; proxyPort: number; blocks: Block[]; visible: boolean }) {
  useTraffic(null);
  let rps = 0;
  let routedProjects = 0;
  for (const b of blocks) {
    const routed = routedServices(b.p.services);
    if (routed.length) routedProjects++;
    for (const s of routed) rps += traffic.data[s.id]?.rps ?? 0;
  }
  return (
    <div className={`map-block map-router ${visible ? '' : 'quiet'} ${rps > 0.05 ? 'live' : ''}`} style={{ transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`, width: rect.w, height: rect.h }} aria-label="Edge router">
      <div className="map-block-card" />
      <div className="map-block-scale">
        <div className="map-block-head">
          <span className="ingress-icon">
            <Icon name="globe" size={14} />
          </span>
          <span className="map-block-name">Edge</span>
          <span className="map-block-count faint mono">:{proxyPort}</span>
        </div>
        <div className="map-router-body">
          <span className="map-router-rate tnum">
            <b>{num(rps)}</b> req/s
          </span>
          <span className="faint">
            {routedProjects} project{routedProjects === 1 ? '' : 's'} routed
          </span>
        </div>
      </div>
    </div>
  );
}
