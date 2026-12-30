# Release channels and staged rollout

Snapcode ships app + bundled OpenCode engine builds through two update channels.
Stable is the default; beta is an explicit opt-in in Settings. Updates are still
checked only once per launch and on manual "Check for updates", with no new
background polling.

## Channel endpoints

| Channel | Manifest | GitHub release |
| --- | --- | --- |
| Stable | `https://github.com/dmitriy-zverev/snapcode/releases/latest/download/latest.json` | Latest non-prerelease release |
| Beta | `https://github.com/dmitriy-zverev/snapcode/releases/download/beta/latest-beta.json` | Rolling `beta` prerelease |

The stable endpoint points at the latest non-prerelease release, so a beta tag
can never reach stable users before promotion. The beta endpoint is a rolling
release tagged `beta` whose `latest-beta.json` asset is replaced on every beta
build and on every stable promotion.

Channel gating in the app:

- **Stable** ignores prerelease versions (for example `0.4.0-beta.1`).
- **Beta** accepts prerelease and stable candidates, so beta users converge to
  the stable build once it is promoted.
- An unknown or missing channel value falls back to stable.

## Beta release flow

1. Bump the version to the prerelease version (for example `0.4.0-beta.1`) in
   `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`,
   `src-tauri/tauri.conf.json` and the version shown in `README.md`, including
   any engine pin update in `engine-version.json`. Commit as
   `chore: release v0.4.0-beta.1`.
2. Tag `v0.4.0-beta.1` and push the tag.
3. `.github/workflows/build.yml` builds, signs and verifies the universal macOS
   bundle, publishes a GitHub release marked **prerelease** with the DMG and
   `.app.tar.gz`, and generates `latest-beta.json` with URLs and signatures for
   that tag. It uploads/replaces `latest-beta.json` on the rolling `beta`
   release (creating the `beta` release if needed). The stable `latest.json` and
   stable endpoint are not touched.
4. Beta users see `0.4.0-beta.1` on their next launch or manual check. Stable
   users stay on the previous known-good build.

## Soak and promotion

Let a beta build soak for at least 24 hours without a blocking failure signal
(crash reports, smoke-test regressions, broken engine behavior) before
promotion.

To promote a soaked beta:

1. Change the version from the prerelease to the stable version (for example
   `0.4.0-beta.1` → `0.4.0`) in `package.json`, `src-tauri/Cargo.toml`,
   `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` and `README.md`.
2. Commit as `chore: release v0.4.0`, tag `v0.4.0`, and push the tag.
3. CI publishes the stable GitHub release with the DMG, `.app.tar.gz` and
   `latest.json`, then copies that manifest to `latest-beta.json` on the rolling
   `beta` release so beta users converge to the same stable build.

## Holding or rollback

- **Do not promote.** The previous stable `latest.json` remains live, so stable
  users are unaffected and stay on the previous known-good app/engine build.
- To fix a bad beta, bump to the next beta tag (for example
  `v0.4.0-beta.2`) and publish it through the same flow.
- To skip a bad engine, leave the `engine-version.json` pin (and its PR) out of
  the release; the next good pin ships as a new beta then stable.
- An already-installed build cannot be automatically downgraded. Holding
  promotion prevents further stable exposure; beta testers recover by installing
  the next beta build.
