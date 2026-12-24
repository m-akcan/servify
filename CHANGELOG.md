# Changelog

What changed in each release of Servify, newest first. Every release is signed and published at https://github.com/m-akcan/servify/releases; this file is where its notes are written (scripts/publish-release.mjs uses the section of the version it publishes).

## 1.1.1 — 2026-12-24

### Backups wait until a sleeping database is ready

- **Fix: the backup of a sleeping database could fail because it started a moment too early.** A database that sleeps is woken up for its backup. Its port opens slightly before the database accepts connections, and a dump started in that moment failed with *the database system is starting up*. That night's backup was then missing.
  - Servify now asks the database whether it's ready before it starts the dump, for PostgreSQL, MySQL/MariaDB and MongoDB. One that is already running isn't delayed.
  - It waits up to two minutes. After that the dump runs anyway, so a real problem is still reported with the database's own message.
  - A new acceptance test backs up a sleeping database whose port opens seconds before it is ready.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 1.1.0 — 2026-12-24

### One alert when the server's own connection is the problem

- **New: a connection problem sends one alert instead of one per site.** When the server's internet connection, router or DNS fails, every site Servify checks looks down, and each one sent its own "down" and "back up". Now, when three or more different sites stop answering at about the same time, you get one alert, *This server's internet connection is down or unstable*, that names them, and one when they're back.
  - A site that is really down still gets its own alert, also when it stays down after the others are back.
  - A site that answers with an error, such as a 503, or refuses the connection is always reported on its own.
  - An alert about a site that doesn't answer arrives 15 seconds later than before, so Servify can see whether others failed too.
  - Your notification channels need no change: it uses the same `monitor.down` and `monitor.up` events. The history and status pages still show every site's down time.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 1.0.1 — 2026-12-21

### `servify mcp` exits when its client goes away

- **Fix: the MCP bridge kept running after its client disconnected, and the leftovers ate the server's memory** ([#8](https://github.com/m-akcan/servify/issues/8)). `servify mcp` passes an agent's stdio to Servify's `/mcp` endpoint. When the agent went away (for example a closed SSH session), the bridge didn't notice and kept its connection to Servify open. Hundreds of these piled up, each holding memory and its login session.
  - Now it exits as soon as its input closes, on hang-up or termination, and when its parent process is gone.
  - Already affected? Stop the leftovers once (the ones whose parent is PID 1): `for p in $(pgrep -f "servify.mjs mcp"); do [ "$(ps -o ppid= -p $p | tr -d ' ')" = 1 ] && kill $p; done`
  - A new unit test starts the bridge with a request to `/mcp` still open, closes its input and checks that it exits.

## 1.0.0 — 2026-12-17

### Servify 1.0

Servify is stable. 1.0 runs the same code as 0.8.36; what changes is the promise that comes with it.

- **Updates within 1.x don't break what you build on:** the REST API, the MCP tools, the CLI commands and the documented `SERVIFY_*` environment variables. Something that has to go is deprecated first: the release notes say so and what to use instead, the API answers with a `Deprecation` header, and it keeps working for the rest of 1.x. It is only removed in 2.0. `surface.json` lists the whole surface, and CI refuses a release that breaks it. See [What 1.x keeps compatible](docs/updating.md#compatibility).
- **Your data:** every 1.x release reads what an earlier one stored. Each release is tested updating from the one before it and from 0.7.0, with real data, the real signed updater, a rollback and a restore.
- **Support:** security fixes go into the newest 1.x release ([SECURITY.md](SECURITY.md)).
- **Updating:** 0.7.0 and newer update straight to 1.0 from Settings → General → Updates, as before.

## 0.8.36 — 2026-12-15

### Small fixes from a check-up

- **Fix: an unhandled error when a server went offline at the wrong moment.** Servify looks for leftover port hand-off containers on every connected server every 20 s; a server that dropped off between the check and the lookup raised an unhandled error. It's now skipped until the next round.
- **Quieter log on a busy disk:** when Docker's disk-usage call times out (it can, for minutes, while Docker restarts containers after a boot), `[volumes] size poll failed` is said once, then `size poll works again` when it recovers, instead of a line every minute.
- **Dependencies:** node-forge (used for certificates) is updated to 1.4.5 for a low-severity advisory (GHSA-w73w-hhm4-q25p).

## 0.8.35 — 2026-12-14

### The Map page is gone

- **Removed the Map page** (Map in the top bar, every project on one canvas). Each project's own canvas and the Traffic board are unchanged.
- **API:** `GET /api/map` is removed; it only fed that page. Use `GET /api/projects` and `GET /api/projects/:id`.

## 0.8.34 — 2026-12-13

### Servify waits for Docker after a reboot

