# Team members and agents

Team members, API tokens and their scopes, the REST API and MCP.

## Team members

Besides the owner, other people can sign in to the dashboard with their own name and password (**Settings → Team**, owner only). On the sign-in page they choose **Sign in as a team member**.

| Role | Can |
| --- | --- |
| **Viewer** | See projects, services, deployments, logs, metrics, traffic and uptime. Change nothing. |
| **Deployer** | Also deploy, restart, roll back, run jobs and backups (like a deploy token). |
| **Admin** | Also change services: settings, variables, volumes, domains, files (like a write token). Admins see secret values. |

- **Projects:** a member can be limited to some projects (their environments and previews come with them), exactly like a project-limited token. They see nothing else, not even in the activity feed or the live events.
- **Never the owner:** servers, instance settings, API tokens, devices, the team itself, sign-in methods, host folders, env files and everything else marked owner-only stay the owner's, whatever the role. The dashboard hides what they can't use; the API refuses it either way.
- **Passwords:** Servify generates one when the owner adds a member and shows it once, to hand over. The member can change it by clicking their name at the top (their other sessions end). **New password** in Settings → Team gives them a new one and signs them out everywhere.
- **Changes apply at once:** a member's role and projects are read on every request, and their open live streams end when anything about them changes. Disabling or removing a member signs them out.
- **Sign-in:** same throttling and password policy as the owner's password (with the policy set to passkeys only, members can't sign in). Sessions end after 30 days, or 7 days unused. Member sessions are kept apart from the owner's, so an older Servify (after a rollback) never takes them for the owner. **Sign out everywhere** (Settings → Security) ends members' sessions too.
- The activity feed names the member who did something.

API (owner only): `GET /api/members`, `POST /api/members {"name": "alex", "role": "viewer" | "deployer" | "admin", "projects": ["<project id>"] | null}` (returns the password once), `PATCH /api/members/:id {"role", "projects", "disabled"}`, `POST /api/members/:id/password`, `DELETE /api/members/:id`. Members: `POST /api/auth/login {"user": "alex", "password": "…"}`, `POST /api/auth/me/password {"current", "next"}`.

## Agents & MCP

