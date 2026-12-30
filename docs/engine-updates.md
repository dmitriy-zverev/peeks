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

## Automated update workflow

`.github/workflows/engine-update.yml` runs daily and on manual dispatch:

1. `scripts/update-engine-pin.mjs` fetches the latest upstream release
   (`anomalyco/opencode`, falling back to the `sst/opencode` alias), compares it
   with the pin, downloads upstream `SHA256SUMS`, and maps all expected assets.
   Missing assets or checksum entries fail the workflow; there is no silent
   fallback.
2. When a newer version exists, the workflow updates `engine-version.json`,
   stages the host sidecar with `pnpm stage:engine`, and runs
   `pnpm smoke:engine` against that new binary.
3. It always opens or updates a draft PR on `chore/update-engine-<version>`
   containing upstream release notes, the pin table, and the smoke result or
   stage diagnostics. If staging or smoke fails, the PR stays open as a draft
   with diagnostics and the workflow still finishes red. Nothing is
   auto-merged.

`build.yml` also runs `pnpm smoke:engine` against the staged universal sidecar on
every pull request and before release artifacts are built/uploaded, so an
engine-pin PR with a broken contract cannot merge or ship.
