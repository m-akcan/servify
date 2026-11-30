# Deploying

Git, images, pushes, previews, Compose, variables, config and env files, volumes and databases.

## Deploy on push

Settings → Git webhooks shows the payload URL (`/_servify/hooks/git` on the router, any hostname — so it works through a tunnel too) and the secret. Add it to your repository (GitHub, GitLab, Gitea/Forgejo; content type JSON; push + pull request events). Every git service with auto-deploy whose repository and branch match deploys immediately; the once-a-minute check stays as a fallback. Each service also has a **deploy hook** URL (Settings tab) for CI: `curl -X POST <url>`.

### Deploy from GitHub Container Registry (GHCR)

CI builds and pushes the image, then calls the service's deploy hook. Nothing has to run on the server.

1. On GitHub create a personal access token (classic) with only the `read:packages` scope. In Servify open **Settings → Registry logins → Add login**: registry `ghcr.io`, your GitHub user name, the token. **Test** signs in to check it.
2. Add an image service for `ghcr.io/<owner>/<app>:latest` (image names must be lowercase, even when the repository name isn't) (or a moving tag such as `:main`). For a tag other than `:latest`, turn on **Pull before every deploy** in the service's Settings tab (`PATCH /api/services/:id {"pullOnDeploy": true}`). `:latest` is always pulled.
3. Copy the service's **Deploy hook** URL from the same tab and store it as a secret in the repository (`SERVIFY_DEPLOY_HOOK`).
4. In the workflow, after pushing:

```yaml
- uses: docker/login-action@v3
  with:
    registry: ghcr.io
    username: ${{ github.actor }}
    password: ${{ secrets.GITHUB_TOKEN }}
- uses: docker/build-push-action@v6
  with:
    push: true
    tags: ghcr.io/${{ github.repository }}:latest
- run: curl -fsS -X POST "$SERVIFY_DEPLOY_HOOK"
  env:
    SERVIFY_DEPLOY_HOOK: ${{ secrets.SERVIFY_DEPLOY_HOOK }}
```

The hook answers `{"ok": true, "deploymentId": "…", "pull": true}`. The deploy pulls the new image with the saved login, also on a remote server, and does a normal zero-downtime switch. If the pull fails (token expired, image missing), the deployment fails, the running version stays and the failed-deploy notification fires. To wait for the result in CI, use a deploy token instead (see [Token scopes](team-and-agents.md#token-scopes)).

## Environments and pull-request previews

The **production ▾** menu next to the project name creates environments: a full copy of the project (services, variables, settings — fresh volumes, no custom domains) at `<service>.<project>-<env>.localhost`, optionally building git services from another branch. Turn on **pull-request previews** and each same-repository PR gets a `pr-<n>` environment on its branch, redeployed on every push and deleted when the PR closes (needs the git webhook with pull-request events). PRs from forks never get previews.

## Docker Compose

**Import → Docker Compose**: paste the file (and optionally the folder it lives in, for `build:` contexts, `env_file` and `.env`). Preview shows exactly what each service becomes. Images and builds, ports, `environment`/`env_file`/`${VAR:-default}` interpolation, named volumes, `command`/`entrypoint`, `deploy.replicas`, resource limits, HTTP healthchecks and `depends_on` (layout) carry over; services stay reachable by their compose names. Host folders are kept only when the owner imports and `SERVIFY_HOST_MOUNTS` allows them (with `:ro` / `:z` / `:Z`), UDP ports become published ports, and named volumes can be taken over in place. [Hardening](security.md#security-container-hardening) carries over: `cap_drop`, `cap_add` (beyond Docker's default set only when the owner imports), `security_opt: [no-new-privileges:true]`, `read_only` and `tmpfs` (short syntax `- /run` or `- /tmp:size=64m,mode=1777`, and long syntax `type: tmpfs` with `tmpfs.size` / `tmpfs.mode`; YAML reads `mode: 1777` as a number, and its digits are taken as octal). Other `security_opt` values (seccomp, AppArmor, labels), `privileged`, host networking/PID, devices and the Docker socket are never honoured — each produces a warning instead.

## Config files

A service can have **files** that Servify keeps and puts into each of its containers at an absolute path before the container starts: an `nginx.conf`, an app's `settings.yml`, a CA bundle. That covers replicas, cron job runs and pre-deploy commands. Use them for files you'd otherwise bake into an image or bind-mount from the server. Add them under **Settings → Files**: paste text or upload a file, then edit text files in place, download or remove them.

- **Size:** up to 1 MB each and 8 MB per service (64 files). Text or binary. Put bigger things in a volume.
- **Mode and owner:** the mode defaults to `0644` and can be anything like `0600`. The owner is root unless you set a uid/gid.
- **Read-only:** the file is placed without write permission. A program running as root inside the container could still change its copy, but the next deploy puts the stored one back.
- **Where:**
  - The path must be absolute, with no `..`.
  - Not under `/proc`, `/sys` or `/dev`, and not `/etc/hosts`, `/etc/hostname` or `/etc/resolv.conf` (Docker writes those).
  - Not inside, or over, one of the service's volume or host folder mounts, which would put the file into that storage.
  - A file the image already has at that path is replaced; a folder at that path is never replaced. Missing parent folders are created (owned by root, `0755`).
- **When:** like variables, changes apply on the next deploy or restart (the "Deploy changes" banner lists *config files*); a cron job picks them up on its next run. What the app writes to a config file inside the container doesn't survive a redeploy.
- **Secrets:** contents are stored encrypted like variables and are never written to logs or the activity feed (only path, size and mode are). Read-only and deploy tokens see the list but not the contents, and can't download them.
- **Copies:** they come along with **Duplicate**, environments and previews. A project export includes them with *secrets*; without secrets it lists them without contents, and an import of such an export says which files were left out.
- **Added servers:** files go in through the Docker API (`PUT /containers/{id}/archive`), so they work there too, without an agent update.

API (reads: any token; contents: write tokens and the owner; changes: write): `GET /api/services/:id/files` (path, size, mode, uid, gid, readOnly, text), `GET /api/services/:id/files/content?path=/etc/app/app.conf` (`content` as UTF-8 text, or base64 for binary files with `"encoding": "base64"`; `"masked": true` and no content below write), `GET /api/services/:id/files/download?path=…`, `PUT /api/services/:id/files` (`{"path", "content", "encoding": "utf8"|"base64", "mode": "0644", "uid", "gid", "readOnly", "renameFrom"}`; content may be left out to change only mode, owner or read-only, or to rename), `DELETE /api/services/:id/files?path=…`. MCP: `list_service_files`, `get_service_file`, `set_service_file`, `delete_service_file`.

## Env files

A service's variables can follow a dotenv file on its server, for example the `api.env` an app's own scripts or Compose file already use. In the service's **Variables** tab, choose **Link env file…** and give its absolute path on that server. Servify only reads the file; it never writes it.

- **Keep in step:** the variables the file defines follow it. Keys added, changed or dropped in the file are added, changed or removed in the service's variables. Variables you set only in Servify, such as `${{ postgres.DATABASE_URL }}` references, are left alone. Servify reads the file every 30 s and again when a deploy starts, so a deploy runs with what the file says at that moment. A change waits as a pending deploy, like any variable change, unless you turn on **Redeploy by itself when the file changes**. Keys the file owns are marked in the tab and can't be edited there (the API answers 409): change them in the file.
- **Only warn:** nothing changes by itself. When the file and the variables differ, the tab says which keys (changed, only in the file, dropped from the file), and the `envfile.drift` notification says it once per difference. **Take the file's values** copies them over.
- **The format** is the one Docker Compose reads for `env_file`: `KEY=value`, `export KEY=value`, quoted values and `#` comments, with no `${…}` interpolation. Names that can't be variable names are left out and listed. Files are limited to 256 KB.
- **If the file can't be read** (it's missing during a `git pull`, the server is offline, or the folder is no longer allowed), nothing is removed. The variables keep their last values, the tab shows why, and `envfile.drift` says so once.
- **Where:** the path must be under the server's allowed host folders: `SERVIFY_HOST_MOUNTS` on this machine, **Servers → ⋯ → Host folders…** on an added server. A single file can be allowed there on its own, so its folder doesn't have to be shared with services. Symlinks are followed and must stay inside. On an added server a short-lived helper container reads the file.
- **Secrets:** new keys with secret-looking names are marked secret. Activity entries, notifications and the API only ever carry key names; Servify stores a hash of the file, not its content.
- **Copies:** the link is owner-only and stays with the service. It is left out of exports, **Duplicate**, environments and previews (they get the variables as they are). After moving a service to another server, the path must exist and be allowed there, or the link shows the error.

API: `PUT /api/services/:id/env-file {"path": "/srv/app/api.env", "mode": "sync" | "watch", "redeploy": false}` and `DELETE /api/services/:id/env-file` (owner only); `POST /api/services/:id/env-file/check` (read it now) and `POST /api/services/:id/env-file/apply` (take its values), both for write tokens. The service shows the link as `envFile` (`path`, `mode`, `redeploy`, `keys`, `checkedAt`, `changedAt`, `error`, `diff`).

## Commit statuses (GitHub)

Deploys of a service built from a github.com repository put their result on the commit, the ✓/✗ GitHub shows next to commits, branches and pull requests (and that branch protection can require). The commit is marked *pending* while it deploys, then *success* once it's live, or *failure* when the build or the start fails. Each service has its own status (`servify/<project>/<service>`), linking to its deployments when the dashboard URL is set (Settings → General).

- **Token:** the service's own access token, else the instance's GitHub token (**Settings → Git webhooks → Commit statuses**). A fine-grained token needs *Commit statuses → Read and write* on the repositories. No token, no statuses. The last deliveries (and why one failed) are listed there.
- Rollbacks and restarts don't report: they bring back a commit that already had its result.
- Together with auto-deploy (instant with a webhook, otherwise Servify checks the branch every minute) a push builds and deploys on whichever server the service runs on, with the result back on GitHub. No CI job or deploy script is needed.

API (owner only): `GET /api/settings/github`, `PUT /api/settings/github {"statuses": true, "token": "…"}`.

## Volumes

A volume belongs to a project and is attached to at most one service. It shows as a tab under its service on the canvas (name and size). From its menu you can **detach** it — the service restarts without it and the volume stays on the canvas as a detached card, data intact — and then drag it onto any service in the project to **attach** it at a mount path. "Attach volume…" on a service (or "New volume here" on the canvas) creates a fresh one. Deleting a service keeps its volumes as detached volumes — in the dashboard, through the API and for agents — unless you ask otherwise (`DELETE /api/services/:id?deleteVolumes=1`, `deleteVolumes` on `delete_service`). Apart from that, only deleting a volume or its whole project removes its data. Deleting a volume's data (a volume, or a service with `deleteVolumes`) first needs a recent backup of it, or takes one ([Safety backups](backups.md#safety-backups)); deleting a whole project doesn't. Attach and detach redeploy the service immediately, so a volume is never mounted by two services at once, and a rollback never mounts a volume that has moved away. A service with a volume runs as a single replica.

### Bringing existing data and setups along

For moving existing Docker setups onto Servify (all owner-only — agent tokens are refused):

- **Take over a Docker volume** ("An existing Docker volume…" when attaching, or `docker compose` import with *Take over the existing Docker volumes*): the Servify volume points at the same Docker volume, nothing is copied. It's refused while any container outside Servify — running or stopped — still references the volume, so stop the old setup first (`docker compose down`, without `-v`). Adopted volumes are never deleted implicitly (deleting their service or project only forgets them); **Forget (keep the data)** hands any volume back.
- **Host folders** ("Host folder" in a service's volumes): a folder of the server mounted live, for media libraries or files you edit in place. Off until you start Servify with `SERVIFY_HOST_MOUNTS=/srv/media,/home/me/game` (on an added server: **Servers → ⋯ → Host folders…**) — only folders under those paths, never system folders, the Docker socket or Servify's own data. The folder must exist (Docker would silently create a missing one), symlinks are resolved before checking, and it can be read-only. On SELinux machines (Fedora, RHEL) pick a relabel (`z` shared, `Z` private) only if the container gets "permission denied" — relabelling a folder other programs use can break them. Host folders are never backed up, wiped by a restore or deleted.
- **Shares** ("Share with another service…" on a volume): another service of the project, on the same server, mounts the volume. **Read-only** (the default) suits a backup container reading a game server's world: it can't write. **Read and write** suits a worker or scheduled job of the same app, the way Compose services share a volume: both services write the same files. That is only safe when the app is designed for it, and a database's files are never shared this way (refused). Either way the volume stays its owner's: the sharing service's backups, restores and deletes never touch it (deleting it, even with its volumes, leaves the volume). The volume can't be deleted while it's shared, and its owner can't be deleted while another service writes to it (remove that share or make it read-only first; deleting the whole project is fine). A writer runs as one replica; it has to be stopped before the owner is restored, and a scheduled writer's runs are skipped while the owner is restored (deploys of a writer wait for it). A new image on a writer takes the owner's safety backup first, by the owner's settings. Shares never cross servers or projects, and a service with shares can't move to another server or project. API: `POST /api/volumes/:id/share {"serviceId", "mountPath", "writable": true}` (MCP `share_volume` with `writable`). To switch between read-only and read and write, remove the share (`POST /api/services/:id/unmount {"mountPath"}`) and share it again.

### Nextcloud background jobs as a Servify job

Nextcloud wants `cron.php` run every 5 minutes as `www-data`, in a container that sees the app's files. As a Servify job:

1. Add the job: a new service from the **same image** as Nextcloud (e.g. `nextcloud:31-apache`), named `nextcloud-cron`, as a background worker (no web port).
2. On the job, set **Settings → Start command** to `su -s /bin/sh www-data -c 'php -f /var/www/html/cron.php'`. A start command replaces the image's entrypoint, so the job never runs Nextcloud's install or upgrade step.
3. Give it the variables the config reads at runtime, like `REDIS_HOST` and `REDIS_HOST_PASSWORD`, as references: `${{nextcloud.REDIS_HOST}}`. The database settings come from `config.php` on the shared volume, and the job runs on the project's network, so `db` or `redis` resolve as they do for Nextcloud.
4. On Nextcloud's volume (the one at `/var/www/html`), pick **Share with another service…**, then choose `nextcloud-cron`, mount path `/var/www/html` and **Read and write**.
5. Set **Settings → Schedule** to `*/5 * * * *`, deploy, then use **Run now** and check the run's output and exit code.
6. In Nextcloud, set **Administration → Basic settings → Background jobs** to *Cron*, or run `php occ background:cron` as `www-data`, and remove the old systemd timer or host crontab.

The same with the API (add `-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"` to each call):

```bash
curl -X POST $SERVIFY/api/projects/cloud/services -d '{"name":"nextcloud-cron","image":"nextcloud:31-apache","protocol":"none","deploy":false,
  "startCommand":"su -s /bin/sh www-data -c '\''php -f /var/www/html/cron.php'\''","env":{"REDIS_HOST":"${{nextcloud.REDIS_HOST}}"}}'
curl -X PATCH $SERVIFY/api/services/<job id> -d '{"schedule":"*/5 * * * *"}'
curl -X POST $SERVIFY/api/volumes/<nextcloud volume id>/share -d '{"serviceId":"<job id>","mountPath":"/var/www/html","writable":true}'
curl -X POST $SERVIFY/api/services/<job id>/deploy
curl -X POST $SERVIFY/api/services/<job id>/run   # run once now; history: GET /api/services/<job id>/runs
```

When you update Nextcloud's image, update the job's to the same tag. The new image on the job takes Nextcloud's safety backup first, like Nextcloud's own deploy does.

## Disk use per volume

Servify keeps an hourly size sample of every volume for 30 days, from the size check it already runs every minute. Each service's **Volumes** shows a 7-day sparkline next to the size, and the growth per day once there is an hour of history. `GET /api/volumes/:id/usage?days=7` returns the points, `change24h` (since the first sample while the history is shorter) and `perDay`.

**Fast-growing volumes** (Settings → Notifications, next to low disk space): when one volume grows by at least 1 GB **and** 25% within 24 hours (all three adjustable), the `volume.growth` notification names it, with how much it grew and how long the server's Docker disk lasts at that rate. It fires once per window per volume. Under 7 days left counts as an error. `GET/PUT /api/settings/volume-growth {"enabled", "windowHours", "minBytes", "minPct"}` (changing it is owner only).

## PostgreSQL clusters

Create a service from the **PostgreSQL cluster** template: three replicas, each with its own volume. Replica 0 initialises as the primary; the others clone it with `pg_basebackup` and stream from it. Apps write through `${{ db.DATABASE_URL }}` (the service name points at the primary only) and can read through `${{ db.DATABASE_READ_URL }}` (`<name>-read`, the standbys). The TCP proxy also routes to the primary.

- **Synchronous replication** (on by default): every commit waits for at least one standby (`ANY 1`), so a failover loses no acknowledged write. If no standby is streaming, Servify switches to asynchronous and alerts you rather than blocking writes.
- **Automatic failover:** if the primary is unreachable for 15 seconds (configurable, or off), Servify fences it — removes its container and keeps the reconciler from restarting it — promotes the most up-to-date standby, records it as the primary, moves the service name to it, re-points the other standbys, and then rebuilds the old primary as a standby. A member that claims to be a primary but isn't the primary of record is fenced on sight; when the situation is ambiguous nothing is wiped and you get an alert.
- **Switchover** ("Make primary" on a standby, or the `switchover` tool) hands over gracefully before maintenance: the primary is shut down cleanly, the standby must have caught up with it, and if it hasn't within a minute the switchover is cancelled and the old primary starts again. **Rebuild** re-clones a standby that fell behind.
- Deploys roll standbys first and the primary last; backups dump from the primary; restores re-initialise the whole cluster.

All members run on one server, so this protects against a crashed or hung database, not against losing that machine.

Volumes in general can be **per replica** ("One volume per replica" when creating one): each replica mounts its own volume, created on demand, and scaling down keeps the volumes for when you scale back up.