Create a token under **Agents** (full access, deploy only or read-only; for all projects or only some — see [Token scopes](#token-scopes)), then:

**Claude Code**
```bash
claude mcp add --transport http servify http://localhost:7700/mcp --header "Authorization: Bearer svf_…"
```

**Any MCP client (Streamable HTTP)**
```json
{ "mcpServers": { "servify": { "type": "http", "url": "http://localhost:7700/mcp", "headers": { "Authorization": "Bearer svf_…" } } } }
```

**stdio-only clients**
```json
{ "mcpServers": { "servify": { "command": "node", "args": ["/path/to/servify/server/bin/servify.mjs", "mcp"], "env": { "SERVIFY_URL": "http://localhost:7700", "SERVIFY_TOKEN": "svf_…" } } } }
```

Tools: `overview`, `create_project`, `get_project`, `delete_project`, `list_templates`, `create_service`, `get_service`, `update_service`, `deploy_service`, `wait_for_deployment`, `scale_service`, `restart_service`, `stop_service`, `start_service`, `delete_service`, `rollback_service`, `set_variables`, `delete_variable`, `list_deployments`, `get_deployment_logs`, `get_service_logs`, `search_logs`, `get_log_context`, `get_access_log`, `get_access_summary`, `get_metrics`, `exec_command`, `update_image`, `get_activity`, `export_project`, `import_project`, `import_compose`, `load_test`, `run_job`, `list_runs`, `backup_service`, `list_backups`, `restore_backup`, `list_environments`, `create_environment`, `set_previews`, `list_certificates`, `list_volumes`, `create_volume`, `attach_volume`, `detach_volume`, `delete_volume`, `cluster_status`, `switchover`, `move_service_to_project`.

Example — an agent can create a full stack in one call with `import_project`:

```json
{
  "servify": 1,
  "name": "shop",
  "services": [
    { "name": "db", "templateId": "postgres", "source": { "type": "image", "image": "postgres:17-alpine" } },
    { "name": "api", "source": { "type": "git", "repo": "acme/shop-api" }, "replicas": 3,
      "env": { "DATABASE_URL": "${{ db.DATABASE_URL }}" } }
  ]
}
```

A token can also be created from the terminal: `pnpm token my-agent` (full access to every project), with `--scope read|deploy|write` (`--read` still works) and `--project <id or slug>` (repeat it, or give a comma list), e.g. `pnpm token ci --scope deploy --project shop`.

### Token scopes

A token has a **scope** and, optionally, a **project list**:

| Scope | May | May not |
| --- | --- | --- |
| `read` | read projects, services, deployments, logs, metrics, backups, volumes, activity and events; secrets are masked | change anything |
| `deploy` | everything `read` may, plus deploy, restart, roll back, update an image (`POST /api/services/:id/update-image {"tag": "1.4.2"}`, the MCP tool `update_image`, `servify deploy --tag 1.4.2`), cancel a queued deploy, check for image updates, and `servify up` to a service whose source already is an upload | change settings, variables, volumes or domains; stop, scale, exec or run jobs; delete anything; read secrets (resolved variables, deploy hook URLs, downloads, database contents, secret exports); skip the safety backup |
| `write` | everything an agent can do | owner-only actions |

**Project list.** Left out, the token reaches every project, including new ones (every token created before scopes existed is such a token, and keeps working exactly as before). Given, the token reaches only those projects and their environments and pull-request previews, by REST, MCP and the event stream alike: project lists, the activity feed, the traffic board and `/api/events` return only what is in reach, anything else reads as not found (404), and instance-wide routes (`/api/system`, `/api/servers`, `/api/overview`, `/api/settings`, `/api/certs`) are refused (403). Such a token can't create projects — not directly, by importing a spec or a compose file — because a new project would be outside its list; it can create environments of its projects, which are in reach automatically. Pick base projects: an environment can't be listed on its own (it reads its base project's shared variables). Moving a service to another project, attaching or sharing a volume, and rolling back to a deployment need both ends in reach. Variable references never reach outside a project (and its base project) anyway.

Deploy tokens and project-limited tokens start with `svs_` instead of `svf_`. Servify 0.2.3 and older only accept `svf_`, so if an update is rolled back to such a version, these tokens stop working rather than acting as full-access tokens.

**Owner-only** actions stay owner-only for every token whatever its scope: servers, instance settings, notifications and delivery logs, tokens and devices, HTTPS settings and certificate retries, Servify updates, host folders, linking env files, automatic DNS, team members and local-path builds, published ports, external routes and taking over Docker volumes. The owner is the dashboard signed in with the owner password or a passkey, a signed-in phone, and `SERVIFY_AUTH=none`. [Team members](#team-members) are not the owner: they act like a token of their role.

**Deploy tokens vs. deploy hooks.** A deploy hook (`/_servify/hooks/deploy/<service>/<secret>`, under a service's Settings) redeploys one service as configured and says nothing back. A deploy token covers several services or projects, can ship a specific image tag, restart or roll back, and can follow the deploy and read its logs, so CI can wait for the result and fail the build:

```bash
SERVIFY_URL=https://servify.example.com SERVIFY_TOKEN=$DEPLOY_TOKEN SERVIFY_PROJECT=shop SERVIFY_SERVICE=api \
  servify deploy --tag "$GIT_SHA"     # exits non-zero if the deploy fails
```

Whatever is deployed runs with the service's variables, so code shipped with a deploy token (an image tag, an upload) can read them: give deploy tokens to pipelines you trust with the service, and keep secrets out of logs. Every route and MCP tool is classified in [`server/src/policy.ts`](../server/src/policy.ts), enforced in one place for REST (`server/src/api.ts`) and MCP (`server/src/mcp.ts`); a route missing from it answers the owner only, and the acceptance suite (`ONLY=tokens`) fails when one is missing.

### REST API

Same capabilities, same tokens:

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:7700/api/projects
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"image":"nginx:alpine","replicas":3}' http://localhost:7700/api/projects/<project>/services
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"replicas":5}' http://localhost:7700/api/services/<service>/scale
```

Main routes: `/api/projects`, `/api/projects/import`, `/api/projects/import-compose`, `/api/projects/:id/environments`, `/api/projects/:id/previews`, `/api/services/:id/backups` (`POST {"wait": false}` answers 202 once it has started), `/api/backups/:id` (the record: checksum, last test, and `restore` — the last restore's step and outcome), `/api/backups/:id/{restore,test,download}`, `/api/projects/:id/volumes`, `/api/volumes/:id/{attach,detach}`, `/api/certs`, `/api/settings` (owner only for writes), `/api/hooks/git`, `/api/projects/:id/export`, `/api/projects/:id/services`, `/api/services/:id` (`GET`/`PATCH`/`DELETE`), `/api/services/:id/{deploy,restart,stop,start,scale,rollback,exec,duplicate,loadtest,run}`, `/api/services/:id/runs`, `/api/services/:id/volumes/:name/download`, `/api/services/:id/variables`, `/api/services/:id/{logs,metrics,deployments}`, `/api/services/:id/access-log` (`?since=&until=&path=&status=&q=&bot=&limit=&before=`) and `/api/services/:id/access-log/summary?day=YYYY-MM-DD`, `/api/access-log/recent?after=&limit=` and `/api/access-log/totals?hours=24` (across all services, for the traffic board), `/api/deployments/:id/logs`, `/api/events` (SSE), `/api/activity`, `/api/templates`, `/api/tokens` (owner: `{"name", "scope": "read"|"deploy"|"write", "projects": [ids or slugs]}`).
