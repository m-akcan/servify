# Updating

Updates, rolling back, signed releases, and what 1.x keeps compatible.

## Updating Servify

**Settings → General → Updates.** Servify looks for a new release a minute after it starts and then every 6 hours (only the small signed manifest is read; nothing is downloaded or installed until you say so). A newer release shows up as a **popup in the dashboard** with what's new, **Later** (asks again a day later, or for the next version) and **Update now**, and is announced once through notification channels that get *Servify updates* and to phones with push alerts. Turn the background check off with the switch on that card (or `SERVIFY_UPDATE_CHECK=0`); **Check for updates** asks right away. (The phone app mirror does ask the release feed for the release of the running version, daily, see [App updates from your own Servify](android.md#app-updates-from-your-own-servify); `SERVIFY_MOBILE_MIRROR=0` turns that off.) **Update and restart** then:

1. downloads the release's signed manifest and checks its signature, then downloads the package and checks its size and SHA-256 against the manifest, before anything is unpacked (see *Signed releases* below);
2. unpacks it next to the install folder (`<install>.next`) and runs the new version's self-test (`servify selftest`);
3. saves a copy of the database in `~/.servify/updates/`: everything except container logs, the access log and metrics, which are most of the file on a busy install and which a rollback can do without (since 0.8.12; before, the whole file, which on a slow disk could stall the machine for minutes);
4. swaps the folders (the old one stays as `<install>.prev`) and exits, so the service manager starts the new version.

The new version has two minutes to serve the dashboard and reach Docker. If it crashes or misses that three times in a row, Servify puts the previous folder and the database copy back and starts the old version (a start that fails only because Docker isn't running doesn't count) (the new one is kept as `<install>.failed` for a look). Either way you get a notification (`servify.update`).

It needs **Start at login** to be on (something has to start Servify again) and an install from a release package or a plain copy — not a git checkout (`git pull && pnpm build`) and not the Docker image (pull or rebuild it). The same through the API: `GET /api/system/update`, `POST /api/system/update/check`, `POST /api/system/update` (owner only).

### Rolling back, and which versions read your data

An update that doesn't start properly is undone by itself (above): the previous folder **and the database copy from before the switch** go back, so the old version sees exactly the data it left (apart from the logs, access log and metrics, which start again from that moment).

Going back by hand later — starting an older release on data a newer one has used — works as long as the older one can read that data. The database records which Servify last changed it and the oldest schema that can still read it. A Servify that is too old for the data **refuses to start before it writes anything**, and says what to do: start the newer version again, or put back a database copy from before the change (`~/.servify/updates/` holds the copy each update takes; `~/.servify/schema-backups/` the one taken when a version first makes the data unreadable for older ones). Most changes keep older versions reading the data; a release that doesn't says so in its notes. Releases up to 0.8.3 don't have this check.

