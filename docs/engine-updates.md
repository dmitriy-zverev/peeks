# Engine pin updates and smoke tests

Snapcode ships OpenCode as a Tauri sidecar. The repository never resolves "latest"
at runtime: `engine-version.json` is the single source of truth for the pinned
engine version and the expected asset name and SHA-256 for every supported target
(`aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-pc-windows-msvc`,
`x86_64-unknown-linux-gnu`).

## Pinning and staging

- `scripts/fetch-opencode.mjs` (`pnpm stage:engine`) downloads the pinned release
  for the requested or host target, verifies the archive SHA-256, extracts the
  binary and stages it at `src-tauri/binaries/opencode-<target>`. A checksum
  mismatch or missing asset fails the build loudly.
- `engine-version.json` changes are explicit and reviewable. Builds and engine
  updates both go through pull requests; the stable channel is gated by merging
  an engine-pin PR, and a bad upstream release can be held back simply by not
  merging (or by skipping its tag).

## Smoke test

`scripts/smoke-opencode.mjs` (`pnpm smoke:engine`) runs the real staged or
bundled binary fully offline against a local stub OpenAI-compatible provider on
`127.0.0.1`:

- `--version` reports the pinned version from `engine-version.json`.
- `debug config --standalone` loads the managed profile fixture (custom stub
  provider, `mock/echo` model, managed `agents.build.system` prompt, V2
  permissions).
- `auth list --format json --standalone` returns parseable structured output.
- `models --standalone` lists `mock/echo`.
- `run --standalone --format json` emits valid NDJSON (`step_start`, `text`,
  `step_finish`), exits 0, and the stub server confirms the managed system prompt
  reached the model request.

Each command runs in a temporary directory with an isolated `HOME` and
`OPENCODE_CONFIG_DIR`, project config discovery and auto-update disabled, and a
bounded timeout. The script accepts `--binary <path>` or `--target <triple>` (or
`SMOKE_ENGINE_BINARY` / `TAURI_ENV_TARGET_TRIPLE`) and exits non-zero on any
failure.

## Local engine update flow

There is no CI job for engine updates; the updater helpers are run locally:

1. `node scripts/update-engine-pin.mjs --check` fetches the latest upstream
   release (`anomalyco/opencode`, falling back to the `sst/opencode` alias),
   compares it with `engine-version.json`, downloads upstream `SHA256SUMS`, and
   reports whether an update is available. Missing assets or checksum entries
   fail loudly; there is no silent fallback.
2. To update the pin, run `node scripts/update-engine-pin.mjs
   --notes-file /tmp/opencode-notes.md` — it writes the new version and SHA-256
   table into `engine-version.json` and saves the upstream release notes.
3. Run `pnpm stage:engine` (host target) and `pnpm smoke:engine` against the new
   binary. Review the diff, commit `engine-version.json` (with the release notes
   in the commit/PR description) and merge.
4. `pnpm release` stages the universal sidecar and runs the same smoke test
   before building/uploading release artifacts, so a broken engine contract
   cannot ship.
