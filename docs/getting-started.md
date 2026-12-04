# Getting started

Install Servify, deploy a first service, the command line and the canvas.

## Quick start

Requirements: **Node.js 22.18+** and a running **Docker** (Docker Desktop, OrbStack, Colima, Rancher Desktop or plain dockerd). Servify finds the socket via `DOCKER_HOST`, your current `docker context`, or the usual paths.

```bash
git clone <this repo> servify && cd servify
pnpm install
pnpm build
pnpm start
```

Open **http://localhost:7700**, choose an owner password, and hit **Try the demo** for a ready-made stack (load-balanced web tier, an API built from a local folder, Redis and Postgres) — or create a project and deploy your own. Apps are served at
`http://<service>.<project>.localhost:8080` — `*.localhost` resolves to your machine in every modern browser and in curl, so there's nothing to configure.

### The command line

From any machine that can reach your Servify (needs Node 22.18+ and this repository, or `npm i -g ./server`):

```bash
servify login http://your-server:7700   # asks for an API token (Agents → API tokens)
cd my-app
servify up --project shop --service web  # creates the service on first use, uploads, builds, deploys
servify logs -f
servify run -- npm run migrate           # a local command with the service's variables
servify deploy --tag 1.4.2               # an image service: switch to that tag of its image and deploy
```

The everyday commands (each acts on the folder's linked service, or `--project`/`--service`):

```bash
servify variables                        # names, values masked (--reveal shows them; read-only tokens still see secrets masked)
servify variables get DATABASE_URL       # just the value, for scripts
servify variables set LOG_LEVEL=debug FEATURE_X=on --deploy   # --deploy redeploys now; otherwise it says a redeploy is needed
servify variables set STRIPE_KEY < key.txt                    # a name alone reads its value from stdin (a hidden prompt on a terminal)
servify variables set --from-file .env.production             # a .env file (or - for stdin): no secrets in your shell history
servify variables unset FEATURE_X
servify vars set --shared REGION=eu-1    # the project's shared variables (${{shared.REGION}}); vars = variables
servify backup                           # back up now and wait (--destination, --no-wait)
servify backup list                      # id, size, sha256 (short), test result
servify backup test bak_…                # restore it into a scratch copy, without touching the service
servify backup download bak_… -o db.sql.gz   # streams it and checks its sha256 (a mismatch exits 1, nothing kept)
servify restore bak_…                    # asks first (--yes in scripts), shows each step, exits 1 if it fails
servify rollback                         # back to the previous live image (or `rollback dep_…`; `servify deployments` lists them)
servify restart --skip-safety-backup     # rollback and restart take --skip-safety-backup too, like deploy
servify exec -- sh -c 'echo "$HOSTNAME"' # arguments reach the container as they are; the exit code is passed on
```

`servify help <command>` (or `servify <command> --help`) shows every option. `exec` passes several words as the argv itself (`POST /api/services/:id/exec` takes `{"command": ["sh", "-c", "…"]}` as well as a string); a single argument with shell syntax in it, like `servify exec 'ls | wc -l'`, still runs through `/bin/sh -c`. Variables with SECRET, PASSWORD, TOKEN or KEY in a new name are marked secret (masked for read-only and deploy tokens); `--secret` marks any.

`up` refuses to replace a service's image, git or folder source unless you confirm (or pass `--replace`). It honours `.gitignore` in a git repository (and always skips `.git` and `node_modules`); Docker still applies `.dockerignore` during the build. Links are remembered per folder; `SERVIFY_URL`, `SERVIFY_TOKEN`, `SERVIFY_PROJECT` and `SERVIFY_SERVICE` override everything for CI. Note that `run` gets the variables as the service sees them, so private hostnames like `postgres` only resolve inside Servify.

### Run it in Docker instead

```bash
docker compose up -d --build
```

The container mounts the Docker socket and runs your services as sibling containers. Ports are published on `127.0.0.1` only. (Local-folder sources must be paths visible inside the container — mount them if you need them. TCP proxy ports also need publishing.)

## The canvas

The dashboard is a hand-built infinite canvas (no diagram library):

| Gesture | Action |
| --- | --- |
| Drag empty space / two-finger scroll | Pan (with momentum) |
| Pinch / ⌘ + scroll | Zoom at the cursor |
| Drag a service | Move it (snaps to the grid, saved) |
| Double-click empty space / <kbd>N</kbd> | New service here |
| Right-click | Context menu |
| <kbd>F</kbd> · <kbd>0</kbd> · <kbd>+</kbd>/<kbd>−</kbd> | Fit · 100% · zoom |
| <kbd>Tab</kbd> / <kbd>⇧Tab</kbd> | Cycle through services |
| <kbd>⇧</kbd> + drag / <kbd>⇧</kbd> + click | Multi-select, then drag to move together |
| Drag a node's ⊕ port onto another | Connect: add a variable reference |
| Double-click a service | Focus and open it |
| <kbd>⌘Z</kbd> | Undo a move |
| <kbd>?</kbd> | All shortcuts |
| <kbd>⌘K</kbd> | Command palette |
| <kbd>/</kbd> | Search all logs |
| <kbd>Esc</kbd> · <kbd>⌫</kbd> | Close panel · delete selected service |

The **Edge** node is the built-in router. Glowing particles flow from it into each service at a rate driven by real requests per second; each replica's LED pip brightens with the share of traffic it receives. Dashed edges are variable references between services. Stacked cards behind a node show its replicas.

### The map: every project at once

**Map** in the top bar puts all your projects on one canvas, with the same gestures (pan, pinch or ⌘ + scroll to zoom, <kbd>F</kbd> to show everything, <kbd>0</kbd> · <kbd>+</kbd>/<kbd>−</kbd>).

![The map: the Edge router on the left, its lines running along the gaps between rows of project blocks, with requests flowing into the busy ones](images/map.webp)

- **Zoomed out**, each project is one block: its name, how many services are running, the live requests per second and a dot per service in its status colour (a red or amber border when something is failing or degraded).
- **Zoom in** on a project (or click it) and the block opens into its services, laid out exactly as on the project's own canvas, with their live cards, replicas and dependency edges. Services can't be moved or connected here; do that on the project canvas (the ↗ button on each block, or *Open project canvas* in a service's menu).
- **Requests** flow from the Edge router to every project that is reachable from outside, along the gaps between the rows so lines never cross another project, and on into each public service once a project is open. It is the same live traffic as the Traffic board and the project canvas.
- **Click a service** to open its usual panel (logs, metrics, deployments, variables…) right on the map; <kbd>Esc</kbd> or a click on empty space closes it.

## Start at login

**Settings → General → Start Servify at login.** Servify then starts in the background when you log in (a launchd agent on macOS, a systemd user service on Linux) and restarts if it crashes. Turning it on while Servify is running takes effect at your next login; turning it off never stops the running Servify. Logs go to `~/.servify/logs/servify.log` (kept to about 20 MB; the older part moves to `servify.log.1`). The same from a terminal:

```bash
pnpm service install     # starts it now if Servify isn't running, otherwise from the next login
pnpm service status
pnpm service uninstall   # also stops it
pnpm service print       # show the file without installing anything
```

The login service runs with the `SERVIFY_*` and `DOCKER_HOST` settings Servify had when you turned it on. Each data directory gets its own agent, and only one Servify runs per data directory: a second copy exits right away. On Linux, `sudo loginctl enable-linger $USER` makes it start at boot without logging in.