Every release is tested updating from the release before it and from **0.7.0**, the oldest version that updates straight to the newest: real data made by the old version, the real updater (signed release, self-test, database copy, folder swap, restart), then the data, the running containers (not recreated), a redeploy and a restore checked on the new one; two broken releases (one fails its self-test, one can't start) that must leave or bring back the good version and its data; and the old version started again on the upgraded data (`scripts/acceptance-upgrade.mjs`).

### Signed releases

Every release since 0.3.0 carries `servify-v<version>.manifest.json` and `servify-v<version>.manifest.json.sig`: a detached Ed25519 signature over the exact bytes of the manifest. The manifest names the version and tag and, for every file of the release, its SHA-256 and size:

```json
{
  "format": 1,
  "product": "servify",
  "version": "0.3.0",
  "tag": "v0.3.0",
  "commit": "<the tagged commit>",
  "createdAt": "2026-11-27T12:00:00.000Z",
  "assets": { "servify-v0.3.0.tar.gz": { "sha256": "<hex>", "size": 6683865 } },
  "android": { "file": "servify-android-0.3.0.apk", "versionName": "0.3.0", "versionCode": 300, "sha256": "<hex>", "size": 12345678, "signerSha256": "<hex of the APK signing certificate>" }
}
```

`android` is the Android app built for this release, and is optional: a release without an app change has none. When it's there, its file (`servify-android-<versionName>.apk`) is also listed in `assets` with the same hash and size, and `signerSha256` is the release signing certificate pinned in `server/src/releasekey.ts` (`ANDROID_SIGNER_SHA256`). Every Servify on that version mirrors it for its phones. A manifest with an unknown `format` is refused.

The signing key never touches GitHub. It lives only on the maintainer's machine, and the public key is pinned in the source (`server/src/releasekey.ts`, which also describes key rotation). So a compromised GitHub account, workflow or token can change a release but can't make one that installs. **Check for updates** only offers a newer release that passes all of these checks:
- its manifest is signed by a pinned key;
- the manifest's version and tag are exactly the release's, so an older signed manifest can't be replayed for a newer tag;
- it lists the package.

Otherwise the card says why, for example *release v0.3.1 is not signed* or *signature invalid*. The API answers with `blocked` on `POST /api/system/update/check`, and the install is refused with that reason. The package's size and hash are checked against the manifest while it downloads, and nothing is unpacked unless both match. Releases up to 0.2.3 aren't signed and don't check signatures. Their updater still finds and installs 0.3.0 by its package and `.sha256`, and the checks apply from 0.3.0 on.

For your own builds:
- **`SERVIFY_UPDATE_KEYS=<base64>[,<base64>…]`** trusts these Ed25519 public keys instead of the built-in ones. Use it together with `SERVIFY_UPDATE_FEED` (a GitHub-style `releases/latest` URL) or `SERVIFY_UPDATE_REPO`. Sign your releases with `scripts/publish-release.mjs --key <your key>`.
- **`SERVIFY_UPDATE_ALLOW_UNSIGNED=1`** installs releases that have no manifest or signature, checked against their `.sha256` only, as before. It's logged loudly at every check and recorded in the activity log on install. A release whose signature is present but wrong is still refused.

To check a release by hand:

```bash
base64 -d < servify-v0.3.0.manifest.json.sig > sig.bin
# "MCowBQYDK2VwAyEA" is the DER header of an Ed25519 public key; the pinned key follows it (OpenSSL 3+)
echo 'MCowBQYDK2VwAyEA<the pinned publicKey from server/src/releasekey.ts>' | base64 -d | openssl pkey -pubin -inform DER -out release.pub
openssl pkeyutl -verify -pubin -inkey release.pub -rawin -in servify-v0.3.0.manifest.json -sigfile sig.bin
shasum -a 256 servify-v0.3.0.tar.gz   # = assets["servify-v0.3.0.tar.gz"].sha256
```

### Making a release

1. Bump the version in `package.json`, `server/package.json` and `web/package.json`, write the release notes as a `## X.Y.Z — <date>` section at the top of `CHANGELOG.md`, commit "Servify X.Y.Z", create the annotated tag `vX.Y.Z` and push both.
2. GitHub Actions (`.github/workflows/release.yml`) checks that the tag matches the version and that `CHANGELOG.md` has its section, and runs every acceptance suite (`scripts/ci-acceptance.mjs`) and `pnpm audit`. It typechecks, runs the signing tests (`scripts/test-release-signing.mjs`, with a throwaway key), builds and packages (`scripts/release.mjs`) and self-tests the package. Then it creates a **draft** release with `servify-vX.Y.Z.tar.gz` and its `.sha256`. CI has no signing key and needs none. Drafts are invisible to `releases/latest`, so no install sees the release yet.
3. If the app changed, raise `mobile/package.json`'s version and build the release-signed APK on the Mac (`cd mobile && npm run apk`).
4. On the maintainer's Mac, run `node scripts/publish-release.mjs vX.Y.Z --apk mobile/android/app/build/outputs/apk/release/app-release.apk --wait`, or `--no-apk` for a release without an app change (one of the two is required). With `--apk` it first reads the APK's versionName and versionCode (`aapt2`) and its signing certificate (`apksigner`, build-tools 36). It refuses an APK that isn't `cloud.servify.app`, isn't signed by exactly the pinned release certificate, or whose versionCode isn't higher than the app in the previous release's manifest. The APK goes into the manifest and is uploaded as `servify-android-<versionName>.apk`. Then the script checks that the local tag and GitHub's point at the same commit, and waits for the draft. It downloads CI's package, rebuilds the tag from a clean clone (pnpm 11.0.9, frozen lockfile) and compares the two by content: paths, types, link targets, exec bits and every file's SHA-256. Any difference aborts. It checks that the key is pinned in the tag and in the previous release. Then it writes and signs the manifest over CI's package, checks it with the updater's own verifier, uploads the manifest, the `.sig` and the app, and publishes the draft as the latest release, with the version's `CHANGELOG.md` section as its notes. `--dry-run` does everything except uploading and publishing.

`scripts/release.mjs` is reproducible:
- entries are sorted and every timestamp is the commit's time (`SOURCE_DATE_EPOCH` overrides it);
- owners are 0, modes are 755/644, and the gzip header has no timestamp;
- pnpm's machine-specific bookkeeping (bin shims, `.modules.yaml`, links back into the checkout) is left out.

Two builds of one commit with the same Node.js are byte-identical. Different Node.js versions can compress differently, which is why the publish step compares contents. Every push is typechecked, built and packaged by `.github/workflows/ci.yml`.

The private key is `~/.servify-release/release-key.pem`, created once with `node scripts/release-key.mjs keygen`. That command refuses to overwrite it and prints only the public key; `node scripts/release-key.mjs pubkey` prints it again. Keep the folder at mode 700 and the file at 600, or `publish-release` refuses it. **Back it up offline**, like the Android signing key. Without it, existing installs can't be updated automatically any more and have to install the next version by hand.

## Compatibility

From 1.0 on, updates within 1.x don't break what other tools build on. That covers:

- **The REST API** under `/api`: every route in `surface.json`, with its method, path, parameters and the fields of its answers. Answers may gain fields; none is renamed, removed or changes its meaning or type.
- **The MCP tools**: their names and arguments (new optional arguments may appear).
- **The `servify` CLI**: its commands, flags and exit codes.
- **The environment variables** this README documents (`SERVIFY_*`), both those you give Servify and those it gives your services (`SERVIFY_PROJECT`, `SERVIFY_SERVICE`, …).
- **Your data**: an update reads everything an earlier 1.x release stored (see [Rolling back](#rolling-back-and-which-versions-read-your-data) for the other direction).

Not covered: the dashboard's look and its internal API calls that aren't in `surface.json`, undocumented environment variables (test and tuning knobs), log and notification wording, and the layout of the data folder.

Something that has to go is **deprecated first**: the release notes say so and what to use instead, the API answers with `Deprecation: true` (and `X-Servify-Deprecated` saying since when and what to use), and it keeps working for the rest of 1.x. It's removed only in 2.0. `surface.json` lists the whole surface, and CI fails when an item disappears without going through `deprecated` and `removed` (`node scripts/surface.mjs` checks, `--write` updates the list after adding something). Before 1.0 the same list is kept, but an item may still be removed in a minor release (listed under `removed`, and in the release notes).
