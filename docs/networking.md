# Domains and routing

HTTPS, custom domains, automatic DNS, ports, external routes, redirects, access control and maintenance pages.

## HTTPS and custom domains

Add a domain to an HTTP service (Settings → Networking), point its DNS at this machine, and turn on **Settings → HTTPS**. Servify answers the HTTP-01 challenge on its router, stores the certificate (private key encrypted), renews it 30 days before expiry and redirects HTTP to HTTPS. Before asking the CA it checks that the domain really reaches this Servify, over IPv4 and IPv6 separately: Let's Encrypt tries a domain's IPv6 address (AAAA record) first, so an AAAA record that points at another machine (often the home router itself, when only IPv4 port 80 is forwarded) fails every attempt, and the error says so. Failures back off (5 min → 24 h) so you never hit Let's Encrypt rate limits, and the same failure is alerted once, not on every retry.

For public certificates the router must be reachable on ports 80 and 443:

```bash
SERVIFY_PROXY_HOST=0.0.0.0 SERVIFY_PROXY_PORT=80 SERVIFY_HTTPS_PORT=443 pnpm start
```

(macOS lets non-root processes bind those ports; on Linux grant `CAP_NET_BIND_SERVICE` or forward the ports.) Set `SERVIFY_BASE_DOMAIN` to a wildcard domain (`*.apps.example.com → this machine`) and every generated hostname gets a certificate too. Staging and custom ACME CAs (ZeroSSL, step-ca…) are one switch away.

Everything else — `*.localhost` — is served over HTTPS on `:8443` with certificates from a private Servify CA. Download it in Settings → HTTPS and trust it once for a green lock. Settings → HTTPS also shows the CA's SHA-256 fingerprint (`GET /api/certs/local-ca` returns `{ pem, fingerprint256 }`); the Android app shows the same value before it pins the CA, so you can compare the two. Clients that connect by IP address send no server name: they get a local-CA certificate that names `localhost`, `127.0.0.1`, `::1` and the machine's own private LAN and VPN addresses at startup (RFC 1918, 100.64.0.0/10, IPv6 ULA; never public addresses or Docker bridges). Anyone who connects by IP can read that list.

### The dashboard on its own domain

**Settings → HTTPS → Dashboard domain** (owner only) makes the router serve the dashboard, `/api` and `/mcp` for one host name over HTTPS — for example `servify.home.arpa` for the phone app. Names ending in `.lan`, `.local`, `.home.arpa`, `.internal` or `.localhost` (or an IPv4 address of the machine) use the local CA; a public domain gets a Let's Encrypt certificate like any custom domain when automatic HTTPS is on. Plain HTTP for that host is redirected to HTTPS, the name is allowed by the host check automatically (no `SERVIFY_ALLOWED_HOSTS` needed), and cookies, the Origin check, server-sent events, MCP and Bearer tokens work as on the dashboard port.

Setting a domain never puts the dashboard on the internet by accident: it starts **private networks only** (the same preset as below), and the owner can change the list. Behind a reverse proxy that isn't in `SERVIFY_TRUSTED_PROXIES`, requests for the dashboard domain that carry `X-Forwarded-For` are refused (every visitor would look like the proxy) and Settings → HTTPS says so. It can't be set while `SERVIFY_AUTH=none`. The router must listen where your devices can reach it (`SERVIFY_PROXY_HOST=0.0.0.0`).

## Automatic DNS (Cloudflare)

Servify can create the DNS records for the domains it routes, in Cloudflare: services' domains, status pages' domains and the dashboard domain. Turn it on under **Settings → DNS** with an API token (My Profile → API Tokens, with **Zone → Read** and **DNS → Edit**, limited to the zones Servify should manage). The token is checked before it is kept, stored encrypted and never shown again.

- **Where records point:** *this machine's public IP* (Servify asks Cloudflare which address it comes from, and moves its records along when that changes, like dynamic DNS for a home connection), a fixed IP (A or AAAA), or a host name (CNAME), for when Servify is reached through another machine. Proxying through Cloudflare (orange cloud) is off by default, so certificates and plain TCP reach Servify directly; with it on, set Cloudflare's SSL mode to *Full*.
- **Which records:** for each routed name in a zone the token can see, Servify makes an A/AAAA/CNAME record and marks it as its own in the record's comment (`servify:<instance>`). Its own records follow the target, and are deleted once nothing routes the name (a removed domain, a deleted service or project). Names in no visible zone aren't managed (shown as such).
- **Records made outside Servify are never changed or deleted** (unless you take them over). One that already points here counts as fine. One that points elsewhere shows as a conflict on the domain (a red DNS tag) and in Settings → DNS, and the `dns.problem` notification says so.
- **Take over:** records made outside Servify that already point here don't follow the target on their own, so a new home IP would leave them behind. **Take over** (Settings → DNS → Records) makes them Servify's: the mark goes in front of the record's comment (the old comment is kept after it) and nothing else changes. From then on they follow the target and are deleted once nothing routes the name, like Servify's own; each keeps its own proxy setting. Only a name with exactly one A/AAAA/CNAME record that points at the current target is taken over.
- **When:** within about 20 s of a domain being added or removed, every 10 minutes (to follow the IP and retry), and on **Sync now**. Turning it off leaves the records as they are.
- `*.<SERVIFY_BASE_DOMAIN>` (the automatic `service.project` names) is not created: add a wildcard record yourself if you want those public.

