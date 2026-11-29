/**
 * MCP server: every Servify capability as a tool, attributed to the calling agent's token.
 * Transport: Streamable HTTP (stateless) at /mcp. `servify mcp` bridges stdio → HTTP.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import * as ops from './ops.ts';
import { deployments as deploymentsTable, services as servicesTable } from './db.ts';
import { config } from './config.ts';
import type { Principal } from './auth.ts';
import { sleep } from './util.ts';
import { replicasOf } from './engine.ts';
import { restoreBackup, testRestore } from './backups.ts';
import { environmentsOf, createEnvironment, setPreviews } from './envs.ts';
import { listCertificates } from './certs.ts';
import { listVolumes, createVolume, attachVolume, detachVolume, deleteVolume, shareVolume, removeMount } from './volumes.ts';
import { switchover, clusterStatus } from './pgcluster.ts';
import { planMove, moveServiceToProject } from './moveproject.ts';
import { listServers } from './nodes.ts';
import { queryAccessLog, accessSummary } from './accesslog.ts';
import { searchLogs, searchScope, logContext, projectOfService } from './logsearch.ts';
import * as uptime from './uptime.ts';
import { TOOL_POLICIES, type TargetKind } from './policy.ts';
import { diskState, diskSummary, fmt } from './diskguard.ts';
import { checkCall, inReach, reachIds, isScoped } from './scopes.ts';
import { listServiceFiles, getServiceFile, setServiceFile, deleteServiceFile, FILE_MAX_BYTES, FILES_TOTAL_MAX, type SetFileInput } from './files.ts';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}

function wrap<A>(fn: (args: A) => Promise<unknown> | unknown) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
    }
  };
}

const INSTRUCTIONS = `Servify is a local-first PaaS running on this machine. It hosts services from Docker images, git repositories, local folders or templates (postgres, redis, …) inside projects.
- HTTP services get a URL like http://<service>.<project>.localhost:${config.proxyPort} served by a built-in load balancer.
- Scale with scale_service; replicas sit behind the load balancer (strategy configurable). Services with volumes are single-replica.
- Variables can reference other services: \${{ postgres.DATABASE_URL }}. Variable/config changes take effect on the next deploy.
- Config files (set_service_file): files like nginx.conf placed into the service's containers at an absolute path; contents are secrets (masked below write).
- Deploys are async: call wait_for_deployment after create_service/deploy_service to get the outcome and build log tail.
- Services can be referred to by id, slug, or "project/service".
- Projects can have environments (staging, pr-12 previews…): full copies with their own URLs and data. Use list_environments / create_environment.
- Databases and volumes can be backed up (backup_service) and restored (restore_backup). Logs, metrics and the HTTP access log are kept for 7 days.
- A service with a schedule (update_service schedule, then deploy) runs as a cron job: list_runs shows runs, skipped starts (with why) and late catch-up runs. scheduleCatchUp (jobs, default off) and backup.catchUp (default on) run a start missed while Servify was down once, late. A job or backup that keeps failing notifies once, then a reminder now and then, and once when it recovers.
- Hardening (update_service capDrop/capAdd/noNewPrivileges/readOnlyRootfs/tmpfs, then deploy): e.g. capDrop ["ALL"] plus only the capabilities the app needs, and a read-only root filesystem with tmpfs for /tmp and other folders it writes to. Extra capabilities beyond Docker's default set are owner only; a read-only root filesystem can't have config files.
- Access control (update_service access): allow/deny lists of IPs or CIDRs ("private" = LAN/VPN only), basic auth (password stored hashed, shown masked) and a per-client rate limit. get_service lists accessWarnings — e.g. a reverse proxy in front that isn't in SERVIFY_TRUSTED_PROXIES makes every visitor look like the proxy; tell the user.
- get_access_summary / get_access_log answer "how many visitors, from where, which crawlers" for an HTTP service (no IPs are stored).
- import_compose turns a docker-compose.yml into a project (use dry_run first to see the mapping and warnings).
- Containers already running outside Servify (old docker compose / docker run setups): list_docker_containers, then plan_container_migration for the mapping and warnings. The migration itself is owner-only in the dashboard.
- When a disk runs low, Servify protects it: builds, image pulls and folder backups are refused (error "Low disk space: …") and logs/metrics stop being stored until there is room. overview says so; deleting services, volumes, backups or old deployments frees space and is always allowed.`;

function lowDiskNote(d: ReturnType<typeof diskSummary>): string {
  const low = d.disks.filter((x) => x.level !== 'ok').map((x) => `${x.name}: ${fmt(x.freeBytes ?? 0)} free of ${fmt(x.totalBytes ?? 0)} (${x.level === 'protect' ? `protected below ${fmt(x.protectBytes ?? 0)}` : `warning below ${fmt(x.warnBytes ?? 0)}`})`);
  const fx = [d.paused.length && `Paused: ${d.paused.join('; ')}.`, d.refused.length && `Refused: ${d.refused.join('; ')}.`].filter(Boolean).join(' ');
  return `LOW DISK SPACE (${d.level}) — ${low.join('; ')}. ${fx} ${d.howToFree ?? ''}`.replace(/\s+/g, ' ').trim();
}

function scopeNote(p: Principal): string {
  if (p.actor.type === 'user') return '';
  const what = p.scope === 'read' ? 'read-only' : p.scope === 'deploy' ? 'deploy-only (deploy, restart, roll back, update images; read status and logs; no settings, variables, volumes, domains or deletes; secrets masked)' : 'read and write';
  const where = isScoped(p) ? `, limited to ${p.projects!.length} project(s) and their environments — overview lists them; it cannot create projects` : '';
  return `\n- This token is ${what}${where}. Owner-only actions (servers, instance settings, host folders, published ports…) need the dashboard.`;
}

export function buildMcpServer(principal: Principal): McpServer {
  const server = new McpServer({ name: 'servify', version: config.version }, { instructions: INSTRUCTIONS + scopeNote(principal) });
  const actor = principal.actor;
  const write = principal.scope === 'write';
  const view = { revealSecrets: write };

  /**
   * Every tool goes through its entry in policy.ts before it runs: the token's level, then (for tokens limited to some
   * projects) that the project, service, deployment, volume or backup its arguments name is in reach. A tool missing
   * from the table answers the owner only.
   */
  const register = server.registerTool.bind(server) as (name: string, def: any, cb: (args: any, extra: any) => Promise<ToolResult>) => unknown;
  const tool = (name: string, def: any, cb: (args: any) => Promise<ToolResult>) =>
    register(name, def, async (args: any) => {
      const a = args ?? {};
      try {
        const policy = TOOL_POLICIES[name];
        const targets = Object.entries(policy?.params ?? {}).map(([k, kind]) => [kind, a[k]] as [TargetKind, unknown]);
        checkCall(principal, policy, targets, { skipSafetyBackup: a.skipSafetyBackup });
      } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true };
      }
      return cb(a);
    });
  /** Deployments come back with their variables masked unless the token may see secrets. */
  const dep = (d: Parameters<typeof ops.serializeDeployment>[0]) => ops.serializeDeployment(d, view);

  const svcRef = z.string().describe('Service id, slug, or "project/service"');
  const projRef = z.string().describe('Project id or slug');

  tool(
    'overview',
    { title: 'Overview', description: 'List all projects and their services with status, replicas and URLs. Start here.', inputSchema: {} },
    async () => {
      const r = await wrap(() =>
        ops.listProjects().filter((p) => inReach(principal, p.id)).map((p) => ({
          id: p.id,
          name: p.name,
          slug: p.slug,
          services: servicesTable.all('WHERE project_id = ?', p.id).map(ops.serviceSummary),
        })),
      )({});
      // Low disk space: said after the list (its shape stays the same), without host paths.
      const disk = diskSummary();
      if (!r.isError && disk.level !== 'ok') r.content.push({ type: 'text', text: lowDiskNote(disk) });
      return r;
    },
  );

  tool(
    'create_project',
    { description: 'Create a new project (a canvas that groups services sharing a private network).', inputSchema: { name: z.string() } },
    wrap(({ name }: { name: string }) => {
      return ops.createProject(actor, { name });
    }),
  );

  tool(
    'delete_project',
    { description: 'Delete a project and ALL its services, containers and volumes. Irreversible.', inputSchema: { project: projRef }, annotations: { destructiveHint: true } },
    wrap(async ({ project }: { project: string }) => {
      await ops.deleteProject(actor, project);
      return 'deleted';
    }),
  );

  tool(
    'get_project',
    { description: 'Get a project with its services, replicas and service-to-service references.', inputSchema: { project: projRef } },
    wrap(({ project }: { project: string }) => {
      const snap = ops.projectSnapshot(project, view);
      return {
        project: snap.project,
        services: snap.services.map((s) => ({ ...ops.serviceSummary(s), env: s.env, pendingChanges: s.pendingChanges, strategy: s.strategy, port: s.port, protocol: s.protocol })),
        references: snap.edges,
      };
    }),
  );

  tool(
    'list_templates',
    { description: 'List one-click templates (databases, caches, tools).', inputSchema: {} },
    wrap(() => ops.listTemplates().map((t) => ({ id: t.id, name: t.name, description: t.description, image: t.image, category: t.category }))),
  );

  tool(
    'create_service',
    {
      description:
        'Create a service in a project from ONE of: templateId, image, repo (git URL or owner/repo), path (local folder), external (route to another machine, owner only) or redirect (a URL its domains redirect to). Deploys immediately unless deploy=false. Returns the service and its first deployment id.',
      inputSchema: { project: projRef, ...ops.createServiceInput.shape },
    },
    wrap(async ({ project, ...input }: { project: string } & ops.CreateServiceInput) => {
      return ops.createService(actor, ops.getProjectOrThrow(project).id, input);
    }),
  );

  tool(
    'get_service',
    { description: 'Get full details of a service: config, variables, replicas, URL, pending changes.', inputSchema: { service: svcRef } },
    wrap(({ service }: { service: string }) => {
      const s = ops.getServiceOrThrow(service);
      return { ...ops.serializeService(s, view), replicas: replicasOf(s.id) };
    }),
  );

  tool(
    'update_service',
    {
      description: 'Update service settings (name, source, port, healthcheck incl. autoRestart/restartAfterSec for hung replicas, strategy, domains, access control (IP allow/deny lists, basic auth, rate limit), autoscale, resources, start command…). Source/env/port changes need deploy_service to take effect; access control applies immediately.',
      inputSchema: { service: svcRef, ...ops.updateServiceInput.omit({ x: true, y: true }).shape },
    },
    wrap(async ({ service, ...patch }: { service: string } & ops.UpdateServiceInput) => {
      return ops.updateService(actor, service, patch);
    }),
  );

  tool(
    'deploy_service',
    {
      description:
        'Build (if needed) and deploy the service with its current settings. Zero-downtime for stateless services. A new image on a service with data first needs a recent backup (reused, or taken first, per its safety backup setting); without one the deployment fails with "no safety backup: …" and nothing changes — tell the user, and pass skipSafetyBackup only if they decide to go ahead anyway. A registry image is pulled when it is `:latest` or not on the server yet; if that pull fails the deployment fails ("pull failed: …") and the running version stays. useCachedImage: true deploys the copy already on the server instead (only when the registry is down and an older image is acceptable).',
      inputSchema: { service: svcRef, useCachedImage: z.boolean().optional(), skipSafetyBackup: z.boolean().optional().describe('Go ahead without the safety backup a new image on a service with data needs (only when the user said so)') },
    },
    wrap(({ service, useCachedImage, skipSafetyBackup }: { service: string; useCachedImage?: boolean; skipSafetyBackup?: boolean }) => {
      ops.assertCanBuild(service);
      return dep(ops.deployService(actor, service, 'agent', { useCachedImage: useCachedImage === true, skipSafetyBackup: skipSafetyBackup === true }));
    }),
  );

  tool(
    'wait_for_deployment',
    {
      description: 'Wait until a deployment finishes (active/failed/cancelled) and return its status plus the tail of its build/deploy log.',
      inputSchema: { deployment: z.string(), timeoutSec: z.number().int().min(1).max(900).optional().describe('default 300') },
    },
    wrap(async ({ deployment, timeoutSec }: { deployment: string; timeoutSec?: number }) => {
      const deadline = Date.now() + (timeoutSec ?? 300) * 1000;
      let d = deploymentsTable.get(deployment);
      if (!d) throw new Error('deployment not found');
      while (Date.now() < deadline && ['queued', 'building', 'deploying'].includes(d!.status)) {
        await sleep(1000);
        d = deploymentsTable.get(deployment);
      }
      const logs = ops.deploymentLogs(deployment).slice(-40).map((l) => l.text);
      return { status: d!.status, error: d!.error, image: d!.image, finished: !['queued', 'building', 'deploying'].includes(d!.status), logTail: logs };
    }),
  );

  tool(
    'scale_service',
    { description: 'Set the number of replicas. Traffic is load-balanced across healthy replicas.', inputSchema: { service: svcRef, replicas: z.number().int().min(0).max(32) } },
    wrap(async ({ service, replicas }: { service: string; replicas: number }) => {
      const s = await ops.scaleService(actor, service, replicas);
      return ops.serviceSummary(s);
    }),
  );

  tool(
    'restart_service',
    { description: 'Zero-downtime restart: roll the current image onto fresh replicas.', inputSchema: { service: svcRef, skipSafetyBackup: z.boolean().optional().describe('Go ahead without the safety backup a new image on a service with data needs (only when the user said so)') } },
    wrap(({ service, skipSafetyBackup }: { service: string; skipSafetyBackup?: boolean }) => {
      return dep(ops.restartService(actor, service, { skipSafetyBackup: skipSafetyBackup === true }));
    }),
  );

  tool(
    'stop_service',
    { description: 'Stop all replicas of a service (keeps config and volumes).', inputSchema: { service: svcRef } },
    wrap(async ({ service }: { service: string }) => {
      return ops.serviceSummary(await ops.stopService(actor, service));
    }),
  );

  tool(
    'start_service',
    { description: 'Start a stopped service.', inputSchema: { service: svcRef } },
    wrap(({ service }: { service: string }) => {
      return ops.startService(actor, service);
    }),
  );

  tool(
    'delete_service',
    {
      description:
        'Delete a service, its containers and built images. Its volumes stay as detached volumes with their data, unless deleteVolumes is true (then the data is gone for good — after a recent backup of it is found, or taken first; if that is impossible nothing is deleted and the error says why).',
      inputSchema: {
        service: svcRef,
        deleteVolumes: z.boolean().optional().describe('Also delete the data in its volumes (default false)'),
        keepVolumes: z.boolean().optional().describe('Older name for the default; true always keeps the volumes'),
        skipSafetyBackup: z.boolean().optional().describe('With deleteVolumes: delete the data without a safety backup (only when the user said so)'),
      },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ service, deleteVolumes, keepVolumes, skipSafetyBackup }: { service: string; deleteVolumes?: boolean; keepVolumes?: boolean; skipSafetyBackup?: boolean }) => {
      const wipe = deleteVolumes === true && keepVolumes !== true;
      await ops.deleteService(actor, service, { deleteVolumes: wipe, skipSafetyBackup: skipSafetyBackup === true });
      return wipe ? 'deleted, with its volumes' : 'deleted (its volumes, if any, are kept as detached volumes)';
    }),
  );

  tool(
    'rollback_service',
    { description: 'Redeploy a previous deployment (by id, see list_deployments). An older image on a service with data needs a safety backup like a deploy.', inputSchema: { service: svcRef, deploymentId: z.string(), skipSafetyBackup: z.boolean().optional().describe('Go ahead without the safety backup a new image on a service with data needs (only when the user said so)') } },
    wrap(({ service, deploymentId, skipSafetyBackup }: { service: string; deploymentId: string; skipSafetyBackup?: boolean }) => {
      return dep(ops.rollbackService(actor, service, deploymentId, { skipSafetyBackup: skipSafetyBackup === true }));
    }),
  );

  tool(
    'update_image',
    {
      description:
        "Ship a new version of an image service: switch it to another tag of its image (e.g. the tag CI just pushed) and deploy, or without a tag pull its current tag again and deploy. For a build, rebuild on a freshly pulled base image (a tag sets the build argument the base image's tag comes from). Returns the deployment — follow it with wait_for_deployment. A new image on a service with data first needs a recent safety backup, like deploy_service.",
      inputSchema: {
        service: svcRef,
        tag: z.string().optional().describe('The tag to switch to, e.g. "1.4.2" or "sha-3f2a1c9"; the repository stays the same'),
        skipSafetyBackup: z.boolean().optional().describe('Go ahead without the safety backup a new image on a service with data needs (only when the user said so)'),
      },
    },
    wrap(async ({ service, tag, skipSafetyBackup }: { service: string; tag?: string; skipSafetyBackup?: boolean }) =>
      dep(await ops.updateServiceImage(actor, service, tag?.trim() || null, { skipSafetyBackup: skipSafetyBackup === true })),
    ),
  );

  tool(
    'set_variables',
    {
      description: 'Set environment variables (merged unless replace=true). Values may reference other services: ${{ postgres.DATABASE_URL }}. Redeploy to apply.',
      inputSchema: { service: svcRef, variables: z.record(z.string(), z.string()), replace: z.boolean().optional(), secretKeys: z.array(z.string()).optional() },
    },
    wrap(({ service, variables, replace, secretKeys }: { service: string; variables: Record<string, string>; replace?: boolean; secretKeys?: string[] }) => {
      const s = ops.setVariables(actor, service, variables, { replace, secretKeys });
      return { env: Object.keys(s.env), pendingChanges: s.pendingChanges };
    }),
  );

  tool(
    'delete_variable',
    { description: 'Remove one environment variable.', inputSchema: { service: svcRef, key: z.string() } },
    wrap(({ service, key }: { service: string; key: string }) => {
      return Object.keys(ops.deleteVariable(actor, service, key).env);
    }),
  );

  tool(
    'list_service_files',
    { description: 'Config files of a service: files Servify places into every container (replicas, cron runs, pre-deploy) at an absolute path before it starts. Lists path, size, mode, owner, read-only — no contents.', inputSchema: { service: svcRef } },
    wrap(({ service }: { service: string }) => listServiceFiles(ops.getServiceOrThrow(service))),
  );

  tool(
    'get_service_file',
    { description: 'One config file with its content (utf8 text, or base64 for binary files). Read-only and deploy tokens get it masked.', inputSchema: { service: svcRef, path: z.string().describe('Absolute path inside the container, e.g. /etc/nginx/nginx.conf') } },
    wrap(({ service, path }: { service: string; path: string }) => getServiceFile(ops.getServiceOrThrow(service), path, write)),
  );

  tool(
    'set_service_file',
    {
      description: `Add or replace a config file: placed into every container of the service at that absolute path before it starts (an image file there is replaced). Max ${FILE_MAX_BYTES / 1024 / 1024} MB each, ${FILES_TOTAL_MAX / 1024 / 1024} MB per service. Not under /proc /sys /dev, and not in or over a volume or host folder mount. Content is optional when only mode/uid/gid/readOnly change or when renaming (renameFrom). readOnly places it without write permission. Takes effect on the next deploy or restart (cron jobs: next run).`,
      inputSchema: {
        service: svcRef,
        path: z.string(),
        content: z.string().optional(),
        encoding: z.enum(['utf8', 'base64']).optional(),
        mode: z.string().optional().describe('Octal permission bits, default "0644"'),
        uid: z.number().int().min(0).nullable().optional(),
        gid: z.number().int().min(0).nullable().optional(),
        readOnly: z.boolean().optional(),
        renameFrom: z.string().optional(),
      },
    },
    wrap((args: SetFileInput & { service: string }) => {
      const { service, ...input } = args;
      const svc = ops.getServiceOrThrow(service);
      const file = setServiceFile(actor, svc, input);
      return { file, pendingChanges: ops.pendingChanges(ops.getServiceOrThrow(svc.id)) };
    }),
  );

  tool(
    'delete_service_file',
    { description: 'Remove a config file from a service (containers keep their copy until the next deploy or restart).', inputSchema: { service: svcRef, path: z.string() } },
    wrap(({ service, path }: { service: string; path: string }) => deleteServiceFile(actor, ops.getServiceOrThrow(service), path)),
  );

  tool(
    'list_deployments',
    { description: 'Recent deployments of a service, newest first.', inputSchema: { service: svcRef, limit: z.number().int().min(1).max(100).optional() } },
    wrap(({ service, limit }: { service: string; limit?: number }) =>
      ops.listDeployments(service, limit ?? 10, view).map((d) => ({
        id: d.id,
        status: d.status,
        trigger: d.trigger,
        actor: d.actor,
        source: d.sourceLabel,
        image: d.image,
        error: d.error,
        createdAt: new Date(d.createdAt).toISOString(),
      })),
    ),
  );

  tool(
    'get_deployment_logs',
    { description: 'Build + deploy log of a deployment.', inputSchema: { deployment: z.string(), tail: z.number().int().min(1).max(2000).optional() } },
    wrap(({ deployment, tail }: { deployment: string; tail?: number }) => ops.deploymentLogs(deployment).slice(-(tail ?? 200)).map((l) => l.text).join('\n')),
  );

  tool(
    'get_service_logs',
    {
      description: 'Runtime logs across all replicas, kept for 7 days (prefixed with replica index). Survive redeploys and restarts.',
      inputSchema: {
        service: svcRef,
        tail: z.number().int().min(1).max(2000).optional(),
        search: z.string().optional(),
        since_minutes: z.number().min(1).max(10080).optional().describe('Only lines from the last N minutes'),
        deployment_id: z.string().optional().describe('Only lines from one deployment (e.g. the previous one)'),
      },
    },
    wrap(async ({ service, tail, search, since_minutes, deployment_id }: { service: string; tail?: number; search?: string; since_minutes?: number; deployment_id?: string }) => {
      const lines = await ops.serviceLogs(service, { tail: tail ?? 100, search, since: since_minutes ? Date.now() - since_minutes * 60_000 : undefined, deploymentId: deployment_id });
      return lines.map((l) => `[#${l.replica}] ${new Date(l.ts).toISOString()} ${l.text}`).join('\n') || '(no logs)';
    }),
  );

  tool(
    'search_logs',
    {
      description:
        'Search the runtime logs of every service at once (kept for 7 days), newest first. Words must all appear (any order, case-insensitive); "quoted text" must appear as written; regex: true takes a JavaScript regular expression instead. Level is read from the text (error: error/fatal/panic/exception/failed…; warn: warn/warning). If done is false, call again with before = next for older matches. Use get_log_context with a hit id for the lines around it.',
      inputSchema: {
        q: z.string().max(500).optional().describe('Search text; empty = newest lines'),
        regex: z.boolean().optional(),
        projects: z.array(z.string()).max(50).optional().describe('Project ids or slugs (default: all you can reach)'),
        services: z.array(z.string()).max(100).optional().describe('Service ids, slugs or "project/service"'),
        level: z.array(z.enum(['error', 'warn'])).optional(),
        stream: z.enum(['stdout', 'stderr']).optional(),
        since: z.string().optional().describe('ISO time or epoch ms'),
        until: z.string().optional().describe('ISO time or epoch ms'),
        since_minutes: z.number().min(1).max(10080).optional().describe('Only lines from the last N minutes'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50'),
        before: z.number().int().optional().describe('`next` from the previous call'),
      },
    },
    wrap(async (a: { q?: string; regex?: boolean; projects?: string[]; services?: string[]; level?: ('error' | 'warn')[]; stream?: 'stdout' | 'stderr'; since?: string; until?: string; since_minutes?: number; limit?: number; before?: number }) => {
      const time = (v: string | undefined, name: string) => {
        if (!v) return undefined;
        const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
        if (!Number.isFinite(n)) throw new Error(`${name} must be epoch milliseconds or an ISO date`);
        return n;
      };
      const r = await searchLogs(
        {
          q: a.q,
          regex: a.regex,
          services: searchScope(principal, { projects: a.projects, services: a.services }),
          levels: a.level,
          stream: a.stream,
          since: a.since_minutes ? Date.now() - a.since_minutes * 60_000 : time(a.since, 'since'),
          until: time(a.until, 'until'),
        },
        { before: a.before, limit: a.limit ?? 50, budgetMs: 1500 },
      );
      // Bounded: long lines are cut so a page stays readable.
      const lines = r.hits.map((h) => `${h.id} ${new Date(h.ts).toISOString()} ${h.projectName}/${h.serviceSlug || h.serviceName} #${h.replica} ${h.stream}${h.level ? ` ${h.level}` : ''}: ${h.text.length > 500 ? `${h.text.slice(0, 500)}…` : h.text}`);
      const tail = r.done ? '(end: no older matches)' : `(more may be older: before=${r.next}${r.searchedTo ? `, searched back to ${new Date(r.searchedTo).toISOString()}` : ''})`;
      return `${r.hits.length} hit(s), format "<id> <time> <project>/<service> #<replica> <stream> [level]: <text>"\n${lines.join('\n')}${lines.length ? '\n' : ''}${tail}`;
    }),
  );

  tool(
    'get_log_context',
    {
      description: 'The log lines of the same service just before and after one search_logs hit (by its id).',
      inputSchema: {
        id: z.number().int().describe('Hit id from search_logs'),
        before: z.number().int().min(0).max(100).optional().describe('Default 10'),
        after: z.number().int().min(0).max(100).optional().describe('Default 10'),
      },
    },
    wrap(async ({ id, before, after }: { id: number; before?: number; after?: number }) => {
      const r = logContext({ id }, { before, after }, (sid) => inReach(principal, projectOfService(sid)));
      const fmtLine = (l: { id: number; ts: number; replica: number; text: string }, mark = ' ') => `${mark} ${new Date(l.ts).toISOString()} #${l.replica} ${l.text}`;
      return [`${r.serviceName}:`, ...r.before.map((l) => fmtLine(l)), fmtLine(r.line, '>'), ...r.after.map((l) => fmtLine(l))].join('\n');
    }),
  );

  tool(
    'get_access_log',
    {
      description:
        'HTTP access log of a service from the router, newest first, kept for 7 days: time, host, method, path+query, status, bytes, ms, referrer, user agent, replica, bot flag and a visitor key (a daily-salted hash; no IPs are stored). Page with `before` = the previous `next`.',
      inputSchema: {
        service: svcRef,
        since: z.string().optional().describe('ISO time or epoch ms'),
        until: z.string().optional().describe('ISO time or epoch ms'),
        since_minutes: z.number().min(1).max(10080).optional().describe('Only requests from the last N minutes'),
        path: z.string().optional().describe('Path prefix ("/blog"), or a glob with * ("*.php")'),
        status: z.string().optional().describe('404, 4xx, or a list like "301,302,5xx"'),
        q: z.string().optional().describe('Substring of path, referrer, user agent or host'),
        bot: z.boolean().optional().describe('true = only bots/crawlers, false = only people'),
        visitor: z.string().optional().describe('Only one visitor key'),
        limit: z.number().int().min(1).max(1000).optional().describe('Default 100'),
        before: z.string().optional().describe('Paging cursor: `next` from the previous call'),
      },
    },
    wrap((a: { service: string; since?: string; until?: string; since_minutes?: number; path?: string; status?: string; q?: string; bot?: boolean; visitor?: string; limit?: number; before?: string }) => {
      const time = (v?: string) => (v ? (/^\d+$/.test(v) ? Number(v) : Date.parse(v)) : undefined);
      const since = a.since_minutes ? Date.now() - a.since_minutes * 60_000 : time(a.since);
      const until = time(a.until);
      if (Number.isNaN(since) || Number.isNaN(until)) throw new Error('since/until must be ISO times or epoch ms');
      return queryAccessLog(ops.getServiceOrThrow(a.service).id, { since, until, path: a.path, status: a.status, q: a.q, bot: a.bot, visitor: a.visitor, limit: a.limit, before: a.before });
    }),
  );

  tool(
    'get_access_summary',
    {
      description:
        'One UTC day of a service’s HTTP traffic: requests and unique visitors with bots/crawlers (GPTBot, ClaudeBot, PerplexityBot, Googlebot…) counted apart from people, status classes, top paths, top referrer hosts, top UTM sources, top user agents and top bots.',
      inputSchema: {
        service: svcRef,
        day: z.string().optional().describe('YYYY-MM-DD in UTC; default today'),
        top: z.number().int().min(1).max(100).optional().describe('Entries per top list (default 20)'),
      },
    },
    wrap(({ service, day, top }: { service: string; day?: string; top?: number }) => accessSummary(ops.getServiceOrThrow(service).id, day, top ?? 20)),
  );

  tool(
    'get_metrics',
    { description: 'Current and recent metrics: requests/s, p95 latency, errors, CPU, memory, per-replica state.', inputSchema: { service: svcRef, seconds: z.number().int().min(10).max(604800).optional().describe('Window; up to 7 days (longer windows are averaged)') } },
    wrap(({ service, seconds }: { service: string; seconds?: number }) => {
      const m = ops.serviceMetrics(service, seconds ?? 60);
      const pts = m.points;
      const avg = (k: 'rps' | 'cpu' | 'memMb' | 'p95' | 'errors') => (pts.length ? pts.reduce((a, p) => a + p[k], 0) / pts.length : 0);
      return {
        windowSec: pts.length,
        avg: { rps: avg('rps'), p95ms: avg('p95'), errorsPerSec: avg('errors'), cpuPercent: avg('cpu'), memMb: avg('memMb') },
        replicas: m.replicas.map((r) => ({ index: r.index, state: r.state, cpu: r.cpu, memMb: r.memMb, rps: r.rps, restarts: r.restarts })),
      };
    }),
  );

  tool(
    'exec_command',
    {
      description: 'Run a command inside a running replica and return its output and exit code (e.g. migrations, diagnostics). A string runs through /bin/sh -c; an array is passed as the argv as is (no shell, so no quoting to get right).',
      inputSchema: { service: svcRef, command: z.union([z.string(), z.array(z.string()).min(1)]), replica: z.number().int().min(0).optional() },
    },
    wrap(async ({ service, command, replica }: { service: string; command: string | string[]; replica?: number }) => {
      return ops.execInService(actor, service, command, replica);
    }),
  );

  tool(
    'export_project',
    { description: 'Export a project as a servify.json spec (services, sources, scaling, variables). Secrets are blanked unless includeSecrets.', inputSchema: { project: projRef, includeSecrets: z.boolean().optional() } },
    wrap(({ project, includeSecrets }: { project: string; includeSecrets?: boolean }) => ops.exportProject(project, { secrets: !!includeSecrets && write })),
  );

  tool(
    'import_project',
    {
      description: 'Create a whole project from a servify.json spec in one call: {"servify":1,"name":"…","services":[{"name":"api","source":{"type":"image","image":"nginx:alpine"},"replicas":2,"env":{…}}]}. Deploys everything unless deploy=false.',
      inputSchema: { spec: z.any(), deploy: z.boolean().optional(), name: z.string().optional() },
    },
    wrap(async ({ spec, deploy, name }: { spec: any; deploy?: boolean; name?: string }) => {
      return ops.importProject(actor, typeof spec === 'string' ? JSON.parse(spec) : spec, { deploy, name });
    }),
  );

  tool(
    'run_job',
    { description: 'Run a scheduled (cron) service now as a one-off container. Use list_runs to see the outcome and output.', inputSchema: { service: svcRef } },
    wrap(async ({ service }: { service: string }) => {
      return ops.runServiceJob(actor, service);
    }),
  );

  tool(
    'list_runs',
    {
      description:
        'Recent runs of a scheduled job: status (succeeded, failed, running, or skipped — a start that did not run, with the reason and how many in a row), exit code, output tail; catchUp marks a run made late for a start missed while Servify was down. get_service → cron.failing says since when it keeps failing.',
      inputSchema: { service: svcRef, limit: z.number().int().min(1).max(100).optional() },
    },
    wrap(({ service, limit }: { service: string; limit?: number }) =>
      ops.serviceRuns(service, limit ?? 10).map((r) =>
        r.status === 'skipped'
          ? { id: r.id, status: r.status, reason: r.reason ?? '', count: r.skipCount ?? 1, at: new Date(r.startedAt).toISOString(), lastAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : null }
          : {
              id: r.id,
              status: r.status,
              exitCode: r.exitCode,
              trigger: r.trigger,
              ...(r.catchUp ? { catchUp: { dueAt: new Date(r.catchUp.dueAt).toISOString(), missed: r.catchUp.missed } } : {}),
              startedAt: new Date(r.startedAt).toISOString(),
              durationMs: r.finishedAt ? r.finishedAt - r.startedAt : null,
              output: r.output.slice(-2000),
            },
      ),
    ),
  );

  tool(
    'load_test',
    { description: 'Send synthetic HTTP traffic to a service through the load balancer (to verify scaling, balancing or autoscaling).', inputSchema: { service: svcRef, rps: z.number().min(1).max(500).optional(), seconds: z.number().int().min(1).max(300).optional() } },
    wrap(({ service, rps, seconds }: { service: string; rps?: number; seconds?: number }) => {
      return ops.loadTest(actor, service, rps ?? 30, seconds ?? 30);
    }),
  );

  tool(
    'get_activity',
    { description: 'Recent activity (who did what — users, agents, system).', inputSchema: { project: projRef.optional(), limit: z.number().int().min(1).max(200).optional() } },
    wrap(({ project, limit }: { project?: string; limit?: number }) =>
      ops.listActivity({ projectId: project ? ops.getProjectOrThrow(project).id : undefined, limit: limit ?? 30, projectIds: reachIds(principal) }).map((a) => ({
        at: new Date(a.ts).toISOString(),
        actor: `${a.actorType}:${a.actor}`,
        summary: a.summary,
      })),
    ),
  );

  tool(
    'backup_service',
    { description: 'Back up a service now: databases (Postgres/MySQL/MongoDB) are dumped, other volumes archived. Returns the backup record.', inputSchema: { service: svcRef, destination: z.string().optional().describe('"local" (default) or a destination id from settings') } },
    wrap(async ({ service, destination }: { service: string; destination?: string }) => {
      return ops.backupNow(actor, service, destination);
    }),
  );

  tool(
    'list_backups',
    { description: 'Backups of a service, newest first (id, status, size, sha256 checksum — missing on older, unverified backups — destination, when, and the last test restore).', inputSchema: { service: svcRef } },
    wrap(({ service }: { service: string }) => ops.serviceBackups(service, 30)),
  );

  tool(
    'restore_backup',
    {
      description: "Replace a service's data with a backup. The backup is checked end to end first (a damaged or incomplete one is refused and nothing changes), then a safety backup is taken and the data rebuilt; the service restarts. Runs in the background — poll list_backups / get_activity.",
      inputSchema: { backup_id: z.string() },
      annotations: { destructiveHint: true },
    },
    wrap(({ backup_id }: { backup_id: string }) => {
      return restoreBackup(actor, backup_id);
    }),
  );

  tool(
    'test_restore',
    {
      description:
        "Prove a backup restores, without touching the service: the archive is read end to end (checksum, gunzip, tar listing) and restored into a scratch volume, or a dump loaded into a throwaway database container of the same image and queried; everything it created is removed. The result is kept on the backup (list_backups → test) and a failure is notified. wait: true returns the backup record when done (can take long for big backups); otherwise it runs in the background.",
      inputSchema: { backup_id: z.string(), wait: z.boolean().optional() },
    },
    wrap(async ({ backup_id, wait }: { backup_id: string; wait?: boolean }) => {
      return testRestore(actor, backup_id, { wait: wait === true });
    }),
  );

  tool(
    'import_compose',
    {
      description: 'Create a project from a docker-compose.yml. Use dry_run first: it returns the mapped services and warnings (privileged, host networking, the Docker socket… are never honoured; host folders, build: contexts (folders of the server) and taking over existing volumes need the owner in the dashboard).',
      inputSchema: {
        yaml: z.string().describe('Contents of docker-compose.yml'),
        env: z.string().optional().describe('Contents of the .env file used for ${VAR} interpolation'),
        base_path: z.string().optional().describe('Absolute folder of the compose file (needed for build: contexts and env_file)'),
        name: z.string().optional(),
        dry_run: z.boolean().optional(),
        deploy: z.boolean().optional().describe('Deploy right away (default true)'),
      },
    },
    wrap(async ({ yaml, env, base_path, name, dry_run, deploy }: { yaml: string; env?: string; base_path?: string; name?: string; dry_run?: boolean; deploy?: boolean }) => {
      // Even a dry run reads files under base_path (env_file, .env): write tokens for all projects only (policy.ts).
      if (dry_run) return ops.planComposeImport({ yaml, env, basePath: base_path, name });
      return ops.importCompose(actor, { yaml, env, basePath: base_path, name, deploy });
    }),
  );

  tool(
    'list_docker_containers',
    {
      description: 'Docker containers that Servify does not manage (started with docker compose or docker run) on this machine or an added server, grouped by Compose project: image (and whether its tag still points to it), state, published ports, volumes/host folders, networks, restart policy, health check. No variable values. An offline server answers with offline: true. To move them into Servify, call plan_container_migration with the same server; running the migration itself is owner-only in the dashboard (or POST /api/migrate as the owner).',
      inputSchema: {
        size: z.boolean().optional().describe('Also ask Docker for disk sizes (slow on big hosts)'),
        server: z.string().optional().describe('Server to look on (id or name from list_servers). Default: this machine.'),
      },
    },
    wrap(async ({ size, server }: { size?: boolean; server?: string }) => (await import('./migrate.ts')).listOutsideContainers({ size: size === true, server: server ?? null })),
  );

  tool(
    'plan_container_migration',
    {
      description: 'Dry run of bringing existing containers into Servify: for a Compose group ("compose:<project>") or a list of containers, the services Servify would create (pinned image, command, user, variable names, published ports kept as they are, volumes taken over in place, host folders kept in place or copied into new volumes with their size and the free disk space, single host files kept in place or copied into config files, start order) and a warning per setting that differs or blocks (host networking, the Docker socket, host folders outside SERVIFY_HOST_MOUNTS…). Nothing changes. Executing the migration (stop the old containers, back up, start, roll back on failure) is owner-only: the dashboard (Projects → Bring in containers) or POST /api/migrate as the owner — tell the user.',
      inputSchema: {
        group: z.string().optional().describe('"compose:<project>" from list_docker_containers'),
        containers: z.array(z.string()).optional().describe('Container names or ids (instead of group)'),
        project: z.string().optional().describe('Existing project to add the services to (default: a new project named after the Compose project)'),
        name: z.string().optional().describe('Name for the new project'),
        server: z.string().optional().describe('Server the containers run on (id or name from list_servers; the services stay there). Default: this machine.'),
        folders: z.record(z.string(), z.enum(['keep', 'copy'])).optional().describe('Per bind-mounted host folder, keyed "<container>:<path in the container>" (see folders[].key in the plan): "keep" = stays a host folder (this machine only, under SERVIFY_HOST_MOUNTS), "copy" = copied into a new Servify volume on that server while the container is stopped (the folder is left untouched). Bind-mounted single files use the same map (folders[].kind = "file"): "keep" = stays a host-file mount (this machine only, under SERVIFY_HOST_MOUNTS), "copy" = read on that server and stored as a config file of the new service at the same path (mode, owner, read-only kept; max 1 MB; see list_service_files). Default: keep where allowed, else copy.'),
      },
    },
    wrap(async (args: { group?: string; containers?: string[]; project?: string; name?: string; server?: string; folders?: Record<string, 'keep' | 'copy'> }) => (await import('./migrate.ts')).planMigration(args, { reveal: false })),
  );

  tool(
    'list_environments',
    { description: 'Environments of a project: production plus copies like staging and pull-request previews, with their slugs (use the slug as the project for other tools).', inputSchema: { project: projRef } },
    wrap(({ project }: { project: string }) => environmentsOf(project)),
  );

  tool(
    'create_environment',
    {
      description: 'Copy a project into a new environment (fresh volumes, no custom domains) with its own URLs. Optionally build git services from another branch.',
      inputSchema: { project: projRef, name: z.string().describe('e.g. staging'), branch: z.string().optional(), deploy: z.boolean().optional() },
    },
    wrap(async ({ project, name, branch, deploy }: { project: string; name: string; branch?: string; deploy?: boolean }) => {
      const env = await createEnvironment(actor, project, { name, branch, deploy });
      return { id: env.id, slug: env.slug, environment: env.envName };
    }),
  );

  tool(
    'set_previews',
    { description: 'Turn pull-request preview environments on or off for a project (needs the git webhook configured on the repository).', inputSchema: { project: projRef, enabled: z.boolean() } },
    wrap(({ project, enabled }: { project: string; enabled: boolean }) => {
      return { previews: setPreviews(actor, project, enabled).previews };
    }),
  );

  tool(
    'list_volumes',
    { description: 'Volumes of a project: name, size, which service they are attached to (or detached) and where they are mounted.', inputSchema: { project: projRef } },
    wrap(({ project }: { project: string }) =>
      listVolumes(ops.getProjectOrThrow(project).id).map((v) => ({
        id: v.id,
        name: v.name,
        attachedTo: v.serviceId ? servicesTable.get(v.serviceId)?.name ?? v.serviceId : null,
        mountPath: v.mountPath,
        sizeBytes: v.sizeBytes,
      })),
    ),
  );

  tool(
    'create_volume',
    { description: 'Create a persistent volume in a project, optionally attaching it to a service right away (the service redeploys).', inputSchema: { project: projRef, name: z.string(), service: svcRef.optional(), mount_path: z.string().optional().describe('e.g. /data') } },
    wrap(async ({ project, name, service, mount_path }: { project: string; name: string; service?: string; mount_path?: string }) => {
      const p = ops.getProjectOrThrow(project);
      return createVolume(actor, p.id, { name, serviceId: service ? ops.getServiceOrThrow(service).id : undefined, mountPath: mount_path });
    }),
  );

  tool(
    'attach_volume',
    { description: 'Attach a detached volume to a service at a mount path. The service redeploys with the data; services with a volume run 1 replica.', inputSchema: { volume: z.string().describe('Volume id or "project/volume"'), service: svcRef, mount_path: z.string() } },
    wrap(async ({ volume, service, mount_path }: { volume: string; service: string; mount_path: string }) => {
      return attachVolume(actor, volume, ops.getServiceOrThrow(service).id, mount_path);
    }),
  );

  tool(
    'detach_volume',
    { description: 'Detach a volume from its service. The data is kept; the service redeploys without it (a database would start empty).', inputSchema: { volume: z.string() }, annotations: { destructiveHint: true } },
    wrap(async ({ volume }: { volume: string }) => {
      return detachVolume(actor, volume);
    }),
  );

  tool(
    'delete_volume',
    {
      description:
        'Permanently delete a detached volume and all its data (keep_data: only forget it, the Docker volume stays). A recent backup holding the volume is required, or taken first; if that is impossible nothing is deleted and the error says why.',
      inputSchema: { volume: z.string(), keep_data: z.boolean().optional(), skip_safety_backup: z.boolean().optional().describe('Delete without a safety backup (only when the user said so)') },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ volume, keep_data, skip_safety_backup }: { volume: string; keep_data?: boolean; skip_safety_backup?: boolean }) => {
      const r = await deleteVolume(actor, volume, { keepData: !!keep_data, skipSafetyBackup: skip_safety_backup === true });
      return { ok: true, ...r };
    }),
  );

  tool(
    'share_volume',
    {
      description: 'Mount a volume into another service of the same project and server: read-only by default (e.g. a backup sidecar reading a game server\'s data), or read and write with writable: true (e.g. a scheduled job of the same app, like Nextcloud\'s cron.php). Read and write means both services write the same files: only safe when the app is designed for it; never for a database\'s files. The volume stays its owner\'s (backups, restores, deletes). The service redeploys. Remove with unmount.',
      inputSchema: { volume: z.string().describe('Volume id or "project/volume"'), service: svcRef, mount_path: z.string(), writable: z.boolean().optional().describe('Mount read and write instead of read-only') },
    },
    wrap(async ({ volume, service, mount_path, writable }: { volume: string; service: string; mount_path: string; writable?: boolean }) => {
      return shareVolume(actor, volume, ops.getServiceOrThrow(service).id, mount_path, { writable: writable === true });
    }),
  );

  tool(
    'unmount',
    { description: 'Remove a share or a host folder from a service (nothing is deleted). The service redeploys.', inputSchema: { service: svcRef, mount_path: z.string() } },
    wrap(async ({ service, mount_path }: { service: string; mount_path: string }) => {
      return removeMount(actor, ops.getServiceOrThrow(service).id, mount_path);
    }),
  );

  tool(
    'cluster_status',
    { description: 'Database cluster status: which replica is the primary, each standby\'s replication lag and sync state, failover settings.', inputSchema: { service: svcRef } },
    wrap(({ service }: { service: string }) => clusterStatus(ops.getServiceOrThrow(service)) ?? 'not a cluster'),
  );

  tool(
    'switchover',
    { description: 'Gracefully move a database cluster\'s primary to a standby (the old primary is rebuilt as a standby). Use before maintenance.', inputSchema: { service: svcRef, to: z.number().int().min(0).optional().describe('Replica index to promote; default: the most up-to-date standby') }, annotations: { destructiveHint: true } },
    wrap(async ({ service, to }: { service: string; to?: number }) => {
      return switchover(actor, ops.getServiceOrThrow(service).id, to);
    }),
  );

  tool(
    'list_servers',
    { description: 'Machines this Servify runs services on: this machine plus servers connected with `servify agent` (status, Docker version, how many services/replicas each runs). Add servers in the dashboard (Servers).', inputSchema: {} },
    wrap(() => {
      const disks = diskState().disks;
      return listServers().map((s) => ({ ...s, disks: disks.filter((d) => (s.local ? !d.nodeId : d.nodeId === s.id)).map((d) => ({ name: d.name, roles: d.roles, level: d.level, freeBytes: d.freeBytes, totalBytes: d.totalBytes, warnBytes: d.warnBytes, protectBytes: d.protectBytes })) }));
    }),
  );

  tool(
    'move_service',
    {
      description: 'Run a service on another server (id or name from list_servers; "local" = this machine). Stateless services redeploy there with no downtime, then the old replicas retire. A service with volumes needs with_data: true — it stops, its volumes are copied to the new server, and it starts there; if it doesn\'t start healthy it goes back, untouched. Progress is in the service\'s `move` field; the old data stays on the old server as a detached copy until deleted. Host folders, adopted volumes, read-only shares and clusters can\'t move. Private service names keep working across servers (connections to the main port are relayed through Servify).',
      inputSchema: { service: svcRef, server: z.string(), with_data: z.boolean().optional().describe('Required for services with volumes: copy their data along (the service is down while it copies)') },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ service, server: target, with_data }: { service: string; server: string; with_data?: boolean }) => {
      return ops.moveService(actor, service, target, { withData: with_data === true });
    }),
  );

  tool(
    'move_service_to_project',
    {
      description:
        'Move a service to another project (create_project first for a new one). It keeps its id, deploy history, variables, domains, volumes (same data, no copy), backups, job runs, logs and metrics; a running service restarts briefly on the new project\'s private network. Always call with dry_run: true first and tell the user its warnings: services left behind that reference it (${{svc.VAR}} or its host name) and services it references stop reaching each other, missing shared variables, its generated URL changes. Blockers (environments, clusters, volume shares, a name already taken there, a deploy or backup in progress) are never overridden; for a taken name pass name (it moves under that name). References that would break are refused unless force: true.',
      inputSchema: {
        service: svcRef,
        project: projRef.describe('The project to move it to (id or slug); not an environment or preview'),
        name: z.string().max(64).optional().describe('Move it under this name (when its name is taken there)'),
        dry_run: z.boolean().optional().describe('Only report what would happen'),
        force: z.boolean().optional().describe('Go ahead although references would break (after telling the user)'),
      },
      annotations: { destructiveHint: true },
    },
    wrap(({ service, project, name, dry_run, force }: { service: string; project: string; name?: string; dry_run?: boolean; force?: boolean }) => {
      const id = ops.getServiceOrThrow(service).id;
      if (dry_run) return planMove(id, project, { name });
      const r = moveServiceToProject(actor, id, project, { force: force === true, name });
      return { service: ops.serviceSummary(ops.getServiceOrThrow(id)), restarted: r.restarted, warnings: r.plan?.warnings.map((w) => w.message) ?? [] };
    }),
  );

  // ── Uptime checks and status pages ──
  const checkView = (m: ReturnType<typeof uptime.publicMonitor> & { summary?: any }) => {
    const s = m.summary;
    return {
      id: m.id,
      name: m.name,
      kind: m.kind,
      automatic: m.auto,
      target: m.url ?? `${m.host}:${m.port}`,
      enabled: m.enabled,
      status: m.state.status,
      lastError: m.state.lastError,
      everySec: m.intervalSec,
      ...(s ? { uptime24h: s.uptime['24h'], uptime30d: s.uptime['30d'], certDaysLeft: s.cert?.daysLeft ?? null } : {}),
    };
  };
  const checkFields = {
    name: z.string().max(80).optional().describe('Display name (default: the host)'),
    expectedStatus: z.string().max(100).optional().describe('HTTP codes that count as up, e.g. "200-399" (default) or "200,301"'),
    keyword: z.string().max(200).nullable().optional().describe('HTTP: the page must contain this text'),
    timeoutSec: z.number().min(1).max(60).optional().describe('Default 10'),
    intervalSec: z.number().optional().describe('How often: 30 s to 10 min (default 60)'),
    followRedirects: z.boolean().optional().describe('Default true'),
    failuresBeforeDown: z.number().int().min(1).max(10).optional().describe('Failures in a row before it counts as down (default 2)'),
    service: z.string().optional().describe('Tie it to a service (paused while stopped, deploys count as maintenance)'),
  };
  tool(
    'list_uptime_checks',
    {
      description: 'Uptime checks: one automatic check per public domain of every service, plus custom checks of any http(s) URL or TCP host:port (also addresses outside Servify). Shows state, last error, 24 h / 30 d uptime and certificate days left.',
      inputSchema: {},
    },
    wrap(() => uptime.listMonitors(reachIds(principal)).map(checkView)),
  );
  tool(
    'add_uptime_check',
    {
      description: 'Add a custom uptime check: an http(s) URL (kind "http", the default) or a TCP host and port (kind "tcp"). Any address works, also sites not hosted by Servify. Down after failuresBeforeDown failures in a row; channels with monitor.down/monitor.up are notified.',
      inputSchema: { kind: z.enum(['http', 'tcp']).optional(), url: z.string().optional().describe('For http: https://… or http://…'), host: z.string().optional(), port: z.number().int().optional(), ...checkFields },
    },
    wrap(async (a: any) => {
      const { service, ...rest } = a;
      const m = uptime.createMonitor(actor, { ...rest, serviceId: service ? ops.getServiceOrThrow(service).id : undefined });
      return { added: checkView(uptime.publicMonitor(m)), note: 'The first check runs within a minute (or call run_uptime_check).' };
    }),
  );
  tool(
    'update_uptime_check',
    {
      description: 'Change an uptime check (by id from list_uptime_checks). enabled: false turns it off. Automatic checks keep their address and service; only name, timing, expected status, keyword and on/off change.',
      inputSchema: { id: z.string(), enabled: z.boolean().optional(), url: z.string().optional(), host: z.string().optional(), port: z.number().int().optional(), ...checkFields },
    },
    wrap(async (a: any) => {
      const { id, service, ...rest } = a;
      const m = uptime.updateMonitor(actor, id, { ...rest, ...(service !== undefined ? { serviceId: service ? ops.getServiceOrThrow(service).id : null } : {}) });
      return checkView(uptime.publicMonitor(m));
    }),
  );
  tool(
    'remove_uptime_check',
    { description: 'Remove a custom uptime check and its history (also from status pages). Automatic checks can only be turned off (update_uptime_check enabled: false).', inputSchema: { id: z.string() } },
    wrap(async ({ id }: { id: string }) => {
      uptime.deleteMonitor(actor, id);
      return { removed: id };
    }),
  );
  tool(
    'run_uptime_check',
    { description: 'Run one uptime check now and return its result.', inputSchema: { id: z.string() } },
    wrap(async ({ id }: { id: string }) => checkView(await uptime.checkNow(id))),
  );
  const pageFields = {
    title: z.string().max(80).optional().describe('Shown at the top, e.g. "Example status"'),
    enabled: z.boolean().optional().describe('true publishes it (needs a domain or a path)'),
    domain: z.string().nullable().optional().describe('Its own host name, e.g. status.example.com (point DNS at this machine; Servify gets the certificate). null removes it'),
    path: z.string().nullable().optional().describe('A path on the dashboard, e.g. /status-example. null removes it'),
    showErrors: z.boolean().optional().describe('Show the first error of each incident (can reveal internals; default false)'),
    checks: z.array(z.object({ id: z.string().describe('Uptime check id'), name: z.string().max(80).describe('Public name on the page') })).max(100).optional().describe('The checks on the page, in order (replaces the list)'),
  };
  const pageBody = (a: any) => {
    const { checks, ...rest } = a;
    return { ...rest, ...(checks ? { monitors: checks.map((c: { id: string; name: string }) => ({ monitorId: c.id, name: c.name })) } : {}) };
  };
  tool(
    'list_status_pages',
    { description: 'Public status pages (several are possible, e.g. one per product): title, on/off, domain and/or path, and which checks they show under which public names.', inputSchema: {} },
    wrap(() => uptime.listStatusPages(reachIds(principal))),
  );
  tool(
    'create_status_page',
    { description: 'Create a public status page from uptime checks. Visitors see only the public names, states, 90 days of bars and incidents (no addresses unless showErrors). Each page needs its own domain and/or path to be published.', inputSchema: pageFields },
    wrap(async (a: any) => uptime.createStatusPage(actor, pageBody(a))),
  );
  tool(
    'update_status_page',
    { description: 'Change a status page (by id from list_status_pages). checks replaces the list of checks shown.', inputSchema: { id: z.string(), ...pageFields } },
    wrap(async (a: any) => {
      const { id, ...rest } = a;
      return uptime.updateStatusPageById(actor, id, pageBody(rest));
    }),
  );
  tool(
    'delete_status_page',
    { description: 'Delete a status page (its checks stay).', inputSchema: { id: z.string() } },
    wrap(async ({ id }: { id: string }) => {
      uptime.deleteStatusPage(actor, id);
      return { deleted: id };
    }),
  );

  tool(
    'list_certificates',
    { description: 'TLS certificates for custom domains: status (issued / pending / failed), expiry and last error.', inputSchema: {} },
    wrap(() => listCertificates()),
  );

  return server;
}

export async function handleMcp(req: Request, principal: Principal): Promise<Response> {
  const server = buildMcpServer(principal);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(req);
  // Stateless: tear down after the response body is produced.
  void res
    .clone()
    .text()
    .catch(() => {})
    .finally(() => {
      void transport.close();
      void server.close();
    });
  return res;
}
