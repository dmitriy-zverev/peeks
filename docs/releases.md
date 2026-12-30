# Release channels and staged rollout

Peeks ships app + bundled OpenCode engine builds through two update channels.
Stable is the default; beta is an explicit opt-in in Settings. Updates are
checked only once per launch and on manual "Check for updates", with no
background polling.

Releases are built and published **locally** with `pnpm release` — there is no
CI pipeline.

## Channel endpoints

| Channel | Manifest | GitHub release |
| --- | --- | --- |
| Stable | `https://github.com/dmitriy-zverev/peeks/releases/latest/download/latest.json` | Latest non-prerelease release |
| Beta | `https://github.com/dmitriy-zverev/peeks/releases/download/beta/latest-beta.json` | Rolling `beta` prerelease |

The stable endpoint points at the latest non-prerelease release, so a beta tag
can never reach stable users before promotion. The beta endpoint is a rolling
release tagged `beta` whose `latest-beta.json` asset is replaced on every beta
build and on every stable promotion.

Channel gating in the app:

- **Stable** ignores prerelease versions (for example `0.4.0-beta.1`).
- **Beta** accepts prerelease and stable candidates, so beta users converge to
  the stable build once it is promoted.
- An unknown or missing channel value falls back to stable.

## Local release script

`pnpm release` (`scripts/release.mjs`) runs the complete local flow:

1. Checks that the working tree is clean, the current branch is `main`, and
   `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json` all
   carry the same version.
2. Stages the universal OpenCode sidecar with checksum verification and runs
   the offline engine smoke test (`pnpm smoke:engine`).
3. Builds the signed universal macOS app with the local code-signing identity
   (`Snapcode Local Signing`) and updater key (`~/.tauri/peeks.key`), then
   verifies app version, bundled engine version/architectures and codesign.
4. Pushes `main` / the `vX.Y.Z` tag if needed (unless `--no-push`), creates or
   updates the GitHub release via `gh`, uploads the DMG, updater archive and
   `latest.json` / `latest-beta.json`, and updates the rolling `beta` manifest.
5. `--dry-run` builds and verifies without publishing; `--skip-build` reuses the
   existing bundle; `--notes-file <path>` sets the GitHub release notes;
   `--skip-smoke` skips the engine smoke test.

Requires `gh` authenticated for `dmitriy-zverev/peeks`, Rust targets for both
`aarch64-apple-darwin` and `x86_64-apple-darwin`, pnpm dependencies installed,
and the updater private key at `~/.tauri/peeks.key` (legacy
`~/.tauri/snapcode.key` is accepted as fallback, or set
`TAURI_SIGNING_PRIVATE_KEY`).

## Beta release flow

1. Bump the version to the prerelease version (for example `0.4.0-beta.1`) in
   `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`,
   `src-tauri/tauri.conf.json` and the version shown in `README.md`, including
   any engine pin update in `engine-version.json`. Commit as
   `chore: release v0.4.0-beta.1`.
2. Run `pnpm release` (optionally with `--notes-file notes.md`). The script
   creates the `v0.4.0-beta.1` tag, pushes `main`/tag, builds and publishes the
   GitHub release marked **prerelease**, uploads `latest-beta.json`, and replaces
   the manifest on the rolling `beta` release. The stable `latest.json` and
   stable endpoint are not touched.
3. Beta users see `0.4.0-beta.1` on their next launch or manual check. Stable
   users stay on the previous known-good build.

## Soak and promotion

Let a beta build soak for at least 24 hours without a blocking failure signal
(crash reports, smoke-test regressions, broken engine behavior) before
promotion.

To promote a soaked beta:

1. Change the version from the prerelease to the stable version (for example
   `0.4.0-beta.1` → `0.4.0`) in `package.json`, `src-tauri/Cargo.toml`,
   `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` and `README.md`.
2. Commit as `chore: release v0.4.0` and run `pnpm release`.
3. The script publishes the stable GitHub release with the DMG, `.app.tar.gz`
   and `latest.json`, then copies that manifest to `latest-beta.json` on the
   rolling `beta` release so beta users converge to the same stable build.

## Holding or rollback

- **Do not release/promote.** The previous stable `latest.json` remains live, so
  stable users stay on the previous known-good app/engine build.
- To fix a bad beta, bump to the next beta tag (for example
  `v0.4.0-beta.2`) and run `pnpm release` again.
- To skip a bad engine, leave the `engine-version.json` pin out of the release;
  the next good pin ships as a new beta then stable.
- An already-installed build cannot be automatically downgraded. Holding
  promotion prevents further stable exposure; beta testers recover by installing
  the next beta build.
