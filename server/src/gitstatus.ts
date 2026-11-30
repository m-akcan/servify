/**
 * Deploy results as GitHub commit statuses: a deploy of a commit from a github.com repository marks that commit
 * "pending" while it deploys, then "success" (live) or "failure" — the ✓/✗ next to the commit, the branch and pull
 * requests, linking to the deployment in the dashboard. One status per service ("servify/<project>/<service>").
 *
 * Token: the service's own access token (a fine-grained token needs Commit statuses → Read and write), else the
 * instance's GitHub token (Settings → Git webhooks). No token, no statuses. Rollbacks and restarts don't report:
 * they bring back a commit that already had its result.
 */
import { kv, services as servicesTable, projects as projectsTable } from './db.ts';
import { sealJson, openJson, isSealed } from './crypto.ts';
import { recordActivity, type Actor } from './events.ts';
import { getSettings } from './settings.ts';
import { HttpError } from './util.ts';
import type { Deployment } from './types.ts';
import { inDrill } from './drill.ts';

const API = (process.env.SERVIFY_GITHUB_API || 'https://api.github.com').replace(/\/$/, '');
const MASK = '••••••••';

type GitHubSettings = { statuses: boolean; token?: string };
type Delivery = { at: number; repo: string; sha: string; context: string; state: string; ok: boolean; error: string | null };

let cache: GitHubSettings | null = null;
export function githubSettings(): GitHubSettings {
  if (cache) return cache;
  const raw = kv.get('github.settings');
  const s: GitHubSettings = { statuses: true, ...(raw ? (isSealed(raw) ? openJson<GitHubSettings>(raw) : JSON.parse(raw)) : {}) };
  cache = s;
  return s;
}

const deliveries: Delivery[] = [];
export function publicGitHub() {
  const s = githubSettings();
  return { statuses: s.statuses, token: s.token ? MASK : '', deliveries: deliveries.slice(-20).reverse() };
}

export function updateGitHub(actor: Actor, body: { statuses?: unknown; token?: unknown }) {
  const s = { ...githubSettings() };
  if (body.statuses !== undefined) s.statuses = body.statuses === true;
  if (body.token !== undefined && body.token !== MASK) {
    const t = String(body.token ?? '').trim();
    if (t.length > 300) throw new HttpError(400, 'that token is too long');
    s.token = t || undefined;
  }
  cache = s;
  kv.set('github.settings', sealJson(s));
  recordActivity(actor, 'github.updated', `Commit statuses ${s.statuses ? 'on' : 'off'}${s.token ? ' (with an instance GitHub token)' : ''}`, null, null);
  return publicGitHub();
}

/** owner/repo of a github.com repository URL (https, ssh or owner/repo shorthand). */
export function githubRepo(url: string): { owner: string; repo: string } | null {
  const u = url.trim().replace(/^git@github\.com:/, 'https://github.com/');
  const short = /^([\w.-]+)\/([\w.-]+)$/.exec(u);
  if (short) return { owner: short[1], repo: short[2].replace(/\.git$/, '') };
  const m = /^(?:https?:\/\/)?(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  return m ? { owner: m[1], repo: m[2] } : null;
}

const sent = new Map<string, string>();

/** Called on every deployment change: report it when the commit and the state are new. Never throws. */
export function reportDeployment(dep: Deployment) {
  if (inDrill()) return; // the commits belong to the real Servify's deploys
  try {
    if (!dep.commitSha || dep.trigger === 'rollback' || dep.trigger === 'restart') return;
    const src = dep.config?.source;
    if (!src || src.type !== 'git') return;
    const gh = githubRepo(src.repo);
    if (!gh) return;
    const settings = githubSettings();
    if (!settings.statuses) return;
    const token = src.token || settings.token;
    if (!token) return;
    const state = dep.status === 'active' ? 'success' : dep.status === 'failed' ? 'failure' : dep.status === 'cancelled' ? 'error' : dep.status === 'deploying' || dep.status === 'building' || dep.status === 'queued' ? 'pending' : null;
    if (!state) return;
    if (sent.get(dep.id) === state) return;
    sent.set(dep.id, state);
    if (sent.size > 500) sent.delete(sent.keys().next().value!);
    const svc = servicesTable.get(dep.serviceId);
    const project = projectsTable.get(dep.projectId);
    const context = `servify/${project?.slug ?? 'project'}/${svc?.slug ?? 'service'}`;
    const description = state === 'pending' ? 'Deploying…' : state === 'success' ? 'Live' : state === 'error' ? 'Cancelled' : `Deploy failed${dep.error ? `: ${dep.error}` : ''}`;
    const base = getSettings().dashboardUrl;
    const target = base && project && svc ? `${base.replace(/\/$/, '')}/p/${encodeURIComponent(project.slug)}/${svc.id}/deployments` : undefined;
    void post(gh, dep.commitSha, token, { state, context, description: description.slice(0, 140), ...(target ? { target_url: target } : {}) });
  } catch (e) {
    console.error('[gitstatus]', (e as Error).message);
  }
}

async function post(gh: { owner: string; repo: string }, sha: string, token: string, body: { state: string; context: string; description: string; target_url?: string }) {
  const d: Delivery = { at: Date.now(), repo: `${gh.owner}/${gh.repo}`, sha: sha.slice(0, 12), context: body.context, state: body.state, ok: false, error: null };
  try {
    const res = await fetch(`${API}/repos/${gh.owner}/${gh.repo}/statuses/${sha}`, {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'servify', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    d.ok = res.ok;
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { message?: string } | null;
      d.error = `HTTP ${res.status}${j?.message ? `: ${j.message}` : ''}${res.status === 403 || res.status === 404 ? ' — the token needs Commit statuses → Read and write on this repository' : ''}`;
    }
  } catch (e) {
    d.error = (e as Error).message;
  }
  deliveries.push(d);
  if (deliveries.length > 50) deliveries.shift();
  if (d.error) console.error(`[gitstatus] ${d.repo}@${d.sha} ${d.state}: ${d.error}`);
}
