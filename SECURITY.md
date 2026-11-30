# Security

## Reporting a vulnerability

Please report it privately: on GitHub, **Security → Report a vulnerability** in this repository. Don't open a public issue for it.

Say what's affected (version, setup), how to reproduce it, and what an attacker gains. A proof of concept helps but isn't required. You'll get an answer within a few days. Servify is maintained by one person, so that's a best effort, not a contract. Once a fix is released, the advisory is published with credit to you unless you'd rather stay unnamed.

## Supported versions

Fixes go into the newest release. Every install updates itself to it through signed releases (Settings → General → Updates). Until 1.0 only the newest release is supported; from 1.0 on, the newest 1.x.

## What counts

In scope: the Servify server and its router, the dashboard, the API and MCP endpoint, the `servify` CLI, the agent on added servers, the update and release-signing path, and the Android app.

Not a vulnerability in Servify:
- something only the owner can do: the owner controls the machine by design (host folders, extra capabilities, published ports and builds from local folders are owner-only for this reason);
- an instance run with `SERVIFY_AUTH=none` (no sign-in, on purpose);
- weaknesses in the apps you run on Servify, in Docker or in the operating system.

## How Servify is protected

What the design relies on, so you can judge a report against it (details in the [README](README.md)):

- **Who may do what.** The owner signs in with a password (scrypt) or a passkey. API tokens and team members act with a scope: read, deploy or write, optionally limited to some projects. Nothing below the owner can reach host folders, extra Linux capabilities, published ports, local-path builds, servers, tokens, members or instance settings. Every route and MCP tool is classified in one table (`server/src/policy.ts`). The test suite checks every route against every scope.
- **Sessions.** Cookies are HttpOnly and SameSite=Strict, and Secure over HTTPS. Writes must come from the dashboard's own origin. The dashboard can't be framed by another site. Sign-in attempts are throttled per address and slowed down globally.
- **Secrets at rest.** Variables, tokens for git and registries, and credentials in settings are sealed with AES-256-GCM under the master key (`master.key` in the data folder, 0600, or `SERVIFY_MASTER_KEY`). API tokens and session ids are stored as hashes only.
- **Releases.** Every release's manifest is signed with an Ed25519 key that never touches GitHub, and the public key is pinned in the source. An update is refused unless the signature, version and package hash all match. The release workflow builds and tests the package, and the maintainer's machine rebuilds it and compares the contents before signing.
- **Added servers.** The agent dials out over TLS, pins Servify's certificate fingerprint before it sends its token, and only ever opens streams to its own Docker socket.
- **The router.** It never trusts `X-Forwarded-*` headers except from `SERVIFY_TRUSTED_PROXIES`: a visitor's own `X-Forwarded-For` is replaced by their real address before it reaches the app. It strips its internal headers from requests. Webhooks are checked by HMAC in constant time and rate-limited.
- **Supply chain.** Dependencies are pinned by the lockfile (CI installs with `--frozen-lockfile`). A release isn't drafted while `pnpm audit` reports a high or critical advisory in the production dependencies.

## Hardening your install

- Keep the dashboard off the open internet if you can: `SERVIFY_HOST` stays at its default `127.0.0.1` unless you change it, so reach it through a VPN or your own proxy. If it must be public (a dashboard domain), use a passkey and set the password policy to *private networks only*.
- Back up `master.key` somewhere else. Without it the secrets in a backup can't be read, and with it they can, so guard it like a password.
- Give agents and CI the smallest token that works: read or deploy, limited to their project.
- Set `SERVIFY_TRUSTED_PROXIES` to exactly the proxies in front of Servify, and nothing broader.