API (owner only): `GET /api/settings/dns` (settings with the token masked, `status` with per-name `state`: created, updated, ok, matches, conflict, outside, error, pending), `PUT /api/settings/dns {"enabled": true, "token": "…", "target": {"type": "auto"} | {"type": "ip", "value": "203.0.113.10"} | {"type": "cname", "value": "edge.example.net"}, "proxied": false}`, `POST /api/settings/dns/sync`, `POST /api/settings/dns/take-over {"hosts": ["app.example.com"]}` (hosts optional: default every routed name; answers `taken` and `skipped` with the reason). Each service's `domainInfo` has the name's `dns` state.

## Published ports

Some things aren't HTTP and don't fit the TCP proxy: game servers, voice chat (UDP), anything that wants a fixed port. **Published ports** in a service's settings open a container port straight on the server (`0.0.0.0:25565 → 25565`, TCP or UDP). Owner only. A service with published ports runs as one replica and is redeployed stop-first (two containers can't hold one port). Servify refuses ports another service publishes, its own ports, and ports already busy on this machine. Anyone who can reach the server can reach them — check your firewall. Environment copies never get them.

**Deploy without downtime.** A service that publishes ports normally runs one replica, and each deploy stops the old container before the new one can take the port, so the port is closed for a few seconds. Turn on **Deploy without downtime** under Published ports (`portHandoff: true` in the API and MCP `update_service`) and a small keeper container (`svf-ports-<project>-<service>`, the stock `node:22-alpine` image with all capabilities dropped and a read-only filesystem) holds the TCP ports instead. It forwards each new connection to the service's name on the project network. Deploys then start the new version next to the old one: during the overlap connections reach either, then only the new one, and the port never closes. More than one replica works too, and connections spread across them. The switch itself is a pending change: the first deploy after turning it on (or off) stops the old version once, because the port has to move between the container and the keeper. The trade-off: the app sees connections coming from the keeper, not from the client's own address. That's fine behind a router or proxy that passes `X-Forwarded-For`, but not for an app that has to know the client's IP. UDP ports aren't handed off; while a service has any, its deploys still stop the old version first. Read-only mounts, including a service's own volume mounted read-only, no longer force one replica or a stop-first deploy either; writable volumes still do.

## External routes

**New → Another machine** routes a domain (with automatic HTTPS) or a TCP proxy port to an address Servify doesn't run — a NAS, a VM, another box on your network (`http://192.168.1.20:8080`). Nothing is deployed: Servify health-checks the address, shows it on the canvas, alerts when it stops answering and serves "unavailable" meanwhile. The original `Host` header and WebSockets pass through. A TCP route can also **forward UDP** on the same proxy port (game servers, voice chat). Owner only (the router can reach whatever this machine can); plain HTTP targets only, since Servify terminates HTTPS.

## Redirects

**New → Redirect** makes a service whose domains only redirect — an old name to the new one, a bare domain to `www`. It keeps the path by default (`/blog?page=2` lands on the same path), answers `308` (permanent; `301`, `307` and `302` are available), gets HTTPS like any domain, and runs nothing.

## Access control

A service's **Settings → Access control** (and `update_service` / `PATCH /api/services/:id` with `access`) decides who may reach it through the router. Everything except hidden-file blocking is off for existing and new services.

