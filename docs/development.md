# Development

Working on Servify itself: tests and the release process.

## Development

```bash
pnpm dev                     # API on :7700 (watch) + Vite on :5173
pnpm typecheck
node scripts/ci-acceptance.mjs api    # a group of end-to-end suites against a fresh instance (--list shows the groups)
node scripts/acceptance.mjs           # end-to-end test against a running instance (real Docker)
node scripts/acceptance-features.mjs  # HTTPS, webhooks, notifications, backups, history, compose, environments
node web/scripts/gen-brand-icons.mjs  # refresh the service logos (simple-icons, CC0)
pnpm build && node scripts/release.mjs  # the release package (dist/servify-v<version>.tar.gz + .sha256)
```

`scripts/acceptance-hosting.mjs` checks host folders, read-only shares, adopted volumes, published TCP/UDP ports, external routes, the Compose import that uses them, the owner-only gates and that restores and deletes never touch data a service doesn't own (see its header).

`scripts/acceptance-servers.mjs` starts a second Docker daemon (docker-in-docker), joins it with the real agent command and checks deploys, routing, builds, exec, backups, an agent outage, moves and a PostgreSQL cluster on it (see its header for the instance settings it needs).

The acceptance script deploys, load-balances, scales, redeploys under load (asserting zero failed requests), kills replicas, checks the TCP proxy and variable references, then cleans up. Set `SERVIFY_TOKEN` when auth is on. The feature suite needs owner access (`SERVIFY_COOKIE` or `SERVIFY_AUTH=none`); `SERVIFY_DATA_DIR` adds the "no plaintext secrets on disk" check. Both default to `http://localhost:7700` — point `SERVIFY_URL` at a test instance.

Every push and pull request runs all groups of `scripts/ci-acceptance.mjs` on GitHub (the `upgrade` group needs `pnpm build` first: it packages this checkout) (`.github/workflows/acceptance.yml`, one job per group), and so does every version tag: a release's draft is only made when they all pass. Each run starts its own Servify with a fresh data folder and the settings its suites need, and fails on any failed check, a suite that reports no checks, or containers and volumes left behind.
