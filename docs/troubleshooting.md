# Troubleshooting

What to check when something doesn't work, starting with where Servify tells you what happened.

## Where to look first

- **The dashboard.** A failed deploy says why on the deployment, and a crashed service shows its last log lines. The activity log has every change, by whom, with the reason for anything that failed.
- **Servify's own output.** When it runs in the background (Start at login: launchd on macOS, systemd on Linux), it writes to `~/.servify/logs/servify.log`. `servify service status` says whether it's running. Started by hand, the output is in that terminal.
- **Notifications.** Failed deploys, services going down, failing jobs and backups, certificate problems and updates are sent to every channel under Settings → Notifications. If you set none up, they're still in the activity log.

## Servify doesn't start

**Docker can't be reached.** Servify finds Docker through `DOCKER_HOST`, then your current `docker context`, then the usual socket paths. Check that `docker ps` works for the same user Servify runs as. Docker Desktop, OrbStack and Colima each have to be running. Started as a login service, Servify waits for Docker for up to 30 minutes and logs `Waiting for Docker…` once, so after a reboot it starts as soon as Docker answers (`SERVIFY_DOCKER_WAIT_SECONDS`).

**Another Servify is already running on this data folder.** Only one Servify uses a data folder at a time, so a second start refuses. Stop the other one (`servify service uninstall` if it was started at login, or end the process), or give the second one its own `SERVIFY_DATA_DIR`.

**A port is taken.** The dashboard uses `SERVIFY_PORT` (7700). The router uses `SERVIFY_PROXY_PORT` (8080; it moves to the next free port if that one's busy) and `SERVIFY_HTTPS_PORT`. Set them to free ports, or stop what holds them.

**"cannot decrypt stored secrets with the current master key".** The secrets in the database were sealed with a different master key from the one Servify found (`master.key` in the data folder, or `SERVIFY_MASTER_KEY`). Put the original key back. Without it the stored secrets can't be read. Servify stops instead of starting with secrets it can't open.

**"The data … was changed by Servify X in a way Servify Y can't read safely" (exit code 78).** You're starting an older Servify on data a newer one has changed. Start the newer version again, or put back the database copy the message names. See [Rolling back](updating.md#rolling-back-and-which-versions-read-your-data). Nothing was changed.

## You can't sign in

- **Forgot the password, or locked out:** on the Servify machine, run `servify auth reset`. It sets a new owner password, allows password sign-in everywhere again and ends every session (`--keep-password`, `--remove-passkeys`, `--sign-out-devices` change what it does). A lock-out after failed attempts lasts at most 15 minutes, and restarting Servify ends it at once.
- **The password is refused from outside:** the password policy is *private networks only* and you're coming from the internet. Use a passkey, or connect through your VPN or home network. Behind a reverse proxy, set `SERVIFY_TRUSTED_PROXIES` so Servify sees your real address. See [Signing in from the internet](servers.md#signing-in-from-the-internet-passkeys-password-policy-throttling).
- **A passkey isn't offered:** passkeys are tied to the name you open the dashboard by (`localhost`, or the dashboard domain over HTTPS). They don't work on an IP address or plain HTTP.
- **A team member can't sign in:** they need the "Sign in as a team member" switch on the sign-in page. A disabled member, or one whose password you reset, has to use the new one.

## A site doesn't load

1. **Is the service running?** Its card shows the state. If it crashed, its logs say why. A service that starts but fails its health check is taken out of the load balancer: check that the app listens on the port set under Settings → Networking (Servify shows the port it detected).
2. **The automatic name** (`<service>.<project>.localhost:8080`) works in browsers and curl on the Servify machine. Other machines need a custom domain or the published port.
3. **A custom domain** needs a DNS record pointing at this machine. With [automatic DNS](networking.md#automatic-dns-cloudflare), the domain's DNS tag says what Servify did (created, conflict, not managed). Without it, check the record yourself (`dig +short your.domain`).
4. **HTTPS:** Let's Encrypt has to reach the domain on port 80 from the internet. Until the certificate is issued it stays *pending*, and Servify retries with a backoff. Behind a router, forward ports 80 and 443 to this machine.
5. **Access control, maintenance, sleep:** an IP list, basic auth or a rate limit can refuse visitors (403, 401, 429). A maintenance page answers 503 on purpose. A sleeping service wakes on the first request or connection, which takes about a second. If a database never sleeps, something keeps a connection open (an app's connection pool counts); the activity log says what woke a service.

## A deploy fails

- **"pull failed: unauthorized" / "not found":** a private image needs a login under Settings → Registry logins, and the image name and tag must exist. The running version stays. To deploy the copy already on the server while the registry is down, use **Deploy cached image** on the failed deployment.
- **The build fails:** the build log on the deployment has the compiler's or package manager's error. A failed build never replaces what's running.
- **It starts, then fails its health check:** see *A site doesn't load*, step 1. A service with data gets up to 10 minutes on the first start of a new image, for migrations (`SERVIFY_UPGRADE_GRACE_SECONDS`).
- **"Low disk space" (507):** Servify refuses builds, pulls and backups to the data disk while free space is below the protection line, so it doesn't fill the disk completely. Free space, or lower the line. See [Low disk space](monitoring.md#low-disk-space).
- **The pre-deploy command failed:** its output is on the deployment, and the old version keeps running.

## Updates

- **"turn on Start at login first":** an update restarts Servify, so something has to start it again. Turn it on under Settings → General. An install from a git checkout updates with `git pull && pnpm build` instead, and the Docker image by pulling it again.
- **The update went back to the old version:** the new one didn't start properly three times, so Servify put the previous folder and the database copy back. The notification says why, and the new version's folder is kept next to the install as `.failed`.

## Backups and restores

- **The S3 destination test fails:** check the endpoint, the bucket name, the region and the keys. MinIO and some others need *path-style* addressing.
- **A restore is refused for lack of space:** a restore needs room for a safety backup and the restored data. Free space or restore from a smaller backup.
- **Restoring Servify itself on a new machine** needs the recovery key and the backup file (or bucket). See [Backing up Servify itself](backups.md#backing-up-servify-itself).

## Added servers

- **A server stays offline:** the agent dials out to this machine on `SERVIFY_AGENT_PORT` (7701). That port has to be reachable from the server, so check firewalls and port forwarding. The agent's logs (`docker logs servify-agent` on the server) say what failed.
- **"certificate fingerprint mismatch":** this machine's agent certificate changed (a new data folder, or a different Servify on that address). Copy the join command again from Servers and run it on the server.
- **A host folder is refused:** folders on an added server must be under its allowed host folders (Servers → the server → Host folders…). On this machine, they must be under `SERVIFY_HOST_MOUNTS`.

## Still stuck

Open an issue on GitHub with what you did, what you expected, what happened, and the relevant lines from the deployment or `~/.servify/logs/servify.log`. Leave out tokens, passwords and addresses. For a security problem, follow [SECURITY.md](../SECURITY.md) instead.
