<p align="center">
  <img src="web/public/favicon.svg" width="72" height="72" alt="" />
</p>

<h1 align="center">Servify</h1>

<p align="center">
  <b>Your own Railway, on your own machine.</b><br/>
  Deploy, scale and watch your services from one live canvas, and let AI agents drive it over MCP.
</p>

<p align="center">
  <a href="https://github.com/m-akcan/servify/releases/latest"><img src="https://img.shields.io/github/v/release/m-akcan/servify?color=d4f04a&label=release" alt="Latest release" /></a>
  <a href="https://github.com/m-akcan/servify/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/m-akcan/servify/ci.yml?branch=master&label=tests" alt="Tests" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/MCP-ready-8a63d2" alt="MCP ready" />
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="https://m-akcan.github.io/servify/docs/"><b>Documentation</b></a> ·
  <a href="docs/features.md"><b>All features</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a>
</p>

<p align="center">
  <img src="docs/images/canvas.gif" alt="The Servify canvas: requests flow from the edge router into a load-balanced web tier and an API, which use Postgres and Redis" width="100%" />
</p>

Servify is a self-hosted platform in the spirit of Railway and Coolify: simpler, **entirely on your machine**, and **as easy for AI agents to use as for people**. No accounts, no cloud, no telemetry.

## What you get

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🚀 Deploy anything</h3>
      A GitHub repo, a Docker image, a folder on your disk, a <code>docker-compose.yml</code> or a one-click template. No Dockerfile? Servify detects Node, Python, Go, Rust, Ruby, PHP and more.
    </td>
    <td width="33%" valign="top">
      <h3>⚖️ Scale with one click</h3>
      Replicas behind a built-in load balancer, autoscaling, zero-downtime deploys with health checks, one-click rollback, and self-healing when a container crashes or hangs.
    </td>
    <td width="33%" valign="top">
      <h3>🤖 Built for agents</h3>
      An MCP server with 50+ tools and scoped API tokens. Ask Claude to deploy, scale, read logs or debug a failing service; everything it does is attributed to its token.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>📈 See everything</h3>
      A live traffic board, metrics and searchable logs kept for 7 days, an access log without IP addresses, plus traffic, uptime and resource alerts to Slack, Discord, Telegram, ntfy or email.
    </td>
    <td valign="top">
      <h3>💾 Backups built in</h3>
      Consistent dumps for Postgres, MySQL and MongoDB, volume archives for everything else, to disk or any S3 bucket. Restores take a safety backup first, and Servify backs itself up too.
    </td>
    <td valign="top">
      <h3>🔒 Yours, and private</h3>
      Runs on your laptop or home server, SQLite in <code>~/.servify</code>, secrets encrypted at rest, automatic HTTPS for your domains. Add more servers, and Servify updates itself with signed releases.
    </td>
  </tr>
</table>

## A look around

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/service.webp" alt="A service panel with request, latency, CPU and memory figures, the replica stepper and load-balancing strategy" />
      <p align="center"><b>Replicas and load balancing.</b> Turn the stepper, pick a strategy, fire test traffic and watch it spread.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/traffic.webp" alt="The traffic board: the router connected to four projects by strings of moving requests, next to a live request feed" />
      <p align="center"><b>Traffic board.</b> Every request through the router, live, per project, with people and bots told apart.</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <img src="docs/images/metrics.webp" alt="Metrics charts for requests, latency, CPU and memory over the last 15 minutes" />
      <p align="center"><b>Metrics and alerts.</b> Sampled every second, kept for a week, with alerts when a service misbehaves.</p>
    </td>
    <td valign="top">
      <img src="docs/images/agents.webp" alt="The Agents page with the MCP endpoint, a Claude Code setup command and the list of tools agents get" />
      <p align="center"><b>Agents and API.</b> Connect Claude Code with one command, then just ask.</p>
    </td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/canvas-light.webp" alt="The same canvas in the light theme" width="80%" /><br/>
  <sub>Light theme included.</sub>
</p>

## Quick start

You need **Node.js 22.18+** and a running **Docker** (Docker Desktop, OrbStack, Colima, Rancher Desktop or plain dockerd).

```bash
git clone https://github.com/m-akcan/servify.git && cd servify
pnpm install
pnpm build
pnpm start
```

Open **http://localhost:7700**, choose an owner password and hit **Try the demo**: a load-balanced web tier, an API built from a local folder, Redis and Postgres, running in about a minute. Apps are served at `http://<service>.<project>.localhost:8080`, with nothing to configure.

From there:

- **Deploy from your terminal:** `servify up` in any project folder builds and deploys it.
- **Connect an agent:** create a token under **Agents** and add the MCP server to Claude Code with the command shown there.
- **Run it for real:** `servify service install` starts Servify at login or boot. See [Getting started](docs/getting-started.md) for servers, HTTPS and running Servify in Docker.

## Documentation

| | |
|---|---|
| **[Getting started](docs/getting-started.md)** | Install, first deploy, the command line and the canvas |
| **[Features](docs/features.md)** | Everything Servify does, in detail |
| **[Deploying](docs/deploying.md)** | Git, images, pushes, previews, Compose, variables, volumes and databases |
| **[Domains and routing](docs/networking.md)** | HTTPS, custom domains, automatic DNS, ports, redirects and access control |
| **[Monitoring and alerts](docs/monitoring.md)** | Notifications, traffic alerts, uptime checks, status pages and log search |
| **[Backups and restore](docs/backups.md)** | Service backups, safety backups and backing up Servify itself |
| **[Servers and migration](docs/servers.md)** | More servers, signing in from the internet, bringing existing containers in |
| **[Team members and agents](docs/team-and-agents.md)** | Team members, API tokens, the REST API and MCP |
| **[Android app](docs/android.md)** | The phone app, its updates and push alerts |
| **[Updating](docs/updating.md)** | Updates, rolling back and signed releases |
| **[Security](docs/security.md)** | Container hardening and how Servify protects itself |
| **[Configuration](docs/configuration.md)** | Every setting and environment variable |
| **[Development](docs/development.md)** | Working on Servify itself |
| **[Troubleshooting](docs/troubleshooting.md)** | What to do when something doesn't work |

The documentation is also a website: **https://m-akcan.github.io/servify/docs/**. Report security problems as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