- **Fix: after a reboot, Servify could restart in a loop for minutes, and every app was unreachable meanwhile** ([#7](https://github.com/m-akcan/servify/issues/7)). Docker often comes up minutes after Servify, while it restarts its containers. Servify exited when Docker didn't answer, so the service manager kept restarting it, and the router stayed closed even for apps that were already running again.
  - Now Servify, started as a login service, waits for Docker for up to 30 minutes, says `Waiting for Docker…` once in its log, and starts as soon as Docker answers. Run by hand, it still stops right away with a hint. Set the wait with `SERVIFY_DOCKER_WAIT_SECONDS`.
  - Waiting for Docker right after an update still doesn't count as a failed start of the new version.
  - The Linux login service no longer claims to start after `docker.service`: a user service can't wait for a system one. New installs drop those lines; existing ones are unaffected.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.33 — 2026-12-13

### Redirects to a sleeping service don't report it down

- **Fix: the uptime check on a redirect opened an incident every time the service it leads to fell asleep.** A `www` domain that redirects to the bare domain has its own automatic monitor, which follows the redirect. While the service behind the bare domain slept, that check got the "asleep" answer and counted it as down.
  - Now a check that reaches a sleeping service, directly or through a redirect, pauses the monitor until the service wakes. It doesn't open an incident or send a notification, and it still doesn't wake the service.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.32 — 2026-12-12

### Status checks that don't keep a service awake

- **New: visitors a sleeping service ignores.** A status page that checks a site every few minutes kept it awake for good, since every check counted as a visit. Under **Settings → Sleep when idle → Visitors that don’t keep it awake** (`sleepIgnoreAgents` in the API and MCP `update_service`) you can list user agents, or parts of them, whose requests don't keep the service awake and don't wake it.
  - This also works when the service is reached through a route from another server.
  - While it sleeps, those visitors get a 503 with the header `x-servify-asleep: 1`, so a status check can tell "asleep, starts on the next visit" from an outage.
  - They still show in the access log, and hidden files and the maintenance page apply to them as to anyone else.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.31 — 2026-12-10

### Routes don't hold a sleeping service's connection open

- **Fix: a service reached through a route from another server could never fall asleep after its first visit.** The router keeps connections open for reuse. When a route leads to a service that sleeps when idle, that idle connection stayed open at the service's wake gate, which counted it as busy. Apps that don't close idle connections themselves were kept awake for good.
  - Now the router uses a fresh connection for each request through such a route, so the service sleeps once the last request ends, as it does when the router reaches it directly. WebSockets still count while they're open.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.30 — 2026-12-10

### Uptime checks that follow a redirect don't count as a visit

- **Fix:** the monitor of a domain that redirects to another one this server serves (www.example.com → example.com) follows the redirect, but the second request counted as a normal visit to the target. It showed up in the target's access log every minute, kept the target awake if it sleeps when idle, and could wake it.
  - Now the follow-up request is marked as Servify's own too, when it goes over HTTPS to a domain this router serves. A redirect anywhere else still never gets the mark.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.29 — 2026-12-10

### A tidier service settings tab

- **Grouped:** the settings are in five groups: General, Networking, Runtime, Storage and Advanced. A row of chips on top, which stays in view while you scroll, jumps to each group.
  - Related settings now sit together: Published ports are under Networking, the server and project under General, Security under Advanced.
- **Collapsible, with a summary:** each section opens and closes with a click. Closed, it shows its state in one line ("After 30 min · asleep", "Anyone", "Unlimited", "nginx:alpine"), so the tab reads as an overview.
  - Which sections are open is remembered in your browser for every service. **Expand all** and **Collapse all** sit next to the chips.
  - A section that needs attention (access rules that can be bypassed, a maintenance page that's up) has a warning dot.
- **Shorter descriptions:** one line each; **More** shows the rest.
- **Links to a section:** `…/settings#sleep` opens Sleep when idle and scrolls to it.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.28 — not published

Its release stopped on a test that timed out (it passes when run again). The same changes are in 0.8.29.

## 0.8.27 — 2026-12-10

### Uptime checks through a route don't keep a service awake

- **Fix: a service reached through a route from another server never slept.** Servify's uptime monitor checks the route's domain every minute. When the route leads to a published port of a service on another server, each check reached that service's wake gate as a normal visit, so its idle countdown restarted every minute.
  - Now the router marks its own checks for the gate, which passes them without counting them as a visit. A check never wakes a sleeping service.
  - The route's monitor pauses while the service behind it sleeps ("web, which site leads to, is asleep"), as it already did for services the router reaches directly.
- Other visitors still count, including outside status checks; a check more often than the sleep delay keeps a service awake.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.26 — 2026-12-10

### No sleeping without a working wake gate

- **Fix: a sleeping web service could stay unreachable.** If an HTTP service's wake gate couldn't start, it still went to sleep. Requests through Servify's router woke it, but visitors coming in through a published port, or other services calling it by name, got errors until someone woke it another way.
  - Now no service sleeps unless its gate is running and reporting.
  - If the gate can't run, the service stays awake. **Settings → Sleep when idle** says why ("its wake gate can't run: …").
- **HTTP services whose image declares a UDP port can sleep now.** That port is HTTP/3 (Caddy-based images declare 443/udp). It used to stop the gate from starting; the gate now ignores it for HTTP services, since HTTP also works over TCP.
- **Going to sleep is quicker:** services that aren't databases get 10 s to stop, as on a deploy, instead of 30 s. A request that arrived while an app that ignores the stop signal was shutting down used to wait up to 30 s longer. Databases still get up to a minute.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.25 — 2026-12-10

### Sleeping services wake up for their TCP port too

- A connection to a sleeping service's TCP port (the TCP address Servify gives a database or another TCP service) now wakes it and waits until it's up. Before, the connection was dropped while the service slept. A sleeping PostgreSQL answers through its TCP port in about a second.
- Closing such a connection starts the idle countdown, like any other traffic.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.24 — 2026-12-10

### See which services are asleep, and why the others aren't

- **Asleep at a glance:** a sleeping service has a purple **Asleep** badge with a moon and how long it has slept ("Asleep · 40m"), on the map and in its panel. Its card is dimmed, and its replica shows as asleep, not as a red 0/1.
- **Countdown on awake services:** with sleeping on, the card shows a small moon with the time left ("in 18m"), or "awake" when something keeps it up. Hover for details.
- **Settings → Sleep when idle explains it in words:**
  - asleep since when;
  - when it will sleep;
  - what keeps it awake right now (open connections, a backup, the database browser, a command, a deploy);
  - what last woke it;
  - and, when it was due to sleep but stayed up, why.
- Updates live, without reloading.
- Wake-ups through a published port now say "a connection from its published port" instead of the port keeper's container name.

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.23 — 2026-12-10

### Sleeping services wake up for any connection

- **Databases, caches, TCP services and internal APIs can sleep now.** Until now only HTTP services could sleep, and only requests through their URL woke them. A call from another service over the private network (`postgres://db:5432`, `http://api:3000`) didn't wake them, and while they slept it failed.
- **How it works:** while sleeping is on, a small gate container (about 10 MB of memory) answers to the service's name on the private network.
  - It passes connections straight on to the service and counts them.
  - While the service sleeps, it holds new connections, wakes the service and passes them on once it's up. A sleeping PostgreSQL wakes for a connection in about a second.
  - The activity log says what woke it ("db woke up for a connection from web").
- **An open connection keeps a service awake,** including an app's database connection pool. So a database sleeps once the apps that use it are asleep, and wakes up with them.
- **Going to sleep is safe for databases:** the gate first holds new connections and checks that none is open, and only then does the service stop. Databases get up to a minute to shut down cleanly. A connection that arrives meanwhile wakes it right back up.
- **Published TCP ports** wake a sleeping service too, when "Deploy without downtime" is on.
- **Backups, the database browser, commands (Console) and data downloads** wake a sleeping service first. Before, they failed with "isn't running".
- **Turn it on** under **Settings → Sleep when idle**, now shown for every service with a port.
  - For anything but an HTTP service, turning it on reconnects the service to its network once, which resets open connections.
  - HTTP services that already sleep switch over the next time they fall asleep, with no reset.
- **Not for:** services without a port (nothing could wake them), clusters, cron jobs, and services with UDP ports.
- The service sees connections coming from the gate's address on the project network. The first gate downloads the `node:22-alpine` image if the server doesn't have it yet.
- See [App sleeping](docs/features.md).

Update from **Settings → General → Updates**. The Android app is unchanged (0.3.5).

## 0.8.22 — not published

Its release tests caught that an HTTP service whose port was detected from its image (no port set) was refused sleeping, and that deleting a service left its wake gate running for a few seconds; it was never published. Everything planned for it is in 0.8.23.

## 0.8.21 — 2026-12-08

### Android app 0.3.5

- **The bell's badge updates when you come back to the app.** Alerts that arrived while the app was in the background (overnight, say) weren't counted until the home screen was opened again. Now the count refreshes as soon as the app is back in front.

Update from **Settings → General → Updates**. About two minutes after the restart, phones get app 0.3.5 through the in-app update banner. If you already updated to 0.8.20, this replaces it.

## 0.8.20 — 2026-12-08

### Android app 0.3.4

- **The alerts list is grouped, so you see what happened instead of every message.** The bell at the top right of the app's home screen now shows:
  - **A problem and its all-clear as one row:** "Resolved after 7 min", or "Going on for 12 min" in red while it lasts, with how many alerts it sent.
  - **Bursts as one row:** three or more problems of the same kind starting within 5 minutes become "12 sites went down · All back within 4 min". Two or more routine notices of the same kind become "4 backups worked".
  - **Repeats as one row:** the same notice repeated in a row becomes "2× since Saturday".
- **Rows open on tap:**
  - An incident shows its timeline (went down, still failing, back) with a button to open the service.
  - A burst shows the rows inside it.
- **"Going on now" on top.** Everything else is under Today, Yesterday, the weekday or the date.
- **"All" and "Problems only" filters.** The app remembers your choice.
- **New since your last visit:**
  - New alerts carry a dot.
  - The bell gets a red badge with the number of new problems. Opening the list clears it.
- **Fix:** right after the app started, the bell, search and the Uptime card could be missing from the home screen until it refreshed. They now appear as soon as Servify answers.

### Releases

- **Releases take about 5 minutes instead of 13.**
  - The release build reuses the tests that already passed for the same commit, and runs them itself only when they didn't.
  - The long test groups are split into smaller ones that run side by side.

Update from **Settings → General → Updates**. About two minutes after the restart, phones get app 0.3.4 through the in-app update banner.

## 0.8.19 — 2026-12-06

### Fixes

- **Spread-out scans no longer set off "visitors get errors".** Some scans come from dozens of addresses, each asking for one or two probe addresses (`/mgmt/tm/util/bash`, `/appsettings.json`, `/config/database.yml` …) with a browser's user agent, and many of them also fetch the home page first, so 0.8.18's "nothing but errors" rule didn't catch them and a low-traffic site still alerted. Now a single request without a Referer for an address that no other client got an error on that minute is left out as well. A page several visitors miss, one person reloading a broken page, a broken link from another site (it carries a Referer) and a 4xx on the home page itself still count.

## 0.8.18 — 2026-12-06

### Fixes

- **The router no longer waits for the disk when the database is written** (follow-up to [#6](https://github.com/m-akcan/servify/issues/6)). After 0.8.17 the hourly cleanups still held the router for up to 9 s per step on a busy hard drive. The cause was SQLite's checkpoints: every few megabytes written, the write that crossed the line copied the write-ahead log back into the database file and waited for the disk, on Servify's main thread. A background thread with its own connection now does that every 2 s, alongside requests, so neither the cleanups nor everyday writes stall the router; the log stays bounded as before. If the thread fails, SQLite goes back to checkpointing in line. `SERVIFY_CHECKPOINT_EVERY_MS` (default 2000, `0` = off) sets the interval.
- **Fewer false "visitors get errors" alerts from scans.** Scans spread over many addresses send only a few requests from each, with a browser's user agent, so the 10-per-minute rule didn't catch them. Now the 4xx answers of a client that got nothing but errors in that minute without coming from a page (no Referer) are left out too. A person following a broken link from another site, someone who also got normal pages, and a 4xx on the home page itself still count. User agents with "scanner" in them are treated as bots.
- **Certificates: an IPv6 address that points elsewhere is named, and alerted once.** Let's Encrypt tries a domain's IPv6 address (AAAA record) first. When it points at another machine, typically the home router when only IPv4 port 80 is forwarded, every attempt failed with a vague "answered, but not from this Servify" and a new alert every day. The pre-check now tests IPv4 and IPv6 separately and says which record is wrong, and a failure that repeats unchanged is alerted only once (the Certificates page keeps showing it).
- **Env files on added servers:** when Docker on that server couldn't start the small helper container that reads the file, the alert said the file "doesn't exist". It now says what actually failed.

## 0.8.17 — 2026-12-05

### Fixes

- **The router no longer stalls once an hour while old logs are cleaned up** ([#6](https://github.com/m-akcan/servify/issues/6)). The hourly cleanups of container logs, the access log and metrics ran as one long database job on Servify's main thread, so on a slow disk the router stopped answering for 16–99 s (sometimes a 503) every hour at the same minute. They now delete a few hundred rows at a time with short pauses in between, so requests keep being served while they run: deleting 250,000 old log lines blocks the router for at most about a quarter of a second at a time instead of the whole run. The three cleanups also run 20 minutes apart instead of in the same minute, find the services to clean up without scanning whole tables, and log how long each run took (`[logs] cleanup removed … longest step … ms`). `SERVIFY_RETENTION_PAUSE_MS` (default 30) sets the pause between steps.

## 0.8.16 — 2026-12-04

### The map

- **Every project on one canvas.** A new page, **Map** in the top bar, shows all your projects at once in the style of the project canvas. Zoomed out, each project is a block with its name, its running services, a status dot per service and its live requests per second. Zoom in on one (or click it) and it opens smoothly into its services, laid out as on its own canvas, with the same live cards. Click a service to open its usual panel right on the map; the ↗ on each block opens the full project canvas. Requests flow from the Edge router into each project that is reachable from outside, along the gaps between the rows so lines never cross another project, and on into each public service once a project is open. It uses the same live traffic as the Traffic board, works in the light and dark theme, and stays smooth with dozens of projects (a project's services are only drawn while it is open and on screen). See [The map](docs/getting-started.md#the-map-every-project-at-once).
- **API:** `GET /api/map` returns every project the caller can reach with its services (secrets masked), replicas, latest deployments and reference edges. Read access; tokens limited to some projects only see theirs.

## 0.8.15 — 2026-12-04

### Android app 0.3.3

- **Every alert type has a proper name in the app's alert settings.** Types added after the app was built (traffic alerts, uptime checks, Servify's own backup, env files, automatic DNS, volume growth) showed as raw codes like `traffic.slow`. The app now knows them all, and Servify sends the names along with the list, so alert types added later show up named without an app update.

## 0.8.14 — 2026-12-03

### Access control

- **Hidden files are blocked at the router.** Scanners ask for `/.env`, `/.git/config`, `/.aws/credentials`, `/backup.sql` and hundreds of similar addresses every day, and apps that answer every path with their homepage gave them a 200. Now Servify answers any path with a hidden file or folder in it (also nested, like `/app/.env`, and percent-encoded) and editor or backup leftovers (`*.sql`, `*.bak`, `*.old`, `*.orig`, `*.save`, `*.swp`, `*~`) with a 404 itself; the app never sees them and a sleeping service isn't woken. `/.well-known/` always gets through. On by default for every HTTP service; **Settings → Access control → Block hidden files** (or `serveHiddenFiles: true`) turns it off for an app that really serves such files.

## 0.8.13 — 2026-12-03

### Traffic alerts

- **Vulnerability scans no longer raise "visitors get errors".** A scanner that sends a browser's user agent and asks for `/.env`, `/phpinfo.php`, `/wp-login.php` and dozens of similar paths got a 404 for each, and those were counted as people hitting errors ("97% of visitors get errors … top paths /phpinfo.php, /info.php"). Now a 4xx on a path only a scan asks for is counted as a bot, and so is every 4xx of a client that collects 10 or more in a minute without coming from a page. People following a broken link, and pages with missing images, still raise the alert. The alert says *bots and vulnerability scans not counted*.

## 0.8.12 — 2026-12-02

On a server with a slow disk (one spinning hard disk), updating Servify stalled the whole machine for about 25 minutes, and Servify's own API stopped answering for a few of them. These fix that.

### Updates and Servify's backup

- **The update's rollback copy and Servify's own backup no longer copy logs, the access log and metrics.** Both wrote the whole database: 1.2 GB on that server, nearly all of it container logs and their search index, every update and every night. They now copy everything else (13 MB there, in a fraction of a second) with the same schema, the logs tables empty. After a rollback, logs and metrics start again from that moment. Servify's backup was already described as leaving logs and metrics out; now it does. This takes effect from the update after this one: the update to 0.8.12 is still copied by the version you are running.

### Database

- **A busy disk no longer holds up Servify's API.** Every write to Servify's database waited until it was on the disk; behind a slow disk's backlog each one took seconds. Writes now wait for the disk only at checkpoints, as SQLite recommends with a write-ahead log (a power cut can lose the last moments of writes, but can't damage the database).
- The write-ahead log file shrinks back after a checkpoint, instead of staying at the largest size it ever reached (480 MB on that server).

## 0.8.11 — 2026-12-02

The first real recovery drill (a Servify brought back from its off-site backup on another machine) found these. Update before you ever need to restore.

### Restores

- **A Postgres restore could leave a table empty and still report success.** The restore passed the dump through a filter that read it as text in pieces, and a character outside ASCII (an umlaut, say) split between two pieces of a download came out mangled. Postgres then refused that table's whole data, and the restore carried on. The filter now passes the dump through byte for byte, and a restore that Postgres reports an error for (other than the harmless ones every full dump causes) fails and says so, with the safety backup from just before to go back to. Backups themselves were never affected, only restoring them, and MySQL/MariaDB and MongoDB restores never went through that filter.

### Recovery

- **Bringing services back after `servify recover` no longer takes a safety backup first.** The new machine's volumes are empty until the restore that follows. In a real recovery that safety backup was uploaded and then became the newest off-site backup, so a service whose last nightly backup was more than a day old came back with an empty database. Recovery now also restores only backups the old machine made.
- A failed step in the recovery list says why (*pull failed: …*, *health check timed out …*), not just "the deploy failed".
- In a drill, a deploy's safety backup goes to the drill machine, like a restore's. Before, the deploy failed because the off-site destination is read-only there.
- A drill refuses a Docker that has volumes with the same names as the original (a development copy of the same app, for example) with a message that says so. Volumes the drill made itself in an earlier attempt no longer count.

### Security

- `cross-spawn` (used by the MCP SDK) updated to 7.1.2 for a critical advisory (GHSA-ghv9-86vm-4v8m: command injection when spawning batch files, which only happens on Windows).

### Docs

- Keep the bucket's access keys in your password manager together with the recovery key: Servify keeps them only inside itself, so without them a dead machine's backups can't be downloaded. The Servify backup page says so too.
- Images that exist only on the old machine can't be pulled on the new one, and host folders come back only if the new machine has them: [Backing up Servify itself](https://m-akcan.github.io/servify/docs/backups.html#backing-up-servify-itself).

## 0.8.10 — not published

Its release check refused a dependency with a critical advisory published that day; it was never published. Everything planned for it is in 0.8.11.

## 0.8.9 — not published

Its release tests caught a drill check still expecting an old error message; it was never published. Everything planned for it is in 0.8.11.

## 0.8.8 — 2026-11-30

### Recovery drills

`servify recover … --drill` restores a copy of your Servify from its own backup to check that the backup really brings everything back, while the real one keeps running. The copy reaches nothing outside:
- Off-site backup destinations are read-only. Nothing is written there or deleted, and a restore's safety backup stays on the drill machine.
- Scheduled backups and jobs, Servify's own backup, automatic DNS, certificate orders, notifications, git deploys, uptime and update checks are off.
- It gets its own instance id, and its recovery refuses a Docker that also runs the original, which would overwrite the original's volumes.
- A banner says it's a drill, and **End the drill** makes it the real Servify if the original is lost for good.

The release tests now run a drill end to end. It's also the first end-to-end test of Servify's own backup and `servify recover`.

## 0.8.7 — 2026-11-30

### Security

- The router replaces a visitor's own `X-Forwarded-For` with their real address unless the request comes from one of `SERVIFY_TRUSTED_PROXIES` (whose chain is kept, with its address appended). An app that reads the first entry can no longer be given a made-up address. Normal requests, WebSockets and the dashboard behind a domain all follow the same rule.

Nothing changes for setups without a proxy in front: apps already saw the real address, as the last entry.

## 0.8.6 — 2026-11-30

### Security

- Every answer of the dashboard and its API now says it must not be shown inside another site's frame (`X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`), plus `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`. Public status pages keep their own headers.
- [SECURITY.md](https://github.com/m-akcan/servify/blob/master/SECURITY.md): how to report a vulnerability privately, which versions get fixes, what counts, and the security model a report is judged against.
- A release isn't drafted while `pnpm audit` reports a high or critical advisory in the production dependencies.

### Compatibility

`surface.json` lists what other tools build on — 217 API routes, 70 MCP tools, 29 CLI commands and 59 documented `SERVIFY_*` variables — and CI fails when one disappears without being deprecated first. A deprecated API route answers with `Deprecation: true` and `X-Servify-Deprecated`. See *Compatibility* in the README for what 1.x will keep.

### Fixes

- The schema record keeps the newest version that wrote the data, so a refusal names the right version even after an older release (same schema) opened it.

*(0.8.5 was never published: its release tests caught that the upgrade check didn't fit an older release which already has the schema record. 0.8.6 is 0.8.5 plus that fix.)*

## 0.8.5 — not published

Its release tests caught an upgrade check that didn’t fit an older release which already has the schema record; it was never published. Everything planned for it is in 0.8.6.

## 0.8.4 — 2026-11-30

### Which versions read your data

The database now records which Servify last changed it and the oldest version that can still read it safely. A Servify too old for the data **refuses to start before writing anything**, and says what to do: start the newer version again, or put back a database copy from before the change. Changes that keep older versions reading the data (most of them) don't raise that bar; a release that does says so in its notes and saves a copy of the database first. See *Rolling back, and which versions read your data* in the README.

Nothing changes for you today: this release reads and writes the same data as 0.8.3, and 0.8.3 (and anything back to 0.7.0) still reads data this release has used.

### Updates are tested end to end

Every release is now tested updating from the release before it and from **0.7.0** (the oldest version that updates straight to the newest): real data, the real updater with a signed release, then the data, the running containers (kept, not recreated), a redeploy and a restore; a release that fails its self-test and one that can't start, which must leave or bring back the good version with its database; and the old version started again on the upgraded data.

## 0.8.3 — 2026-11-30

### Fixes

- **Host folders reached through a symlink** are allowed: a path may sit under an allowed folder (`SERVIFY_HOST_MOUNTS`, or a server's allowed folders) as configured or as its real path, e.g. macOS's `/var` → `/private/var`, or an allowed folder that is itself a symlink. The folder's real path must still sit under a real allowed folder.

### Releases are tested first

Every release now waits for the Docker acceptance suites (7 groups, about 1,400 checks, run on GitHub in parallel): a release with a failing check never gets published. The same runner works locally: `node scripts/ci-acceptance.mjs --list`.

## 0.8.2 — 2026-11-30

### Automatic DNS: take over existing records

Records made outside Servify that already point at it ("points here, not Servify's") used to stay unmanaged, so a new public IP would leave them behind. **Settings → DNS → Records → Take over** now makes them Servify's own:

- Servify's mark goes in front of the record's comment; the old comment is kept after it. Nothing else about the record changes.
- From then on the record follows the target (a new home IP included) and is deleted once nothing routes the name, like Servify's own records.
- Each taken-over record keeps its own proxy (orange cloud) setting.
- Only a name with exactly one A/AAAA/CNAME record pointing at the current target is taken over; anything else is skipped with the reason.

API: `POST /api/settings/dns/take-over {"hosts": [...]}` (owner only; hosts optional).

## 0.8.1 — 2026-11-29

### Disk use per volume

- Servify now keeps an hourly size history of every volume (30 days). Each service's Volumes shows a 7-day sparkline next to the size, and the growth per day.
- **Fast-growing volumes:** a new `volume.growth` notification when one volume grows by at least 1 GB and 25% within 24 hours (adjustable under Settings → Notifications), saying how long the server's disk lasts at that rate. Once per window per volume.
- API: `GET /api/volumes/:id/usage`, `GET/PUT /api/settings/volume-growth`.

## 0.8.0 — 2026-11-29

### Team members

Other people can now sign in to the dashboard with their own name and password (Settings → **Team**; on the sign-in page: *Sign in as a team member*).

- **Viewer** sees projects, services, logs, metrics and traffic; **Deployer** also deploys, restarts, rolls back and runs jobs; **Admin** also changes services (and sees secret values).
- A member can be limited to some projects, like a project-limited token: they see nothing else.
- Members are never the owner: servers, settings, API tokens, the team itself, sign-in methods, host folders and env files stay yours.
- Servify generates a password when you add someone and shows it once; they can change it by clicking their name. Role changes apply at once; disabling, removing or a new password signs them out.
- Member sessions are kept apart from the owner's, so even after a rollback to an older Servify they can never act as the owner.

## 0.7.7 — 2026-11-29

### Maintenance page

A service can now show a "we'll be right back" page on its URL and domains (Settings → **Maintenance**), at once and without a deploy.

- Your own title and message; with an end time the page says when you'll be back, in the visitor's clock.
- Answers 503 with Retry-After and noindex, so search engines and clients come back later. WebSockets get a 503 too.
- Plan it: a start time puts the page up by itself, an end time takes it down.
- Addresses on its allow list (e.g. `private`) still reach the app, so you can check it before switching the page off.
- Optionally shown instead of the "starting" page while a deploy has the service down.

## 0.7.6 — 2026-11-29

### Commit statuses on GitHub

Deploys of a service built from a github.com repository now put their result on the commit: **pending** while deploying, **✓ success** once live, **✗ failure** when the build or start fails — visible on commits, branches and pull requests, and usable for branch protection. One status per service (`servify/<project>/<service>`), linking to its deployments.

- Uses the service's access token, or an instance GitHub token under Settings → Git webhooks → Commit statuses (fine-grained: *Commit statuses → Read and write*).
- With auto-deploy (webhook, or the once-a-minute check) a push now builds and deploys without any CI job or deploy script, and the result shows up on GitHub.
- Fix: a failed build now records its commit, so the once-a-minute check no longer retries a broken commit over and over.

## 0.7.5 — 2026-11-29

### Automatic DNS (Cloudflare)

Settings → **DNS**: give Servify a Cloudflare API token (Zone → Read, DNS → Edit) and it keeps a record for every domain it routes — services' domains, status pages and the dashboard domain.

- Records point at this machine's public IP (detected, and followed when it changes — dynamic DNS for a home connection), a fixed IP, or a host name (CNAME). Cloudflare proxying is optional and off by default.
- Servify marks its records as its own and only ever changes or deletes those: a removed domain's record goes within about 20 s. A record made outside Servify is never touched; if it points elsewhere, the domain shows a red DNS tag and the new `dns.problem` notification says so.
- Each domain in a service's networking settings shows its DNS state.

## 0.7.4 — 2026-11-29

### Env files

A service's variables can now follow a dotenv file on its server (Variables tab → **Link env file…**). Servify only reads the file.

- **Keep in step:** keys the file adds, changes or drops change in the variables too. Variables set only in Servify stay. The file is read every 30 s and again when a deploy starts; a change waits as a pending deploy, or redeploys by itself if you turn that on. Keys the file owns are locked in the tab.
- **Only warn:** nothing changes; the tab and the new `envfile.drift` notification say which keys differ, and **Take the file's values** copies them.
- A file that can't be read (missing, server offline) never removes anything: the last values stay and the tab says why.
- The path must be under the server's allowed host folders; a single file can be allowed on its own. Linking is owner-only, and only key names ever show up in activity and notifications.

## 0.7.3 — 2026-11-29

### Bring in containers, finished off

- **Host folders on added servers.** Each added server now has its own list of folders its services may mount (Servers → ⋯ → Host folders…, or `PUT /api/servers/:id/folders`). Paths are checked on that server with symlinks resolved; the root, system folders and the Docker socket can't be allowed. Bring in can now keep folders and files in place on added servers, not only on this machine.
- **Copy into the volume.** A file bind-mounted inside one of the container's own volumes (e.g. a `settings.yml` over a config volume) gets a third choice: Servify writes it into the taken-over volume at the same place, with its mode and owner. A file already there is kept as `<name>.before-servify`.
- **Leave out blocked containers.** When the plan refuses some containers, one button plans the rest without them.

## 0.7.2 — 2026-11-29

### Deploy without downtime, also with published ports
A service that publishes ports on the server normally runs one replica, and each deploy stops the old container before the new one can take the port, so the port closes for a few seconds. Turn on **Deploy without downtime** under the service's **Published ports** (`portHandoff: true` in the API and MCP `update_service`).

- **How it works:** a small keeper container (the stock `node:22-alpine` image, all capabilities dropped, read-only filesystem) holds the TCP ports and forwards each connection to the service's name on the project network. A deploy starts the new version next to the old one: during the overlap connections reach either, then only the new one, and the port never closes. More than one replica works too. This works on this machine and on added servers, with no agent update.
- **Switching it on or off** is a pending change; the first deploy after it moves the port once, so the old version stops first that one time.
- **Trade-off:** the app sees connections coming from the keeper, not from the client's own address. That's fine behind a router or proxy that passes `X-Forwarded-For`, not for an app that must know the client's IP (many game servers). UDP ports aren't handed off.
- **Tested:** a service redeployed twice under constant traffic had zero failed requests, against several failed requests per deploy without it.

### Also
- **Read-only volumes:** a service's own volume mounted read-only no longer forces one replica or a stop-first deploy; two containers can read the same data at once. Writable volumes still do.

### Updating
Update from **Settings → General → Updates** (or the update popup). The Android app is unchanged (0.3.2).

## 0.7.1 — 2026-11-29

### Updates find you
- **Background checks:** Servify looks for a new release a minute after it starts and then every 6 hours. It reads only the small signed manifest; nothing is downloaded or installed until you say so. The result is kept across restarts.
- **Dashboard popup:** a newer release shows up as a popup for the owner, with the version, the first lines of what's new, **What's new**, **Later** (asks again in a day, or for the next version) and **Update now**. Update now uses the same flow as Settings → General → Updates: Servify downloads, checks and tests the release, restarts on it, and goes back on its own if it can't start. The dashboard reloads by itself.
- **One notification per release** through channels that get *Servify updates*, and to phones with push alerts.
- **Off switch:** Settings → General → Updates shows when Servify last checked and has a switch to turn background checks off (or set `SERVIFY_UPDATE_CHECK=0`). **Check for updates** still asks right away.

### Android app 0.3.2
- **Update popup:** a new app version shows as a sheet, *Servify app X is ready*, with **Later** (asks again in a day) and **Update**, instead of the small banner.
- **More frequent checks:** the app asks its Servify every 10 minutes while open, instead of every 6 hours.
- **Alert when the app is closed:** when your Servify mirrors a newer app (after a Servify update), phones get an alert, through push alerts or the 15-minute check. Tapping it opens the app and its update popup.

### Updating
Update from **Settings → General → Updates**. About two minutes after the restart, phones get app 0.3.2.

## 0.7.0 — 2026-11-29

### Servify backup: a backup of Servify itself
Your services' data already has its own backups, but Servify holds a lot that would be painful to set up again: projects, services and their deployments, settings, encrypted secrets, certificates and the local CA, tokens, every backup record, and the master key that opens the secrets. **Settings → Servify backup** now backs all of that up every day to one of your backup destinations. Use an off-site one: this machine's own disk fails together with Servify.

- **Recovery key:** backups are encrypted to a key only you hold. Servify shows it once, as a line (`svfrk1.…`) and as a file to download. Keep it in your password manager, apart from the backups. Servify keeps only the public half, so it can make backups every night but can't open them, and neither can anyone who reads your bucket.
- **Format:** each backup is one file, `servify-self/servify-<time>-<key id>.svfbak`, with a clear-text header and the archive encrypted with AES-256-GCM. The key for each file comes from a fresh X25519 key and HKDF-SHA256, so a changed or cut-short file never opens.
- **Schedule:** daily at the hour you choose, keeping the newest 14 (3–90), with a list of the latest runs and **Back up now**.
- **Failures:** a failure notifies through channels that get *Servify's own backup failed*, ticked automatically where backup failures are already on.

### Bringing Servify back
On a new or wiped machine, install Servify without starting it, then:

```bash
servify recover --key servify-recovery-key.json --bucket <bucket> --endpoint <https://…> --region <region> \
  --prefix <prefix> --access-key-id <key id> --secret-access-key-file <file>
```

`--list` shows the backups in the bucket, and you can also give a downloaded `.svfbak` file instead. Recover decrypts and checks the backup and writes it into the data folder. It refuses while a Servify runs there, and won't overwrite an existing Servify unless you pass `--force`, which moves it aside.

Then start Servify. Services that ran on the old machine come back stopped, because their images and data were there. **Settings → Servify backup → Recovery** brings them back one by one: it redeploys each service, then restores its volumes from their newest off-site backup. Services on added servers keep running throughout; Servify takes them over again when their agents reconnect, as long as the new machine keeps the same agent address.

API (owner only):
- `GET`/`PUT /api/settings/self-backup`
- `POST /api/settings/self-backup/key`
- `POST /api/settings/self-backup/run`
- `GET /api/recovery`, `POST /api/recovery/run`, `POST /api/recovery/dismiss`

### Updating
Update from **Settings → General → Updates**, then set it up under **Settings → Servify backup**: create the recovery key, save it, choose an off-site destination and turn it on. The Android app is unchanged (0.3.1).

## 0.6.4 — 2026-11-29

### Container hardening
Services get a **Security** card in their settings that limits what the app can do inside its container, so a bug or a break-in can do less harm. Changes apply on the next deploy, and each deployment keeps its own values, so a rollback brings back the old ones.

- **Drop all capabilities**, then add back only what the app needs, for example nginx needs `CHOWN`, `SETUID`, `SETGID` and `NET_BIND_SERVICE`. Capabilities beyond Docker's default set (such as `SYS_ADMIN`) are owner-only.
- **No new privileges:** processes can never gain more rights than they started with.
- **Read-only root filesystem:** the app can only write to volumes and to **tmpfs** folders (in memory, empty on every start, optional size limit). Turning it on suggests `/tmp`. Config files can't be combined with a read-only root, because Docker can't place them; Servify says so.

These apply to replicas, cron job runs and pre-deploy containers, on this machine and on added servers.

API: `PATCH /api/services/:id` takes `capAdd`, `capDrop`, `noNewPrivileges`, `readOnlyRootfs` and `tmpfs` (`[{"path", "sizeMb", "mode"}]`). MCP `update_service` accepts the same. Export, import, duplicate and environments carry them.

### Compose import and Bring in containers keep them
`cap_add`, `cap_drop`, `security_opt: no-new-privileges`, `read_only` and `tmpfs` (short and long syntax) are now mapped instead of warned about, both from a Compose file and from a running container. Only seccomp/AppArmor/SELinux options, `privileged` and devices still warn. A read-only container whose host files are copied into config files becomes writable, with a warning.

### Updating
Update from **Settings → General → Updates**. The Android app is unchanged (0.3.1).

## 0.6.3 — 2026-11-29

### Config files on services
A service can now have **files** that Servify keeps and puts into every container at a path you choose before it starts: replicas, cron job runs and pre-deploy commands. This works on this machine and on added servers. Use it for `nginx.conf`, `prometheus.yml`, a `config.json` and the like.

- **Where:** **Settings → Files** on a service. Add a file by pasting text or uploading one, edit text in place, download, delete, and set the mode, owner and read-only.
- **Limits:** up to 1 MB per file, 8 MB and 64 files per service.
- **Storage:** contents are stored encrypted; only the path, size and mode show in the activity log.
- **When changes apply:** on the next deploy or restart, like variables. The "pending changes" banner lists them.
- **Copies:** export (contents only when secrets are included), duplicates and environments carry the files.
- **Read-only** means permission bits only: a root process in the container can still change its copy. Changes made inside the container don't survive a redeploy.
- **Rollback:** files are placed when a container is created, so a rollback uses the current files.

API:
- `GET`/`PUT`/`DELETE /api/services/:id/files`
- `GET …/files/content?path=` (masked for read and deploy tokens)
- `GET …/files/download?path=`

MCP: `list_service_files`, `get_service_file`, `set_service_file`, `delete_service_file`.

### Bring in containers: single files
A container that bind-mounts a single file (for example `./nginx.conf:/etc/nginx/nginx.conf:ro`) now gets the same two choices folders got in 0.6.2:
- **Keep the file in place:** on this machine, under `SERVIFY_HOST_MOUNTS`.
- **Copy into Servify:** works on every server. The file becomes a config file of the new service at the same path, with its mode, owner and read-only flag.

The original file stays untouched. These are still refused, each with its reason: files over 1 MB, the Docker socket, devices, `/proc`, `/sys`, `/etc/hosts`, `/etc/resolv.conf`, and `/etc/localtime` / `/etc/timezone` (use the `TZ` variable instead).

### Android app 0.3.1
"Other alerts" (test alerts, update notices and other info) now make a normal notification instead of landing in Android's **Silent** section. Android doesn't let an app make an existing channel louder, so the app creates a new channel and removes the old silent one. Settings you changed yourself in Android stay as they are.

### Updating
Update from **Settings → General → Updates**. About two minutes after the restart, phones get app 0.3.1 through the in-app update banner.

## 0.6.2 — 2026-11-29

### Bring in containers with their folders
Containers that use folders from their machine (bind mounts such as `./data:/app/data`) can now come along, on this machine and on added servers. The plan offers a choice for each folder:

- **Keep the folder in place:** it becomes a host folder, as before. This is only possible on this machine for folders under `SERVIFY_HOST_MOUNTS`. Elsewhere the option is greyed out with the reason and the exact setting to add.
- **Copy into a volume:** after the old container stops, Servify copies the folder into a new Servify volume on the same server. Owners, permissions, symlinks and timestamps are kept, and the file count and total bytes are checked before the service starts. The volume is mounted at the same path, and read-only stays read-only.
  - **Plan:** shows the folder's size, file count and the server's free disk. Without enough room it refuses up front with the numbers.
  - **Downtime:** the copy happens while the containers are stopped, so it adds to the downtime.
  - **Afterwards:** the service uses the volume. Other programs on that machine that use the old folder no longer see its changes.
  - **The original folder is never modified.** It is the way back, so the copies aren't backed up separately. Rollback deletes the copies. Delete the original yourself once you're happy.

Single files and system paths (the Docker socket, `/proc`, `/sys`, `/dev`, `/etc`…) can't be copied; the plan says why. Folders that used to block a container (outside `SERVIFY_HOST_MOUNTS`, or on an added server) now default to copy.

API and MCP: plan and migrate bodies, and `plan_container_migration`, take `folders: {"<container>:<path>": "keep" | "copy"}`. Plans return `folders` and `copy`; runs return `copies`.

### Fixed
- A migration started in the first seconds after Servify starts was wrongly rolled back as "interrupted".

### Updating
Update from **Settings → General → Updates**. The Android app is unchanged (0.3.0).

## 0.6.1 — 2026-11-29

### Bring in containers on added servers
**Projects → Bring in containers** now works on every connected server, not only the machine Servify runs on. Pick the server under **Containers on**. Everything from 0.6.0 then happens on that server: pinning the running images, stopping the old containers, port-clash checks, taking over volumes, starting the services and rolling back. Volume backups are streamed from that server to this machine.

- **An offline server** says so in the list instead of failing.
- **A server that drops mid-run:** nothing is deleted. Servify waits up to 5 minutes (`SERVIFY_MIGRATE_OFFLINE_WAIT_SECONDS`). If the server stays away, the run ends as failed with a list of what's left, and the rollback finishes by itself when the server reconnects.
- **Host folders on an added server are refused.** `SERVIFY_HOST_MOUNTS` describes this machine's folders only, and Servify can't check another machine's folders.
- **Safer rollback** (on this machine too): if a new service can't be removed, the old containers stay stopped, because both use the same data.
- **No agent update needed:** the agent already passes these Docker calls through.

API and MCP:
- `GET /api/migrate/containers?server=<id>`; plan and migrate bodies take `"server"`.
- MCP `list_docker_containers` and `plan_container_migration` take an optional `server`.

### Updating
Update from **Settings → General → Updates**. The Android app is unchanged (0.3.0).

## 0.6.0 — 2026-11-29

### Bring existing containers into Servify
**Projects → Bring in containers** moves containers that run outside Servify, from old `docker compose` or `docker run` setups, into a Servify project. Each keeps the same image, ports and data, and nothing is copied.

1. **Pick:** every container on this machine that Servify doesn't manage, grouped by Compose project (with its folder) or standalone. Pick a group or single containers, and a new or existing project.
2. **Review the plan (a dry run):** what each container becomes:
   - **Image:** the exact one it runs, pinned as `servify-migrate/<project>-<service>:pre-migration`. Nothing is pulled, so a database can't upgrade by accident.
   - **Published ports:** the same as before, so a proxy in front needs no change.
   - **Volumes:** taken over in place. Bind mounts become host folders.
   - **Names:** the old ones stay reachable as aliases.
   - **Also kept:** the health check and the start order.

   Every setting Servify can't reproduce gets a warning. Unsafe cases are blocked with the reason, such as a folder outside `SERVIFY_HOST_MOUNTS` (it names the value to add), the Docker socket, host networking, a volume shared with a container you didn't pick, or a port clash.
3. **Bring them in:** Servify pins the images, stops the old containers and sets their restart policy to `no`, creates the services, takes over volumes, folders and ports, and backs up the volumes while nothing runs. Then it starts the services in dependency order and waits until each is healthy and keeps running. Progress shows on screen.
4. **Rollback:** on any failure, even after a Servify restart in the middle, the new services are removed without touching data, the volumes are released and the old containers start again.
5. **Afterwards:** the old containers stay stopped. **Remove the old containers** deletes them, never their volumes.

Starting a migration and removing old containers are owner-only. Agents with a write token can list containers and get the plan: MCP `list_docker_containers` and `plan_container_migration`.

API:
- `GET /api/migrate/containers`
- `POST /api/migrate/plan`
- `POST /api/migrate`
- `GET /api/migrate/runs[/:id]`
- `POST /api/migrate/runs/:id/remove-old`

This works on the Servify machine itself, not on added servers.

### Also
- Services can set a user and a working folder (`user`, `workdir`).
- The Android app is unchanged (0.3.0).

### Updating
Update from **Settings → General → Updates**.

## 0.5.1 — 2026-11-28

### Several status pages
**Uptime → Status pages** now holds as many public pages as you like, for example one per product. Each page has its own title, its own domain and/or path, the checks it shows with a public name for each, and its own "show error details" setting.

A page can mix checks of services Servify runs with any outside address. For example, a product's page can show its frontend served by Servify next to an API on another machine: add that API under **Add check** with its URL. Domains and paths must be unique across pages.

Your 0.5.0 status page becomes the first page automatically. `GET`/`PUT /api/uptime/status-page` still act on it.

New API: `GET /api/uptime/status-pages`, `POST /api/uptime/status-pages`, and `PATCH`/`DELETE /api/uptime/status-pages/:id`.

### Agents can manage uptime
Tokens with write access to all projects can now create and publish status pages; that was owner-only before. Checks could already be managed this way. New MCP tools let AI agents do all of it:
- **Checks:** `list_uptime_checks`, `add_uptime_check`, `update_uptime_check`, `remove_uptime_check`, `run_uptime_check`
- **Status pages:** `list_status_pages`, `create_status_page`, `update_status_page`, `delete_status_page`

Tokens limited to some projects can read their checks but can't change status pages.

### Also
- The landing page shows what's new in 0.5.
- The Android app is unchanged (0.3.0).

### Updating
Update from **Settings → General → Updates**.

## 0.5.0 — 2026-11-28

Four new ways to know what's going on with your server, and Android app 0.3.0.

### Push alerts on your phone
The app now shows a notification when something needs attention: a crash, a failed deploy or backup, a disk alert, a site going down. Tap it to open the service.
- **Instant** through [UnifiedPush](https://unifiedpush.org), with the ntfy app as the distributor. Messages are end-to-end encrypted (RFC 8291), so the push server only sees ciphertext. No Google account or Firebase is needed.
- **Without ntfy,** the app checks every 15 minutes instead.
- **In the app,** a bell on the home screen opens the **Alerts** list. **Settings → Alerts** picks the events, mutes, sends a test and shows the mode.
- **In the dashboard,** **Settings → Security → Signed-in devices** shows each phone's last delivery and has a test button.

### Uptime checks and a status page
**Uptime** (top bar) checks every public domain of your services every minute through its real public address, so DNS, the router and certificates are part of the check.
- **Your own checks:** add any URL or TCP port.
- **Down and back up:** two failures in a row count as down, and you get one alert when it goes down and one when it's back. You also get a warning when a certificate expires within 14 days.
- **History:** incidents and uptime for 24 hours, 7, 30 and 90 days.
- **Pauses:** checks pause while a service is stopped or asleep, and deploys count as maintenance, not downtime.
- **Status page (optional):** public, on its own domain or at a path. It shows only the names and states you choose, plus a JSON feed and SVG badges.

Channels that already get "Service down" receive the new uptime alerts automatically.

### Search across all logs
**Logs** (top bar, or press `/`) searches the output of every service at once.
- **Search text:** words in any order, `"exact text"`, or regex.
- **Results:** filter by project, service, level, stream and time. You can open the lines around a hit and turn on live mode.
- **In the app:** the magnifier on the home screen.
- **For AI agents:** MCP tools `search_logs` and `get_log_context`.

A search index keeps this fast on millions of lines. It makes log storage about 2.5 times larger, builds itself in the background after the update, and can be turned off with `SERVIFY_LOG_SEARCH_INDEX=off`.

### Error-spike alerts
Servify notifies you when a service suddenly misbehaves, compared with its own usual figures, and again when it's back to normal:
- **Server errors:** many requests failing with 5xx.
- **Errors for visitors:** many 4xx answers to people. Bots and scanners don't count.
- **Slow:** p95 response time well above usual.
- **Unreachable:** one clear alert instead of three.

Alerts name the numbers and the top paths. You can change the limits in **Settings → Notifications → Traffic alerts**, and mute or adjust a service in its **Metrics** tab. Existing channels that get "Service down" receive these alerts too.

### Android app 0.3.0
- Alerts, Uptime and log Search screens.
- The project list sorts like the dashboard: Name, Recently deployed, Most services or Newest.
- A tidier home screen: search, alerts and settings in the top bar, and an Uptime card next to Requests.

### Updating
Update from **Settings → General → Updates**. About two minutes after the restart, your phones get app 0.3.0 through the in-app update banner. For instant alerts, install ntfy on the phone, then open Settings → Alerts in the app.

## 0.4.2 — 2026-11-28

A bug-fix release.

### Fixed

- **Scheduled jobs stopped a few seconds in.** A job started from an image that Servify built for another service (for example Nextcloud's background jobs, run from Nextcloud's own custom build) was stopped about 4 seconds after it started. A container inherits its image's labels, so the job carried `servify.managed=true` from the build, and Servify took it for a stray copy of a service. Short jobs finished before that; longer ones failed with exit code 137. Job containers and pre-deploy command containers now set that label themselves.

The Android app is unchanged (0.2.3).

### Updating

Update from **Settings → General → Updates**.

## 0.4.1 — 2026-11-28

A small release for the phone app. The server is unchanged apart from the version number.

### Android app 0.2.3: Requests tab

Each service in the app now has a **Requests** tab beside Overview and Logs. It shows that service's access log:

- every request, newest first, with its status, method, path, domain, referring site, response time and age
- filters for 2xx / 3xx / 4xx / 5xx and for everyone, people or bots, plus a search over path, domain, referrer and user agent
- tap a request for its exact time, full URL, size, user agent and replica, and to list the other requests that visitor made that day (visitors stay anonymous: the key is a daily hash; no IPs are stored)
- new requests appear at the top while you're scrolled up, and older ones load as you scroll down

It reads the existing `GET /api/services/:id/access-log` endpoint, so it works with any Servify from 0.2.2 on.

### Updating

Update Servify from **Settings → General → Updates**. About two minutes after it restarts, your phones get app 0.2.3 through the in-app update banner.

## 0.4.0 — 2026-11-28

Seven new features, plus fixes found while building them.

#### New
- **Reclaim space** (Settings → Reclaim space, `servify reclaim`): lists the volumes, images, networks and stopped containers that deleted services left behind, with their sizes, and deletes them one at a time or several at once. Only lists what this Servify created and nothing a service still uses, and checks again before deleting.
- **Move to project…**: moves a service into another project and keeps its history, variables, domains, volumes, backups, logs and metrics. Before moving, it shows what would break.
- **Move to another server…**: copies the service's volume data to another connected server and starts it there. If something fails, or Servify restarts in the middle, it rolls back to the original server. The old data stays as a "copy from move" until you delete it.
- **Read-and-write shares**: a volume can now be shared read and write, for example to run Nextcloud's background jobs as a scheduled Servify job (see the README). The owner can't be deleted or restored while another service writes to its volume.
- **Clearer notification errors**: each channel shows its last result, the problem in plain words and how to fix it, and is marked failing after 3 errors in a row. Saving a Telegram channel refuses a chat ID that is the bot's own ID.
- **Registry logins** (Settings → Registry logins): logins for GHCR and other registries, stored encrypted. They're used for deploys, update checks and remote servers. A new "Pull before every deploy" option lets a CI push plus the deploy hook roll out a new image (README: "Deploy from GHCR").
- **App 0.2.2**: a Traffic screen with a live request chart, totals, status codes, services, domains, paths, response times and a live feed.

#### Fixed
- Moving a service to another project deleted its logs, metrics and access log.
- Long data streams from remote servers lost their last few dozen kB. Remote servers need **Update agent** (agent 0.2.1) after this update.
- A service can't be deleted or restored while its data is being copied to another server.

## 0.3.2 — 2026-11-27

Small dashboard changes.

- The server filter in the project list now appears whenever another server is connected, with a project count per machine.
- Settings → HTTPS & domains: the certificate list is now the last section.

The Android app is unchanged (0.2.1, attached again so each Servify can keep mirroring it).

## 0.3.1 — 2026-11-27

Sign-in hardening, so the dashboard can safely face the internet.

#### New
- **Passkeys.** Add passkeys in Settings → Security and sign in with them. They can live in a password manager or on a device. A passkey belongs to the host name it was added on and needs HTTPS (or `localhost`).
- **Password sign-in policy.** Choose everywhere (the default), private networks only, or off. Once you have a passkey, the dashboard suggests "private networks only", so from the internet only a passkey can sign you in.
- **Phone pairing.** A new phone shows a code, and you approve it on the dashboard. This works even when password sign-in is restricted. It needs app 0.2.1, which is attached here and offered to your phone by your Servify.
- **Sign out everywhere**, optionally including phones.
- **Recovery:** `servify auth reset` on the Servify machine sets a new password and turns password sign-in back on everywhere. `servify auth status` shows the current state.

#### Changed
- The global "10 tries a minute" login limit is replaced by a per-address throttle with growing waits, so a bot only locks itself out. Repeated failures are logged and raise one `auth.failed` notification per burst.
- The session cookie is marked `Secure` over HTTPS. Sessions now end after 7 days without use; the 30-day maximum is unchanged.
- Password hashing no longer blocks the server under a flood of login attempts.

#### App 0.2.1
- "Approve from dashboard" sign-in. It is used automatically when the server refuses the password.

## 0.3.0 — 2026-11-27

Servify 0.3.0 is a big one: safer upgrades, self-healing, verified backups, finer-grained tokens and signed releases.

### Upgrading
- Update from the dashboard (Settings → Updates) as usual. 0.2.3 installs 0.3.0 normally.
- **From 0.3.0 on, releases are signed** and the updater refuses unsigned ones (see *Signed releases* below).

### New
- **Safety backups before risky changes.** A new image on a service with data, a volume delete and an automatic image update first reuse a recent backup (24 h by default) or take one. If it can't (no room), the change is refused and nothing is touched. Manual actions can skip it explicitly; automatic updates wait instead. A new image also gets a longer first-start grace (10 min) for data migrations.
- **Hung replicas are restarted.** A container that keeps running but fails its health check for 2 minutes is restarted, with backoff, at most 3 times an hour, then flagged once as needing attention. Postgres clusters, cron jobs and sleeping or deploying services are left alone.
- **Streaming, verified backups.** Backups go straight to the folder or S3 with a SHA-256 checksum: no full copy on the data disk first, any size. Restores read and check the whole backup before touching data. **Test restore** loads a backup into a scratch volume or a throwaway database and cleans up; it can run weekly. Older backups still restore, marked "not verified".
- **Scoped API tokens.** Read, deploy or write, optionally limited to some projects, enforced in one place for REST, MCP and the event stream. Existing tokens keep exactly their current access. New: `servify deploy --tag`, MCP `update_image`.
- **Low disk space protection.** Below 5% / 3 GB free, Servify stops storing logs and metrics (keeping recent lines in memory) and refuses builds, pulls and local backups; deletes, stops and restores still work. A dashboard banner explains what to free.
- **Scheduled jobs.** A missed scheduled backup runs once after Servify was down; jobs can opt in. Overlapping runs are recorded as skipped. Repeated failures notify once, remind every 24 h and say when they recover.
- **Access control for public sites.** Per-service IP allow and deny lists (with a "private networks only" preset), a password (basic auth) and rate limits. Deploy hooks and wrong passwords are rate-limited by default.
- **Dashboard over HTTPS under your own domain**, limited to private networks by default. Settings → HTTPS shows the local CA's fingerprint.
- **CLI:** `variables` (list/get/set/unset, `--from-file`), `backup` (create/list/test/download), `restore`, `rollback`, `restart`, `deployments`. `exec` passes arguments exactly as given.
- **Phone app updates from your own Servify.** Each Servify mirrors the Android app from its signed release; the app offers the update, checks the signature and installs it.

### Android app 0.2.0
- Trust your Servify's own certificate authority per server (compare the fingerprint once), so https works on your home network.
- Optional app lock with fingerprint or the phone's PIN.
- In-app updates from your Servify.
- `servify-android-0.2.0.apk` is attached. It installs over 0.1.x and keeps you signed in.

### Signed releases
Each release carries `servify-v<version>.manifest.json` and a detached Ed25519 signature, made on the maintainer's machine; the key is not on GitHub. The updater checks the signature and the package's checksum before installing anything. People building their own releases can set `SERVIFY_UPDATE_KEYS` or `SERVIFY_UPDATE_ALLOW_UNSIGNED=1`.

### Behaviour changes worth knowing
- Deploy-only and project-limited tokens start with `svs_`.
- Multi-word `servify exec` no longer runs through a remote shell.
- `SERVIFY_S3_MULTIPART_MB` is gone; `SERVIFY_S3_PART_MB` is the starting part size.
- Servify checks GitHub in the background for its own release's phone app (2 minutes after start, then daily; `SERVIFY_MOBILE_MIRROR=0` turns it off).

## 0.2.3 — 2026-11-27

A review release: crash fixes, safer defaults for agent tokens, and more reliable backups.

### Changed behaviour
- **Deleting a service keeps its volumes** unless you ask for the data to go: `DELETE /api/services/:id?deleteVolumes=1`, or `deleteVolumes` in MCP `delete_service`. `keepVolumes=1` still works. Deleting a project still removes its data.
- **Owner only now:** building from a folder of the server (creating one, changing its folder or Dockerfile), managing servers, and notification and webhook delivery logs. Agent tokens can still redeploy existing folder builds.
- **Read-only tokens** see notification targets (ntfy topic, Telegram chat, SMTP user) masked.
- **API tokens are only accepted in the `Authorization` header**, not as `?token=`.

### Security fixes
- A dropped WebSocket upgrade to a stopped, sleeping or redirecting service could crash the server.
- A git repository string starting with `--upload-pack=` could run a command (`--` is now passed to git and docker).
- Builds from git or uploads can no longer use files outside their own source (`../` or symlinks).
- One service's volume list could take over another service's volume.
- Credentials in a git URL are moved into the encrypted token and no longer show in labels or activity. Existing services are migrated automatically.
- Session ids are stored hashed. Existing sessions keep working.
- The login-service file (which can hold the master key) is written readable by its owner only.
- The local CA only issues certificates for routed hosts.

### Reliability
- A cut-off upload, a full disk, or a dropped connection no longer takes the server down. Other unexpected errors are logged and the process exits for a clean restart.
- Backups: a full disk fails the backup instead of hanging it, a damaged file fails the restore instead of reporting "Restored", local destinations on another disk work, and S3 uploads of 4.5 GiB and up use multipart.
- Restores and deploys no longer step on each other.
- Updates: only the updated install is guarded, the database snapshot is restored atomically, and a start without Docker doesn't count towards a rollback.
- Scheduled jobs: optional time zone per job; clock changes no longer run a job twice or skip it; jobs on an offline server are refused instead of hanging.
- PostgreSQL clusters: a graceful switchover that cancels if the standby isn't caught up, and steadier failover timing.
- `servify.log` rotates at 20 MB.

### Android app 0.1.1
An expired sign-in keeps the saved server, and plain `http://` is only allowed to private addresses. Build it from `mobile/` (see `mobile/README.md`).

## 0.2.2 — 2026-11-26

### What's new

- **Android app** (`mobile/`): add your server by its address, sign in with the dashboard password, then follow projects, services, metrics and live logs, and restart, deploy, stop or start from your phone. See `mobile/README.md` to build it.
- **Signed-in devices:** each phone gets its own token, listed under Settings → Security, where you can sign it out. Agent tokens can't see or revoke them.
- **Traffic board** (`/traffic`): the router, a line to every reachable project, and live requests.
- **Image update checks for builds:** Servify watches the base image in a build's Dockerfile and rebuilds on a newer base, pulling it first.
- **Service icons:** logos for common self-hosted apps, a clock for scheduled jobs, and the build's base image as a fallback.
- Bare IP addresses are always accepted as the Host, and the API answers CORS requests from the app (without cookies).

## 0.2.1 — 2026-11-24

Small fixes.
