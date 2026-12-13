# Configuration

Every setting and environment variable, and how Servify works inside.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `SERVIFY_DATA_DIR` | `~/.servify` | Database, logs, build scratch |
| `SERVIFY_HOST` / `SERVIFY_PORT` | `127.0.0.1` / `7700` | Dashboard, API, MCP |
| `SERVIFY_PROXY_HOST` / `SERVIFY_PROXY_PORT` | `127.0.0.1` / `8080` | Edge router (tries the next port if busy). Use `0.0.0.0` to serve your LAN. |
| `SERVIFY_HTTPS_PORT` | `8443` | HTTPS router (same host as the edge router) |
| `SERVIFY_MASTER_KEY` | | Encryption key for stored secrets (any string). Default: a generated `master.key` in the data dir |
| `SERVIFY_BASE_DOMAIN` | `localhost` | Generated URLs: `<service>.<project>.<base>` |
| `SERVIFY_TCP_PORT_START` | `15400` | First port for auto-assigned TCP proxies |
| `SERVIFY_ALLOWED_HOSTS` | | Extra hostnames allowed to reach the dashboard (bare IP addresses always work) |
| `SERVIFY_AGENT_HOST` / `SERVIFY_AGENT_PORT` | `0.0.0.0` / `7701` | Where servers' agents connect (TLS). Only started once a server is added |
| `SERVIFY_AGENT_PUBLIC_HOST` | first LAN IPv4 | Address shown in the join command |
| `SERVIFY_TRUSTED_PROXIES` | | Proxies in front of Servify (IPs / CIDRs, IPv4 or IPv6) whose `X-Forwarded-Proto` and `X-Forwarded-For` are believed: the visitor's address for the access log, access control and rate limits. Set it whenever another reverse proxy sits in front |
| `SERVIFY_HOOK_RATE_LIMIT` | `120` | Deploy hook / git webhook requests per minute per client (`0` = off) |
| `SERVIFY_HOOK_FAIL_LIMIT` | `20` | Failed hook requests per client per 10 minutes before it has to wait (`0` = off) |
| `SERVIFY_AUTH_FAIL_LIMIT` | `10` | Wrong basic-auth passwords per client and service per 5 minutes before it has to wait (`0` = off) |
| `SERVIFY_HOST_MOUNTS` | | Folders services may mount from the host (comma-separated). Empty = host folders off |
| `SERVIFY_ENVFILE_CHECK_MS` | `30000` | How often linked env files are read |
| `SERVIFY_DNS_CHECK_MS` | `20000` | How often automatic DNS looks for added or removed domains |
| `SERVIFY_AUTH` | `password` | `none` disables the dashboard password (single-user machines only) |
| `SERVIFY_LOG_RETENTION_DAYS` / `SERVIFY_LOG_MAX_LINES` | `7` / `200000` | Runtime log history per service |
| `SERVIFY_LOG_SEARCH_INDEX` | on | `off` drops the search index for logs (saves disk; search scans instead) |
| `SERVIFY_ACCESS_LOG_RETENTION_DAYS` / `SERVIFY_ACCESS_LOG_MAX_ROWS` | `7` / `1000000` | HTTP access log history per service |
| `SERVIFY_RETENTION_PAUSE_MS` | `30` | Pause between the small steps of the hourly log, access-log and metrics cleanups (they run 20 minutes apart, a few hundred rows per step, so the router keeps answering while they run). Raise it on a very slow disk. |
| `SERVIFY_CHECKPOINT_EVERY_MS` | `2000` | How often a background thread copies the database's write-ahead log back into the database file (a SQLite checkpoint). Doing it there means the router never waits for the disk; `0` turns it off and SQLite checkpoints in line again. |
| `SERVIFY_METRICS_RETENTION_DAYS` | `7` | Metrics history |
| `SERVIFY_JOB_MAX_SECONDS` | `3600` | Cron runs are killed after this |
| `SERVIFY_CATCHUP_WINDOW_MINUTES` | half the interval, max. 24 h | Replaces the catch-up window of every schedule (jobs with catch-up on, scheduled backups and test restores): how late a missed start may still run |
| `SERVIFY_CATCHUP_GRACE_SECONDS` | `20` | A catch-up waits this long after Servify starts (services adopted, servers reconnected) |
| `SERVIFY_UPGRADE_GRACE_SECONDS` | `600` | How long the first start after an image change of a service with data may take to become healthy, when its own startup grace is shorter |
| `SERVIFY_AUTO_RESTART` | `1` | Restart hung replicas for services that don't set it themselves (`0` = off by default) |
| `SERVIFY_RESTART_AFTER_SECONDS` | `120` | How long a running replica must keep failing its health check (after its startup grace) before it is restarted, unless the service sets its own |
| `SERVIFY_RESTART_MAX` / `SERVIFY_RESTART_WINDOW_SECONDS` | `3` / `3600` | Automatic restarts of a replica per window before Servify gives up and asks for attention |
| `SERVIFY_RESTART_BACKOFF_SECONDS` | `120` | Backoff: after n automatic restarts, a replica must fail this · 2^(n−1) longer than the threshold before the next one |
| `SERVIFY_RESTART_RESET_SECONDS` | `600` | Healthy this long and the restart count (and "needs attention") starts over |
| `SERVIFY_BACKUP_RESERVE_GB` | 5% of the disk (2–20 GB) | Free space a backup to a folder (a safety backup, or the one a restore takes first) must leave on that folder's disk |
| `SERVIFY_DISK_WARN_PCT` / `SERVIFY_DISK_WARN_GB` | `10` / `10` | Low disk space: warn below the smaller of the two (set one: only that one counts). Instance settings win over these |
| `SERVIFY_DISK_PROTECT_PCT` / `SERVIFY_DISK_PROTECT_GB` | `5` / `3` | Low disk space: protect mode below the smaller of the two — pause logs/metrics/access log, refuse builds, pulls and folder backups |
| `SERVIFY_DISK_AUTO_CLEAN` | `1` | `0`: no automatic clean-up of old built images and expired rows when a disk enters protect mode |
| `SERVIFY_DISK_INTERVAL_MS` / `SERVIFY_DISK_DOCKER_INTERVAL_MS` | `30000` / `60000` | How often the disks are checked; how often Docker's disk is measured when it needs the helper container |
| `SERVIFY_LOG_MEMORY_LINES` | `2000` | Log lines per service kept in memory while log storage is paused |
| `SERVIFY_S3_PART_MB` | `64` | First part size of S3 uploads (min. 5; parts double every 2,000). One part is held in memory per running upload |
| `SERVIFY_MOBILE_MIRROR` | `1` | `0`: don't mirror the Android app from the running version's release, and serve none to phones |
| `DOCKER_HOST` | auto | Docker endpoint |
| `SERVIFY_DOCKER_WAIT_SECONDS` | 1800 as a login service, 0 by hand | How long Servify waits at startup for Docker to answer before it gives up. At boot Docker often comes up after Servify. |

## How it works

```
 browser / agent ──► :7700  Hono API · SSE · MCP ──► ops.ts (one service layer)
                                                       │
                     engine.ts  desired-state reconciler ◄─┤─► deployer.ts  build → start → health → switch → drain
                         │                                 └─► builder.ts   git clone / local dir → detect → BuildKit
                         ▼
                 Docker Engine API (unix socket, labelled servify.*)
                         ▲
 clients ──► :8080  proxy.ts  Host routing · LB · retries · WS ──► replicas on 127.0.0.1:<ephemeral>
             :154xx TCP proxies ───────────────────────────────►
```

- **server/** — Node 22+ running TypeScript natively, `node:sqlite`, Hono, the official MCP SDK. No Docker SDK: a small, explicit Engine API client (`docker.ts`).
- **web/** — React + Vite. The canvas, spring-physics motion engine, charts, and every component are hand-written. Design system "Basalt" lives in `web/src/styles/tokens.css`.

Every container, network and volume Servify creates carries `servify.*` labels, including a per-installation instance id, so multiple installations never interfere and a restart simply re-adopts what's running.