- **Who can connect:** an allowlist of IP addresses and CIDRs, IPv4 or IPv6 (`192.168.1.0/24`, `2001:db8::/32`). The **private networks only** preset (`"private"`) admits RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), loopback, link-local, IPv6 ULA (`fc00::/7`) and CGNAT `100.64.0.0/10` (Tailscale) — for LAN- or VPN-only apps. A denylist is checked first. Refused visitors get a small 403 page.
- **Password protection:** HTTP basic auth (401 with `WWW-Authenticate`). The password is stored scrypt-hashed and sealed, apart from the service record; the API only ever shows a mask. Optional exempt path prefixes (e.g. `/api/webhooks`) skip it. Wrong passwords are limited per client and service (10 per 5 minutes, then 429).
- **Rate limit:** requests per client address per window (a token bucket: bursts up to the limit, refilled evenly), 429 with `Retry-After` beyond it.
- **Block hidden files** (on by default, HTTP services): vulnerability scanners try `/.env`, `/.git/config`, `/.aws/credentials`, `/backup.sql` and similar addresses thousands of times a day. The router answers every path with a hidden file or folder in it (a segment starting with `.`, also nested like `/app/.env`, also percent-encoded) and every editor or backup leftover (`*.sql`, `*.bak`, `*.old`, `*.orig`, `*.save`, `*.swp`, `*~`) with a 404 itself, so the request never reaches the app or wakes a sleeping service. `/.well-known/` always passes (certificates, CalDAV/CardDAV, security.txt). If an app really serves such files, turn the switch off (`serveHiddenFiles: true`).

Rules apply immediately on every path through the router: HTTP, HTTPS, WebSocket upgrades, external routes and redirects. ACME HTTP-01 requests (`/.well-known/acme-challenge/`) always pass. On a TCP proxy port and a UDP relay only the IP lists apply, when a connection opens (or per new UDP client); basic auth and rate limits can't — the service settings warn when an HTTP service with a password also has a TCP proxy port. **Published ports** bypass the router entirely, so none of this applies to them: use a firewall. Health checks go straight to replicas and Servify's load test carries an internal key, so neither is blocked. Environment copies, previews, duplicates and imported specs keep the rules (an export without secrets carries no password hash: the copy stays locked until you set one).

Deploy hooks and git webhooks (`/_servify/hooks/…` on the router and `/api/hooks/…` on the dashboard port) are rate-limited by default: 120 requests per minute per client, and after 20 failed ones (bad token or signature) in 10 minutes that client waits.

Every limit and list goes by the client address the access log uses — see the next section. Behind a reverse proxy that isn't trusted, every visitor looks like the proxy: an allowlist admits or blocks everyone at once and a rate limit throttles all visitors as one. When a private address that isn't in `SERVIFY_TRUSTED_PROXIES` sends `X-Forwarded-For` to a service with address rules, the service settings (and `accessWarnings` in the API) say so.

## Maintenance page

For planned work or a long migration, a service can show a "we'll be right back" page on its URL and domains instead of the app (**Settings → Maintenance**, or `PATCH /api/services/:id {"maintenance": {...}}`). It takes effect at once, with no deploy.

- **Page:** a title and a message of your own (plain text), and "back around …" in the visitor's own clock when an end time is set. It answers HTTP 503 with `Retry-After` (the time left, or 5 minutes) and `noindex`, so search engines and clients come back later rather than forgetting the site. WebSocket upgrades get a 503 too.
- **Window:** `startsAt` puts the page up by itself (planned work) and `until` takes it down by itself. Without them it stays until you switch it off.
- **Still reach the app:** addresses or CIDRs (`private` = your own network) skip the page, so you can check the app before taking it down. Access rules still apply first.
- **During deploys:** optionally show this page instead of Servify's "starting" page while a deploy has the service down (services that stop the old version first: volumes, published ports).
- Servify's own uptime checks, certificate checks and the git/deploy hooks pass through. Planned maintenance doesn't count towards error-spike alerts.

`maintenance`: `{"on": true, "title": "…", "message": "…", "startsAt": <ms or ISO>, "until": <ms or ISO>, "allow": ["private"], "duringDeploys": false}`; `null` removes it. Services show `maintenanceActive`. Agents can switch it with `update_service`.

## Behind another proxy

When something else terminates HTTPS in front of Servify (Nginx Proxy Manager, a cloud load balancer, a tunnel), set `SERVIFY_TRUSTED_PROXIES` to its address or network (e.g. `172.28.0.0/16`, IPv4 or IPv6): requests from there keep their `X-Forwarded-Proto: https`, so apps build `https://` links and sign-in callbacks. From anywhere else the header is replaced with what Servify actually saw. The visitor's address is read from `X-Forwarded-For` the same way — only from trusted proxies, nearest untrusted hop first, never from anyone else — for the access log (hashed into the visitor key, never stored), access control and rate limits. Apps get the same: a trusted proxy's `X-Forwarded-For` chain with its address appended, and from anyone else only the visitor's real address (a made-up `X-Forwarded-For` from a visitor is replaced, so an app reading the first entry can't be fooled). Without it, every visitor behind that proxy shares the proxy's address; the dashboard warns when it sees this. The router has no overall request deadline, so long uploads and downloads finish.
