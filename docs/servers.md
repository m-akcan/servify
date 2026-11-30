# Servers and migration

More servers, signing in from the internet, and bringing existing containers in.

## Servers

Run services on other machines. **Servers → Add server** gives you one command to run on the new machine; it needs only Docker:

```bash
docker run -d --name servify-agent --restart unless-stopped --network host \
  -v /var/run/docker.sock:/var/run/docker.sock node:22-alpine sh -c '…'
```

The agent (`server/bin/agent.mjs`, no dependencies) connects **out** to this Servify, so the server needs no open ports. Before it sends its token it checks this Servify's certificate fingerprint (part of the command); the script itself is fetched from this Servify and checked against a hash in the command, then kept, so restarts reuse the verified copy (re-run the command to upgrade). From a Servify checkout you can also run `servify agent --join https://<host>:7701 --token … --fingerprint …`.

- **Placement:** pick the server when you create a service (or `server` in `create_service`). **Move** in a service's settings (or `move_service`) redeploys the same version on the other server — pulling it, or copying a built image across exactly rather than rebuilding — switches traffic once it is healthy, then removes the old replicas. Old images stay on the previous server until image cleanup removes them. Environments and project exports keep each service's server.
- **Everything runs where the service runs:** builds, image pulls, cron jobs, backups and `exec`; logs, metrics and backup files travel back. The router here reaches remote replicas through the agent's connection.
- **Moving a service with its data.** *Move…* on a service with volumes (or `move_service` with `with_data: true`, or `POST /api/services/:id/move` with `{"server": …, "withData": true}`) first shows what it takes: the data to copy, the free space on the other server's Docker disk, and anything in the way (`GET /api/services/:id/move-plan?server=…`). The service then stops (it is down while the data copies), each volume is streamed to a new volume on the other server and checked, and the same version starts there. Routing, health checks and private names follow it. Progress shows in its settings (`move` on the service). If it doesn't start healthy, or anything fails on the way (or Servify restarts in the middle), everything switches back and it starts again on its old server, on its untouched data. The old data stays on the old server as a detached *copy from move* volume: delete it once you're happy (*Delete* in the service's settings, `POST /api/volumes/:id/discard-move-copy`) or keep it as a safety copy; it is never deleted automatically. A published port moves to the other machine with the service. Host folders, adopted Docker volumes, read-only shares and PostgreSQL clusters can't move this way (the reasons are shown); a volume can't be attached to a service on another server, and cluster members all run on one server.
- **A private network across servers.** `db`, `${{ db.HOST }}` and friends work wherever the services run. When a project spans servers, each server gets a small relay container per service that lives elsewhere, answering on its names and main port; connections travel over TLS through this machine (the agents' pinned certificate, a per-project token) to a healthy replica. No ports open between servers. Only the main port is relayed, and the detour adds latency, so keep chatty pairs (an app and its database) on one server. Relayed connections pass through the Servify process, so restarting Servify drops them (clients reconnect).
- **Offline is not down.** If a server stops answering, its services keep running there; Servify shows them as unreachable, does nothing to them (no restarts, no failovers, no deletes) and re-adopts them when the agent reconnects. You get a notification after a minute.

The agent endpoint listens on `0.0.0.0:7701` only once you add a server (`SERVIFY_AGENT_HOST`, `SERVIFY_AGENT_PORT`). The join command uses your first LAN address; set `SERVIFY_AGENT_PUBLIC_HOST` if servers reach this machine under another name (a VPN or public address). Treat an agent token like a password: whoever holds it can pose as that server.

### Signing in from the internet: passkeys, password policy, throttling

To reach the dashboard from the internet, set a public dashboard domain, open its address list to everyone, and protect sign-in with **passkeys** (Settings → Security):

- **Passkeys** (WebAuthn, discoverable — no user name to type) can live in your password manager (Bitwarden/Vaultwarden, 1Password …) or on a device. User verification is required when a passkey is added and when it signs in. A passkey belongs to the exact host name it was added on — `localhost`, the dashboard domain or a name in `SERVIFY_ALLOWED_HOSTS`; never an IP address or a plain-HTTP address (the login page hides the button there and says why). Add one per host you use. Adding or removing passkeys and changing the policy need a sign-in or confirmation (password or passkey) from the last 5 minutes, in a browser session — not with an API token or the phone app.
- **Password sign-in policy:** *everywhere* (the default, as before), *private networks only* (home, office, VPN and this machine; the visitor's real address is used — through the dashboard domain the router passes it on, and `X-Forwarded-For` counts only from `SERVIFY_TRUSTED_PROXIES`; behind an untrusted proxy the password is refused), or *off* (passkeys only; needs a passkey on a host Servify answers on). After your first passkey the dashboard offers *private networks only*; nothing changes until you choose. The policy applies to the phone app's password sign-in too.
- **Throttling:** per client address (IPv6 by /64), five failed password attempts in a row are free, then the address is locked for 1 s, 2 s, 4 s … up to 15 minutes, and at most 50 failures a day; a success resets it. Locked addresses get 429 before any password is checked. Above 30 failures a minute across all addresses each password check is slowed (up to 5 s) but never refused, so you can always get in from a fresh address — and passkey sign-in is counted separately and never slowed. Failures land in the activity log in batches, with one notification per burst (event *Repeated failed sign-ins*).
- **Sessions:** HttpOnly, SameSite=Strict, and `Secure` when the request came over HTTPS (directly or through the dashboard domain). They end after 7 days unused and 30 days at most. **Sign out everywhere** (Settings → Security) ends every dashboard session, optionally every signed-in phone too.

**Locked out?** On the Servify machine (it needs access to the data folder):

```sh
servify auth reset                    # asks for a new owner password, allows the password everywhere again, ends all sessions
servify auth reset --keep-password    # only allow the password everywhere again (and end all sessions)
servify auth reset --password-stdin   # read the new password from stdin (scripts); add --remove-passkeys / --sign-out-devices if needed
servify auth status                   # policy, passkeys, sessions and phones
```

It takes effect at once, also while Servify runs. An address locked out after failed attempts stays locked for at most 15 minutes (a restart clears it).

### Approving a phone from the dashboard (pairing API)

When the password is limited or off, the app can ask to be approved instead. No credentials; per client address.

- `POST /api/auth/pair/start` with `{"name": "Pixel 9"}` (optional, at most 60 characters) → **201** `{"pairingId": "<43-character secret>", "code": "K7QFM2XD", "expiresAt": <ms epoch>}`. The code is 8 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`; show it as `K7QF M2XD`. A pairing lasts 5 minutes. Limits: 5 starts per address per 10 minutes, 2 waiting per address, 10 waiting in all → **429** `{"error", "code": "throttled", "retryAfter": <s>}` with `Retry-After`. Allowed from the app's WebView origins.
- `GET /api/auth/pair/<pairingId>` (poll every 2–3 s; at most 120 a minute per address) → **200** `{"status": "pending", "expiresAt"}` · `{"status": "approved", "token": "svf_…", "device": {…}}` — **exactly once**, then the pairing is gone · `{"status": "denied"}` · `{"status": "expired"}`; unknown or already-claimed ids → **404** `{"status": "expired"}`.
- The owner sees waiting requests under Settings → Security (code, device name, address, time, plus a toast), and approves after comparing the code, or denies (or denies all). The token is a normal device token: listed under signed-in devices, sent as `Authorization: Bearer`, revocable, `DELETE /api/auth/device` signs it out.
- `GET /api/auth/status` lists the features `pairing`, `password-policy` and `passkeys`, and says `passwordSignIn: {allowed, code?, reason?}` for the asking client — the app can offer pairing when it is `false`. A refused password sign-in (`POST /api/auth/device`) answers **403** with `code` `password_off` or `password_private_only`.

## Bring existing containers into Servify

Containers already running outside Servify — an old `docker compose` setup or something started with `docker run` — can move into a project without copying volumes, on this machine or on an [added server](#servers). Go to **Projects → Bring in containers**:

1. **Pick** containers from the list. With added servers, first pick the server at the top (default: this machine); an offline server says so. The list is grouped by Compose project, with the folder of each project. Search works on names, images and projects. Servify's own containers, those of any other Servify and the Servify agent are left out, on every server.
2. **Review the plan.** For each container it shows the service Servify will create:
   - the exact image it runs, pinned as `servify-migrate/<project>-<service>:pre-migration` (never pulled, so a database doesn't upgrade itself)
   - the command, user and working folder, and the variable names (secret-looking ones marked)
   - the published ports, the volumes and host folders (with a choice per folder, see **Host folders** below), the health check and the start order
   
   A warning tells you what will differ. Some things would break or leave no way back, and those are refused:
   - a host folder or file that can neither stay in place nor be copied (a system path like `/etc`), and "keep in place" for a folder outside that server's allowed host folders (the message says which folder to allow)
   - the Docker socket, device files, `/proc` and `/sys`, and files Docker or the system manage: `/etc/hosts`, `/etc/resolv.conf`, and `/etc/localtime` / `/etc/timezone`, for which the plan suggests the `TZ` variable instead
   - copies that don't fit on that server's Docker disk (the message gives the numbers)
   - the Docker socket
   - `network_mode: host` or `container:`
   - `--rm` containers
   - a volume also used by a container you didn't pick

   When some containers are refused, **Leave out the blocked containers** plans the rest without them.
3. **Bring them in.** Servify runs the steps below in the background. Progress shows in the dashboard and at `GET /api/migrate/runs/:id`.
   1. It pins the images.
   2. It sets the old containers' restart policy to `no` (the old policy is remembered) and stops them, dependents first.
   3. It creates the services and takes the named and anonymous volumes over in place.
   4. It backs up the volumes while nothing runs, so database files are consistent. These are safety backups to *This machine* (on an added server the data is streamed from there), listed in each service's Backups tab, and the done screen shows where.
   5. It copies the host folders you chose to copy into new volumes, checks each copy and mounts it, and stores the single files you chose to copy as config files of their services (see below). Progress shows per folder and file.
   6. It starts the services in dependency order and waits for each one to be healthy. A service is healthy when its port accepts connections, or its image's Docker health check passes; one without a port only has to keep running. The old containers are offline from the stop until their service is up, longer when the backup or a folder copy is big. You can skip the backup.
4. **Done.** The old containers stay stopped. **Remove the old containers** deletes them, never their volumes. For a Compose project you also get the `docker compose down` hint (without `-v`) to remove its network. Until you remove them, don't start the old containers and don't run `docker compose up` in that folder: they would use the same data as Servify.

**What's kept:**
- **Image:** the exact one (a tag that has moved on since doesn't matter).
- **Variables:** only the ones the container changed from its image, so a later image update doesn't inherit a stale `PATH`. Secret-looking ones are marked secret.
- **Command, user and working folder:** `command`/`entrypoint`, `user` and `working_dir`.
- **Ports:** every published host port as it was. Proxies in front need no change. No router route or domain is created; that is a later step you can take yourself (the service's networking settings).
- **Data:** volumes are taken over in place. A volume several picked containers share is owned by one service and shared with the others. Bind mounts stay host folders or are copied into new volumes, your choice per folder.
- **Names:** Compose service names stay service names, and container names, network aliases and hostnames stay as aliases, so container DNS keeps working.
- **Start order:** `depends_on` and links set it.
- **Resources:** CPU and memory limits.
- **Hardening:** added and dropped capabilities, `no-new-privileges`, a read-only root filesystem and `tmpfs` mounts with their size and mode ([Security](security.md#security-container-hardening)); the plan lists them under *Security*. One exception: a read-only container whose host files are copied into config files becomes writable (Docker can't place files into a read-only root), with a warning — keep the files in place to stay read-only.

**What isn't kept** (each one shows as a warning in the plan):
- **Network settings:** custom `dns`, `extra_hosts`, and other Docker networks shared with containers you don't bring in.
- **Privileges and devices:** `privileged`, `devices`, GPUs, host PID/IPC, and security options other than `no-new-privileges` (seccomp and AppArmor profiles, SELinux labels).
- **Kernel and limits:** `sysctls`, `ulimits`. A custom `shm_size` isn't carried either, and gets no warning: new containers get Docker's default.
- **Logging:** non-default logging drivers.
- **Health checks:** a custom one from Compose (Servify checks the port instead).
- **Labels:** Traefik and Caddy labels.

A service whose container wasn't running is set up but not started. Moving it to a domain, or letting it follow the registry tag again for image updates (`POST /api/services/:id/track-image {"image": "postgres:16"}`), is up to you afterwards.

**Host folders: keep in place or copy into a volume.** Each bind-mounted folder (`./data:/data`, `-v /srv/app:/config`) gets two choices in the plan:
- **Keep the folder in place:** the service mounts the same folder, as before. Only under that server's allowed host folders: `SERVIFY_HOST_MOUNTS` on this machine, **Servers → ⋯ → Host folders** on an added server (checked on that server, symlinks resolved). Where that isn't possible, the choice is greyed out with the reason.
- **Copy into a volume:** works on this machine and on added servers. Servify makes a new volume on that server and copies the folder into it. The copy keeps owners, permissions, timestamps and symlinks (as symlinks). Servify then checks that the file count and total bytes match, and mounts the volume at the same path in the container. A read-only bind becomes a read-only volume mount.

The default is keep where that's allowed, otherwise copy. System paths can't be copied (the Docker socket, `/proc`, `/sys`, `/dev`, `/etc` and the like); the plan says why. Several picked containers mounting the same folder share one copy. Keep and copy can't be mixed for one folder, and neither can copying a folder and a folder inside it.

For each folder to copy, the plan shows its size and file count, measured on that server by a short helper container with the folder mounted read-only (up to 2 minutes per folder while planning, `SERVIFY_MIGRATE_MEASURE_SECONDS`; a folder that takes longer is measured after the stop), and the free space on that server's Docker disk. If the copies don't fit with a margin to spare (5% of the disk, between 2 and 20 GB), the plan is refused with the numbers.

Things to know about copying:
- **Downtime:** the copy is taken while the container is stopped, after the volume backups, so a big folder adds to the downtime. Servify measures the folder again and re-checks the space just before copying.
- **The old path goes quiet:** from then on the service writes to the volume. Other programs on that machine that read or write the old folder won't see its changes.
- **The original stays:** the folder is never changed, so it remains an untouched copy of the data as it was. It is the way back, which is why the copies aren't backed up separately (the pre-start backups cover the taken-over volumes only). Delete the folder yourself once you're happy.
- **Empty folders:** when a new, empty volume is first mounted, Docker fills it with what the image has at that path. A bind mount never did that, and the plan warns about it.
- **Hard links** become separate files.

**Rollback:** if anything fails (a service that doesn't come up healthy, a backup or copy that doesn't fit, a copy that doesn't match, an error):
1. The new services are removed, and their data stays.
2. The taken-over volumes are released. The copied volumes are deleted, because Servify made them; the original folders were never touched.
3. A project created by this run is deleted, and the pin tags go.
4. The old containers get their restart policy back and start again, in dependency order.

If Servify restarts in the middle, it rolls back on start. That includes the middle of a folder copy: the copy is stopped and its volume deleted. If the restart came during the final check, after everything started, it checks again and finishes. Only one run at a time.

**Single files: keep in place or copy into Servify.** A bind-mounted file (`./nginx.conf:/etc/nginx/nginx.conf:ro`) gets the same two choices:
- **Keep the file in place:** the service mounts the same file, as before. Only under that server's allowed host folders (a host mount accepts a regular file as well as a folder). Elsewhere the choice is greyed out with the reason.
- **Copy into Servify:** works on this machine and on added servers. After the stop, a short-lived helper container on that server reads the file (mounted read-only). Servify stores it as a [config file](deploying.md#config-files) of the new service at the same path, with its mode, owner and read-only flag, and puts it there on every start.

The plan shows each file's size and mode. A file over 1 MB (or over 8 MB together for one service) is refused with the numbers. Changes the app writes to a copied file inside the container don't survive a redeploy: edit it under **Settings → Files** instead. The original file is never changed, and a rollback removes the new service together with its config files. The default is keep where allowed, otherwise copy.

A file mounted **inside one of the container's volumes** (a `settings.yml` bound over `/etc/app/settings.yml` while `/etc/app` is a volume) can't become a config file, because the volume would hide it. It gets a third choice instead, **Copy into the volume**: after the stop and the volume backups, a helper container writes the file into the taken-over volume at the same place, with its mode and owner, so the service finds it where it was. From then on it lives in that volume: change it inside the container, not on the host. A file of that name already in the volume is kept next to it as `<name>.before-servify`. Up to 64 MB. The original stays untouched, and the pre-start backup of the volume has the state from before.

**Host folders on added servers.** Each added server has its own list of folders services there may mount (**Servers → ⋯ → Host folders…**, `PUT /api/servers/:id/folders {"folders": ["/srv/app"]}`, owner only). The same rules as `SERVIFY_HOST_MOUNTS` apply: absolute folders, never the root, system folders or the Docker socket, and paths are checked on that server with symlinks resolved. Host folders on this machine still come from `SERVIFY_HOST_MOUNTS`.

**On an added server** everything happens there: the services run on that server, the images are pinned, the volumes taken over and host folders copied in its Docker (with helper containers there), and port clashes are checked against what Servify publishes on that server. If the server goes offline during a run, nothing is deleted. Servify waits for it (5 minutes, `SERVIFY_MIGRATE_OFFLINE_WAIT_SECONDS`) and carries on, or rolls back once it is reachable. If it stays away, the run ends with a list of what is left (new services, stopped old containers and their original restart policies), and Servify finishes the rollback by itself when the server reconnects. The agent needs no update for this, folder copies included.

**API.** Starting a run and removing old containers are owner only (the dashboard, a signed-in phone, `SERVIFY_AUTH=none`). Listing and the dry run need write (they show details of the machine outside Servify): commands are shown with secret-looking values masked below write, and variable values are never shown.
- `GET /api/migrate/containers[?server=<id or name>][&size=1]`: containers outside Servify on that server (default: this machine), grouped, with `server` (`id`, `name`, `online`). An offline server answers with `"offline": true` and a `message`. `size=1` adds disk sizes, which is slow.
- `POST /api/migrate/plan {"group": "compose:<project>", "server": "<id or name>"}` or `{"containers": ["name", …], "project": "<existing>", "name": "<new project>"}`: the dry run. `server` defaults to this machine; the plan says which server (`server`) and where backups are streamed from (`backups.from`). Add `"folders": {"<container>:<path in the container>": "keep" | "copy" | "volume"}` to choose per host folder or single file (a Compose service name works in place of the container name; ones left out get the default). The plan lists every bind mount in `folders` (`key`, `kind`: `folder` or `file`, `choice`, `keep`/`copy` with `allowed` and `reason`, `volumeName`, `sizeBytes`, `files`, `freeBytes`; files also `mode`, `uid`, `gid`, and `volume` (`allowed`, `reason`, `dockerName`, `relPath`, `volumePath`) for a file inside a volume), the file copies in `copyFiles` (`files`, `bytes`) and the copies together in `copy` (`folders`, `bytes`, `freeBytes`, `totalBytes`, `reserveBytes`).
- `POST /api/migrate {…the same…, "skipBackup": false}`: starts the run (owner) and returns its record. The `folders` choices are fixed when the run starts.
- `GET /api/migrate/runs` and `GET /api/migrate/runs/:id`: steps, log, backups, copies (per folder: `status`, `sizeBytes`, `files`, `copiedBytes`, `detail`), `fileCopies` (per file: `status`, `sizeBytes`, `detail`; never the content), outcome.
- `POST /api/migrate/runs/:id/remove-old`: deletes the old stopped containers (owner).

Agents get the MCP tools `list_docker_containers` and `plan_container_migration` (both write; the latter is a dry run), each with an optional `server`; `plan_container_migration` also takes `folders`. Running the migration stays in the dashboard.
