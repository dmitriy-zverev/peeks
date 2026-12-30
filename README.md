# Peeks

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-white.svg">
    <img src="assets/brand/logo.svg" alt="Peeks" width="320">
  </picture>
</p>

**Peeks** is a personal AI assistant for macOS powered by [OpenCode](https://opencode.ai).
Ask a question, draft a reply, explore files or work on code from any app.

Press `⌘⇧Space` at any time and a compact window appears above all windows,
including full-screen apps. Type a prompt, attach a screenshot or image, and
send — Peeks runs its **bundled, pinned OpenCode engine** in the selected
folder, streams the response and continues **the same session** after the app is
closed and reopened. The app lives in the Menu Bar, takes no Dock space, and
keeps running in the background while the agent works.

No separate OpenCode CLI install is needed: Peeks ships a checksum-verified
sidecar (`v2.7.0`), starts an app-private local server in the background, and
keeps its configuration isolated from global and project OpenCode configs.

- Version: `0.4.2`
- Platform: macOS 10.15+ (Apple Silicon and Intel)
- Interface: Russian and English, monochrome theme (white, black and shades of gray)
- Detailed architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

![Peeks chat window](docs/screenshots/02-chat.png)

---

## Table of contents

- [Auto-update](#auto-update)
- [Quick start](#quick-start)
- [Features](#features)
- [Use cases](#use-cases)
- [Configuring a model provider](#configuring-a-model-provider)
- [Feature guide](#feature-guide)
  - [Window and invocation](#window-and-invocation)
  - [Prompt and response](#prompt-and-response)
  - [Current session and chat history](#current-session-and-chat-history)
  - [`/` commands and `@` skills](#-commands-and--skills)
  - [Attachments and screenshots](#attachments-and-screenshots)
  - [Model selection](#model-selection)
  - [Working directories](#working-directories)
  - [Tray and background work](#tray-and-background-work)
  - [Settings](#settings)
  - [Hotkeys](#hotkeys)
- [Installation](#installation)
- [Building from source](#building-from-source)
- [Where data is stored](#where-data-is-stored)
- [macOS permissions](#macos-permissions)
- [Troubleshooting](#troubleshooting)
- [Architecture and development](#architecture-and-development)

---

## Auto-update

Peeks updates itself through GitHub Releases (the `tauri-plugin-updater`
plugin, minisign-signed updates). Auto-update is built in starting with version
**0.2.1**: if you are on 0.2.0, update manually once — after that updates arrive
automatically.

- On launch the app silently checks `releases/latest/download/latest.json` once.
  If a new version is available, a download icon with a dot appears in the
  header — clicking it opens settings.
- The **"Check for updates"** button in settings smoothly expands into a
  download progress bar and then turns into an **"Install X.Y.Z"** button —
  click to install and restart.
- You can also check manually in settings or from the tray menu →
  "Check for updates…".
- Updates are verified by signature: the public key is embedded in
  `tauri.conf.json`, the private key lives locally with the maintainer
  (`~/.tauri/peeks.key`, or legacy `~/.tauri/snapcode.key`, empty password).

**Update channels and releases:**

Peeks has a default **stable** channel and an opt-in **beta** channel
(Settings → Update channel). Beta gets new builds first for a 24-hour soak;
stable users stay on the previous known-good build until promotion. Beta
manifests live on the rolling `beta` GitHub release (`latest-beta.json`), while
stable uses `latest.json`.

**How to release an update:** bump the version, commit `chore: release vX.Y.Z`
and run `pnpm release` locally; releases are built and published from the local
Mac (no CI). See [docs/releases.md](docs/releases.md) for the beta flow
(`vX.Y.Z-beta.N`), promotion to stable (`vX.Y.Z`), and hold/rollback behavior.

---

## Quick start

Earlier builds are named Snapcode. For those builds, use `Snapcode.app` in the paths below.

1. **Download Peeks** from
   [Releases](https://github.com/dmitriy-zverev/peeks/releases) (the
   `*.dmg` file) or build it locally (see
   [Building from source](#building-from-source)). Peeks ships its own
   pinned OpenCode engine inside the app — there is no CLI, Node.js or Homebrew
   setup step.

2. **Open `Peeks.app`** and drag the icon into `Applications`. On first
   launch macOS asks for notification permission — needed to report task
   completion while the window is hidden.

3. **Connect a model provider** (one-time; see
   [Configuring a model provider](#configuring-a-model-provider)).

4. **Press `⌘⇧Space`** — the Peeks window appears. Type a prompt and press
   `Enter`. The response starts streaming immediately and the window expands to
   600 px.

5. **Hide the window** with `Esc` or by clicking outside — the task keeps
   running in the background and a notification arrives when it finishes. The
   next `⌘⇧Space` brings you back to the same chat and the same folder.

---

## Features

- **Bundled OpenCode engine**: pinned v2.7.0 sidecar, checksum-verified at
  build time (arm64 + x86_64 universal), zero terminal setup, with automatic
  engine update PRs and offline smoke tests. A managed profile isolates the
  assistant prompt and permissions from `~/.config/opencode`.
- **In-app permission confirmations**: consequential actions (shell commands,
  file edits, external directories, subagents, external/MCP tools) pause and ask
  **Allow once / Allow for session / Deny** right in the window; unanswered
  prompts auto-deny after 2 minutes and cancel/quit denies them immediately.
- **Stable and beta update channels**: beta builds ship first for a 24-hour
  soak; stable remains on the previous known-good release until promotion.
  Settings shows the app version and the engine version in an icon tooltip.
- **Borderless floating window** with adaptive height: the compact input row
  (158 px) expands to 600 px while generating or when a response is shown. Menus
  open without shifting the card.
- **Menu Bar instead of Dock** (`ActivationPolicy::Accessory`): a template icon
  with a background-work indicator.
- **Above all windows, including full-screen apps**: the main window and
  settings window are overlay windows on every macOS Space.
- **Global hotkeys**: `⌘⇧Space` to show/hide the window, `⌘⇧S` for an
  interactive screenshot into the chat. Both are configurable.
- **Background work**: hide the window, `opencode` keeps running, the result
  waits in the window and a notification arrives.
- **Response streaming** over the app-private OpenCode HTTP API + SSE: text,
  "Thinking…" / "Running commands…" statuses, and the active tool name.
- **Current OpenCode session by default**: the same chat continues across
  prompts, commands and app restarts. Peeks remembers the last working folder,
  the last prompt, response and session id. A new chat starts only via the
  **`+`** button in the header.
- **External session sync**: if the current session is continued in another
  OpenCode client, Peeks refreshes the prompt, working indicator and response
  from OpenCode storage — even runs started elsewhere show their result here.
- **Session tabs**: a horizontal strip under the header keeps open sessions one
  click away; `Shift+←/→` switch to the previous/next tab without wrapping.
- **Permission dialog**: risky actions open an accessible confirmation dialog;
  multiple pending prompts are queued and stale requests are rejected.
- **Session cards and history**: `Shift+↑/↓` flip through the session cards
  (previous prompt and its answer) like a feed; `↑/↓` in an empty input cycles
  through sent prompts for the folder, the history icon opens past OpenCode
  sessions, and the search icon finds them with typo-tolerant fuzzy search.
- **Usage indicator in the prompt bar**: a two-part ring around the card counter
  (top — 5-hour limit, bottom — weekly limit) drains from right to left as the
  OpenCode Go allowance is used; hovering shows percentages and reset times.
  Without a Go subscription or on third-party/paid models it shows tokens
  spent and/or cost instead.
- **Markdown** with GFM, monochrome syntax highlighting, "Copy code" and "Copy
  response" buttons; external links open in the browser.
- **Attachments**: region screenshot, image picker, paste from clipboard
  (`⌘V`), drag-and-drop.
- **OpenCode commands and skills like in CLI/TUI**: `/` searches commands, `@`
  searches skills; executed through the OpenCode API with arguments,
  attachments and `@skill` mentions. Keyboard navigation auto-scrolls the active
  row into view, and palette icons are vertically centered with their text.
- **Model selection in the header**: search across `opencode models`, grouped by
  provider, with "Same as OpenCode" as the default mode. Provider groups with a
  saved connection show a **Connected** badge, and free models (`-free` / `:free`)
  show a **Free** badge.
- **Working directories**: folder picker, history of the last 5 directories,
  default directory (the Peeks project folder when available, otherwise
  home), last folder remembered.
- **Separate settings window**: default directory, model, CLI flags, engine
  status/override, hotkeys, theme (system / dark / light), update channel
  (stable / beta), inline font row (click the size number to type or pick from
  the list, plus a searchable font-family dropdown), engine and app versions in
  the footer. Opening settings gently dims/blurs the chat (20% effect).
- **Stop a task** with the "Stop" button or from the tray menu (`SIGTERM`, then
  `SIGKILL`).
- **Auto-cleanup** of temporary screenshots on attachment removal, chat clear
  and app exit.
- **Launch at login** — a toggle in settings.
- **Two interface languages**: Russian and English — switchable in settings
  (including the tray, notifications and the settings window title).
- **Minimal resource usage**: lazy loading of models, palette and markdown
  stack, streaming throttling (≤ ~14 updates/s), usage limits refresh only
  while the window is visible and after each run, monochrome theme without
  color layers.

---

## Use cases

- **A quick question without leaving your work.** `⌘⇧Space` from any app (even a
  full-screen IDE) → short prompt → `Enter` → the answer appears in the same
  window. `Esc` and you're back to your task.
- **A screenshot of a bug or mockup straight into the prompt.** `⌘⇧S` → select a
  region → describe what's wrong: "why does this screen crash?" or "build the
  UI from this mockup". The image is attached to the prompt and `opencode`
  receives it via `--file`.
- **Long-running work on a feature in a project folder.** Pick the folder in the
  header — Peeks remembers it and the `session_id`. Close the laptop, come
  back in the morning: same folder, last prompt/response and the conversation
  continues with full context. A new chat only via `+`.
- **Commands and skills like in the TUI.** Type `/` — pick `/init` to create
  `AGENTS.md`, or `/review` to review changes; `@` — attach a skill. Everything
  runs in the current folder through the OpenCode API.
- **Different models for the job.** Click the model in the header — search
  across all `opencode models`. Default is "Same as OpenCode"; you can pin a
  specific model in settings.
- **Background work.** Hide the window — the agent keeps running commands and
  editing files; a notification arrives on completion and the result waits in
  the window.
- **Dark theme for late-night work.** In settings — system, light or dark; all
  three strictly monochrome.

---

## Configuring a model provider

Peeks bundles a checksum-verified OpenCode engine (the exact version is
pinned in `engine-version.json`, currently v2.7.0) as a sidecar. You do not need
to install OpenCode or set `PATH`: the engine starts with the app and runs
against a Peeks-managed profile in app data, isolated from global and
project OpenCode configuration.

On first launch the setup guide shows the bundled engine, authentication and
model status, with a "Check again" button (it can be closed and reopened later:
folder menu in the header → "How to set up Peeks", or Settings → "How to set
up OpenCode").

![Peeks setup guide](docs/screenshots/07-setup-guide.png)

### 1. Connect a provider and model

The setup guide shows the exact command using the bundled engine (also
available in **Settings → OpenCode engine**):

```bash
"/Applications/Peeks.app/Contents/MacOS/opencode" auth login
```

Pick a provider (OpenCode Go/Zen, OpenAI, Anthropic, Google, OpenRouter, etc.)
and follow the prompts — the key is stored locally in
`~/.local/share/opencode/auth.json` and never reaches Peeks. Check saved
connections with:

```bash
"/Applications/Peeks.app/Contents/MacOS/opencode" auth list --standalone
```

- **The default model** can be picked in Peeks's window header or set in
  **Settings → Default model** (`provider/model`).
- **Engine override (advanced):** if you need a custom OpenCode binary, set it
  in **Settings → OpenCode engine** and press "Check". "Reset to bundled"
  returns to the verified sidecar. Resolution order is explicit override →
  bundled sidecar → login-shell `PATH`.

### 2. Verify everything works

Return to Peeks and click **"Check again"** in the guide (or just send a
prompt). The guide closes once the engine is found, auth is connected and a
model is resolved.

### 3. Permissions and safety

Peeks's managed profile gives the engine a friendly assistant prompt and
asks before consequential actions: running shell commands, editing files,
accessing other directories, subagents and external/MCP tools. A confirmation
dialog appears in the app with **Allow once / Allow for session / Deny**
(unanswered prompts are denied automatically after 2 minutes; cancelling the
task or quitting also denies them). Pending requests are bound to their run and
request id, queued when several arrive, and stale ids are rejected.

![Permission confirmation dialog](docs/screenshots/08-permissions.png)

### 4. Optional: AGENTS.md, commands and skills

- **`/init`** in Peeks — OpenCode creates an `AGENTS.md` in the current
  folder describing the project; the agent takes it into account in future
  prompts.
- Peeks's managed profile is regenerated on launch and is intentionally
  separate from `~/.config/opencode`; global and project OpenCode config does
  not alter Peeks's assistant behavior.

### 5. If something doesn't work

- **Engine missing** — the sidecar ships inside `Peeks.app`; reinstall the
  app or open **Settings → OpenCode engine** and press "Check". A custom
  override path can be cleared with "Reset to bundled".
- **Auth error / "no model"** — run the `auth login` command from the setup
  guide again or check `auth list --standalone`; then "Check again".
- **A permission prompt is waiting** — answer the confirmation dialog in the
  app; if it is dismissed, the action is denied and the task continues without
  it.
- **Updates** — stable is the default channel; opt into beta in settings to
  get new app/engine builds before they are promoted to stable (see
  [docs/releases.md](docs/releases.md)). The footer shows the app version and
  the bundled engine version.

---

## Feature guide

### Window and invocation

- The global hotkey **`⌘⇧Space`** shows or hides the window and immediately
  focuses the input field. The window works above all apps, including
  full-screen mode.
- **`Esc`** hides the window (unless a menu/popup is open). Clicking outside the
  window also hides it.
- The window is centered on screen and changes height: compact in input mode,
  expanding to 600 px when a response is shown or generating.
- The Menu Bar icon: left click shows/hides, right click opens the tray menu.

![Peeks compact window](docs/screenshots/01-compact.png)

### Prompt and response

- **`Enter`** sends, **`Shift+Enter`** inserts a newline.
- **`↑/↓` in an empty input** cycles the sent-prompt history for the current
  folder (up to 100): `↑` is older, `↓` returns toward the latest draft; typing
  resets to normal cursor movement.
- **`Shift+←/→`** switch to the previous/next session tab, clamping at the
  first and last tab.
- **`Shift+↑/↓`** (up older, down newer) flip through the session cards:
  previous prompts with their OpenCode answers, returning to the live
  exchange at the end. Works even while the input has text. When a session has
  more than one card, a compact `5/9` counter appears next to the send button
  showing the current position and the total number of cards.
- The header shows the status ("Thinking…", "Running commands…") and a **"Stop"**
  button while a task is running. The input field stays available.
- If no response starts within ~0.6 s, skeleton loading rows appear instead of
  an empty pane; the first token replaces them with response text.
- The last prompt (as a right-aligned bubble) and the last OpenCode response are
  shown; long responses scroll, and a new prompt resets the scroll to the top.
  A long prompt is clamped to two lines and expands fully on click (click again
  or press Enter to collapse).
- The response renders as Markdown: lists, tables, syntax-highlighted code
  blocks with a copy button, and "Copy response" below the answer.
- **History icon** next to `+`: a list of past OpenCode chats for the current
  folder/project with last-updated time and a checkmark on the current
  session. Clicking loads the selected chat's last prompt and response and
  continues that exact session.
- **Search icon** between `+` and history: smart typo-tolerant search across
  session titles and folders. The matcher tolerates typos and letter swaps
  (Damerau-Levenshtein) and ranks matching sessions by relevance and recency.
- **`+` / `⌘T` (New chat)**: opens a fresh draft tab without discarding other
  open tabs. The first prompt starts a new OpenCode session bound to that tab.
  Saved past OpenCode chats and sent-message history are kept.

![Chat: prompt bubble, Markdown and code](docs/screenshots/02-chat.png)

### Current session and chat history

This is Peeks's key feature: by default the app **continues the same
conversation** instead of starting a new one on every prompt.

- Each working directory has its own OpenCode `session_id`. Regular prompts and
  `/…` commands go through the app-private OpenCode HTTP API + SSE into the same
  session id (the CLI `run --format json` path is kept only as an advanced
  fallback when extra CLI flags are configured).
- After closing the window, restarting the app, or switching folders and coming
  back, Peeks restores:
  - the last working folder (`lastWorkspace` in `settings.json`);
  - the last prompt and last response;
  - the same `session_id`, so OpenCode remembers the conversation context.
- If the last folder is no longer available, the default directory from settings
  is used, then the managed Peeks workspace, then the home directory.
- **Past chats**: the history icon next to `+` queries OpenCode sessions through
  the API (`/api/session`) and shows them. Picking a chat loads its last
  prompt/response via `/api/session/{id}/message` and makes that session
  current for the folder — the next question continues the chosen conversation.
- **Session search**: the magnifying glass between `+` and history runs a
  client-side fuzzy search over up to 200 recent sessions (title and folder
  path), tolerating typos and transposed letters, and combines it with a
  grep-like scan of user prompts and assistant answers stored by OpenCode in
  `opencode.db`. Matching sessions show a snippet from the prompt or answer;
  results are ranked by match quality and last update time.
- **Session cards**: `Shift+↑/↓` navigate past exchanges of the current
  session (`get_session_cards` reads `/api/session/{id}/message` on demand).
- **Prompt history**: sent prompts are stored per folder (up to 100) and cycled
  with `↑/↓` in an empty input.
- **New chat** starts via the **`+`** button or **`⌘T`**: it creates a new
  draft tab in the current folder, keeping other open tabs and the
  sent-message history.
- State lives in
  `~/Library/Application Support/com.dmitriy-zverev.snapcode/chat-state.json`
  (`session_id`, the last exchange and `history` per folder). Deleting the file
  is equivalent to clearing current sessions and message history for all
  directories.

A typical scenario: during the day you work on a project in the `my-app` folder
and close the laptop in the evening. In the morning you open Peeks — the same
folder is selected, the last prompt/response is on screen, and the next question
continues the same OpenCode session with full context.

### `/` commands and `@` skills

- Type **`/`** at the start of an empty input to open a search across the
  commands available to the managed OpenCode profile. Pick a command (`↑/↓`,
  `Enter`/`Tab`), add arguments and send. The command runs through the OpenCode
  API with arguments, attachments and `@skill` mentions; agent, model, shell
  blocks and subagent from frontmatter apply just like in the TUI.
- Type **`@`** anywhere in a prompt to search available skills. Selecting inserts
  `@id`, which OpenCode loads as an explicit skill mention. Global and project
  OpenCode configs are intentionally not loaded into Peeks's managed profile.
- `Esc` closes the palette without hiding the window.
- Keyboard navigation (`↑/↓`) scrolls the active row into view, so focus never
  disappears past the visible list.
- The command and skill list is fetched lazily — when the palette opens or a
  `/`-prefixed prompt is sent — and cached for the current folder.

![OpenCode command palette](docs/screenshots/03-commands.png)

![OpenCode skills palette](docs/screenshots/10-skills.png)

### Attachments and screenshots

- **Camera** in the input or the **`⌘⇧S`** hotkey — an interactive region
  screenshot (`screencapture -i`); the preview is attached to the prompt. `Esc`
  while selecting a region cancels the screenshot.
- **Paperclip** — pick images from files.
- **`⌘V`** in the input — paste an image from the clipboard.
- **Drag-and-drop** an image into the window.
- Clicking the cross on a preview removes the attachment; the temp file is
  deleted immediately.
- File paths are passed to `opencode` via `--file`.

### Model selection

- Clicking the model name in the header opens a search across `opencode models`
  (hundreds of models, grouped by provider).
- **"Same as OpenCode"** — no model is pinned; the current OpenCode
  configuration is used (the list shows which one). This is the default mode.
- Providers with a saved connection in `opencode auth list --format json` get a
  **Connected** badge next to the provider heading.
- Free models (`-free` in the OpenCode catalog, `:free` for OpenRouter) get a
  **Free** badge next to the model name.
- A specific model is saved in settings and switched on the session through the
  API; the default model can also be typed manually in settings.

![Model picker in the header](docs/screenshots/04-models.png)

### Working directories

- Clicking the folder name in the header opens a list of recent directories (up
  to 5), plus "Choose folder…" and "Default directory".
- Each folder has its own current session and last exchange.
- The default directory is the Peeks project folder when it is available on
  this Mac (otherwise the home directory); it can be changed in settings or via
  "Choose folder…".
- The selected folder is remembered and restored on next launch.
- The **`+`** button resets the folder to the default directory and starts a new
  chat.

### Tray and background work

- While a task is running the Menu Bar icon pulses and the tooltip shows the
  status ("working in background").
- Tray menu: "Open / Hide" (`⌘⇧Space`), "Screenshot to chat" (`⌘⇧S`), "Stop
  current task", "Settings…", "Quit". Hotkey hints update when settings change.
- If you hide the window while generating, the `opencode` process keeps running;
  a system notification arrives on completion and the result waits in the
  window.

### Settings

Opened via the gear in the header or from the tray menu, in a separate modal
window 560×700 above the main one (the main window does not expand). Closes with
`Esc`, the close button, "Cancel", or after saving; focus returns to the input
field.

| Section | What it configures |
| --- | --- |
| Default working directory | Folder to start in when there is no saved last folder. Empty — Peeks project folder on this Mac (fallback: home directory). |
| Default model | Value for the session model; empty — OpenCode's model. |
| Extra CLI flags | Advanced/legacy fallback: flags like `--auto --agent build` route the run through the CLI instead of the interactive API path. |
| OpenCode engine | Shows the resolved engine source (`bundled` / custom override / `PATH`) and version, with "Check" and "Reset to bundled". |
| Hotkeys | Window invocation and screenshot: click the shortcut block and press a key combo (`Esc` or another click cancels). |
| Theme | System / dark / light. All themes are monochrome: white, black and shades of gray. |
| Update channel | Stable (default) or Beta (24-hour soak before promotion; see [docs/releases.md](docs/releases.md)). |
| Font | One inline row: click the size number to type it or choose 11–20 px from the list (default 14), next to a searchable font-family selector (default `JetBrainsMono Nerd Font`). |
| Language | Russian or English. Changes the interface, tray menu, notifications and the settings window title. |
| Launch at login | Auto-start Peeks on macOS login (Login Item / LaunchAgent). |

The settings window uses the same rounded glass card and subtle shadow as the
chat; opening it gently dims and blurs the chat behind (20% effect) and fades in
through a skeleton placeholder. It is maximally minimalist: every option has a
**?** icon with a detailed tooltip, and long descriptions are removed from the
fields.

At the very bottom of the settings window the app version is shown (`Version
0.4.2`); hover the CPU icon next to it to see the bundled engine version
(`Engine 2.7.0`).

![Settings window](docs/screenshots/05-settings.png)

*Settings — appearance, update channel and font row:*

![Settings window lower section](docs/screenshots/09-settings-lower.png)

*Dark theme:*

![Dark theme](docs/screenshots/06-dark.png)

### Hotkeys

| Action | Default | Where to change |
| --- | --- | --- |
| Show / hide window | `⌘⇧Space` | Settings → Hotkeys |
| Screenshot to chat | `⌘⇧S` | Settings → Hotkeys |

In-app shortcuts while the Peeks window is focused: `⌘F` opens session
search, `⌘T` starts a new chat in a new tab, `⌘W` closes the active tab, `⌘H`
opens chat history, `⌘,` opens settings.

You don't need to type a string in settings: click the shortcut block with the
pencil icon, then press a key combo (e.g., `⌘⇧K`) — Peeks records it in
`CommandOrControl+Shift+K` format and displays it as `⌘⇧K`. Global shortcuts are
temporarily unregistered while recording, so assigning an already used combo
is captured instead of triggering the app action. `Esc` cancels recording. If the combo is taken by another app or clashes with Peeks's
other hotkey, a warning appears in the header — reassign it.

---

## Installation

### Prebuilt binary

- **Releases** — DMG images for Apple Silicon and Intel, built and published
  locally with `pnpm release`.

After a local build the app is here:

```bash
open src-tauri/target/universal-apple-darwin/release/bundle/macos/Peeks.app
```

Local build artifacts:

- `src-tauri/target/universal-apple-darwin/release/bundle/macos/Peeks.app`
- `src-tauri/target/universal-apple-darwin/release/bundle/dmg/Peeks_0.4.2_universal.dmg`

### Requirements

- macOS 10.15+ (Apple Silicon or Intel).
- The OpenCode engine is bundled inside the app; no separate CLI install is
  required.

## Building from source

Building requires Command Line Tools, Rust (`~/.cargo/bin`), Node 20+ and pnpm.

```bash
pnpm install
pnpm tauri dev      # dev mode (Vite + Rust)
# local signed universal build (needs the updater private key):
RUSTFLAGS="--remap-path-prefix=$HOME=/home/peeks" \
  TAURI_SIGNING_PRIVATE_KEY="$HOME/.tauri/peeks.key" pnpm tauri build --target universal-apple-darwin
# stable local code signature (keeps macOS Screen Recording permission across rebuilds):
bash scripts/sign-local.sh src-tauri/target/universal-apple-darwin/release/bundle/macos/Peeks.app
# production: .app, .dmg, Peeks.app.tar.gz and .sig in src-tauri/target/universal-apple-darwin/release/bundle
```

> Peeks screenshots need macOS Screen Recording permission. Grant it once
> (System Settings → Privacy & Security → Screen Recording → Peeks). The
> `sign-local.sh` script signs local builds with a stable local certificate, so
> rebuilds no longer invalidate the granted permission.

**Publishing a release locally:**

```bash
# after bumping versions in package.json, src-tauri/Cargo.toml,
# src-tauri/Cargo.lock, src-tauri/tauri.conf.json and README.md:
git add -A && git commit -m "chore: release vX.Y.Z"
pnpm release --notes-file notes.md   # builds, signs, verifies, publishes GitHub Release
pnpm release --dry-run               # build + verify + print manifest without publishing
```

`pnpm release` stages the universal OpenCode sidecar, runs the offline engine
smoke test, builds the signed universal app (`~/.tauri/peeks.key` — legacy
`snapcode.key` is also accepted — for the updater signature and the preserved
local `Snapcode Local Signing` certificate for codesign), verifies
version/architectures/signature, generates `latest.json`
(or `latest-beta.json` for prerelease versions) and uploads the DMG, updater
archive and manifest via `gh`. It also updates the rolling `beta` release.

Checks before committing:

```bash
pnpm test                        # frontend unit tests (45)
pnpm build                       # tsc + vite build
pnpm smoke:engine                # offline smoke test of the staged sidecar
cd src-tauri && cargo test       # Rust unit tests (107 passed, 2 ignored)
```

---

## Where data is stored

All data lives in
`~/Library/Application Support/com.dmitriy-zverev.snapcode/` (the bundle
identifier is preserved for compatibility with existing installs):

| File | What it stores |
| --- | --- |
| `settings.json` | Settings (key `settings`): default directory, last working folder (`lastWorkspace`), model, flags, engine override, hotkeys, theme, font, language, launch at login, update channel, recent directories. |
| `chat-state.json` | Per working folder: OpenCode `session_id`, last prompt, response, attachment count, cancel/error flags. |
| `engine-config/opencode.json` | Managed OpenCode profile regenerated on launch: friendly assistant prompt, V2 permission rules, isolated config directory; `OPENCODE_CONFIG_PROJECT_DISABLE=1` keeps project/global config out of Peeks. |

- `chat-state.json` can be deleted — equivalent to clearing history for all
  directories; settings are preserved.
- Temporary screenshots and pasted images live in `/tmp/opencode_shot_*` and are
  removed when an attachment is deleted, on `+`, and on app exit.

---

## macOS permissions

- **Notifications** — requested on first launch; needed to report background
  task completion. If declined, the app keeps working.
- **Screen Recording** — may be required for `screencapture` (System Settings →
  Privacy & Security → Screen Recording). Without it the screenshot produces an
  empty file and no attachment is added.
- **Accessibility** is not required.

---

## Troubleshooting

- **"OpenCode engine not found"** — the bundled sidecar lives inside
  `Peeks.app/Contents/MacOS/opencode`; reinstall the app, or check a custom
  override in **Settings → OpenCode engine** and reset to bundled.
- **`/…` commands don't appear** — Peeks runs its own managed profile; global
  and project OpenCode configs are not loaded. Reopen the palette after the
  engine status shows ready.
- **Screenshot isn't attached** — grant Screen Recording permission and restart
  the app.
- **Hotkey doesn't work** — another app is using it; a warning appears in the
  header, reassign the combo in settings.
- **Font didn't apply** — install `JetBrainsMono Nerd Font` into `~/Library/Fonts`
  or pick another installed family in settings.
- **Notifications don't arrive** — check permission in System Settings →
  Notifications → Peeks.
- **Chat reset / context lost** — check whether you pressed `+` (New chat) and
  whether the right folder is selected in the header; deleting `chat-state.json`
  also resets history.

---

## Architecture and development

Stack: Tauri v2 (Rust), React 19, TypeScript, Vite, Tailwind CSS v4, shadcn/ui
(Radix), lucide-react, react-markdown + remark-gfm + rehype-highlight. Tauri
plugins: `global-shortcut`, `shell`, `dialog`, `store`, `notification`.

- **Rust backend** (`src-tauri/src/`): `AgentEngine` / `OpenCodeEngine` boundary,
  bundled sidecar resolution, managed profile, app-private `opencode serve`
  process, launching and streaming runs, permission lifecycle, session and chat
  history storage, updater channels, window and overlay behavior, tray, global
  hotkeys.
- **Frontend** (`src/`): window and chat state, buffered streaming, command/skill
  palette, model picker, Markdown, settings.
- **Performance**: lazy chunks for markdown and the settings window, lazy loading
  of the model list and palette, throttled streaming updates, no background
  timers while idle.
- **Design**: token system only in `src/tokens.css` (imported by `src/index.css`); strictly monochrome palette
  (white, black, shades of gray), light and dark themes.

Structure:

```
src/
  App.tsx                    # window/chat state, hotkeys, events
  components/
    CopyButton.tsx           # copy button
    FontSizeSelect.tsx        # font-size combobox (type or pick from list)
    Markdown.tsx             # markdown, code blocks (lazy chunk)
    ModelPicker.tsx          # model picker (providers, Free/Connected badges)
    PermissionDialog.tsx     # allow once / allow for session / deny dialog
    PromptInput.tsx          # textarea, attachments, drag-and-drop
    PromptPalette.tsx        # command and skill palette (auto-scroll, centered icons)
    SettingsDialog.tsx       # settings dialog (version + engine tooltip at bottom)
    SettingsWindow.tsx       # separate settings window
    ui/                      # shadcn/ui components
  lib/
    models.ts                # free-model detection helper
    opencode.ts              # event types, utilities
    permissionQueue.ts       # pending permission queue helpers
    settings.ts              # settings + tauri-plugin-store
  index.css                  # monochrome themes, typography, markdown
src-tauri/
  src/lib.rs                 # Tauri setup, plugins, cleanup on exit
  src/engine.rs              # AgentEngine, sidecar/profile/server/version helpers
  src/opencode.rs            # runs, SSE events, permissions, sessions, screenshots
  src/opencode_api.rs        # commands/skills and HTTP helpers
  src/updater.rs             # stable/beta update channels and gating
  src/tray.rs                # Menu Bar icon and menu
  src/window.rs              # positioning, sizes, overlay
  capabilities/default.json  # plugin permissions
engine-version.json          # pinned OpenCode release + per-target SHA-256
scripts/
  fetch-opencode.mjs         # verified sidecar staging (host/universal)
  smoke-opencode.mjs         # offline 5-check engine contract smoke test
  update-engine-pin.mjs      # pin updater helpers (version/asset/SHA256SUMS)
  release.mjs                # local build + sign + verify + GitHub Release
  sign-local.sh              # stable local codesign identity/keychain
docs/
  ARCHITECTURE.md            # architecture, IPC, events, data format
  releases.md                # beta soak / stable promotion / rollback
  engine-updates.md          # engine pin update + smoke test flow
```

Optional smoke tests against a real `opencode` (they call the model and are
marked `#[ignore]`):

```bash
cd src-tauri
cargo test real_opencode_smoke -- --ignored --nocapture
cargo test real_models_smoke -- --ignored --nocapture
```

For details (Rust modules, IPC commands, events, data format) see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
