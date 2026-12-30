# Архитектура Snapcode

Документ описывает, как устроены Rust-бэкенд и React-фронтенд, как они
обмениваются командами и событиями, как интегрирован `opencode` и как
управляется окно.

## Общая схема

```
┌──────────────────────────── macOS ────────────────────────────┐
│  Menu Bar (Tray)                Главное окно (Tauri Webview)  │
│  tray.rs: иконка + меню         React App (App.tsx)            │
│        │                              │                        │
│        │ события окна/настройки      │ invoke / listen        │
│        └──────────────┬───────────────┘                        │
│                       ▼                                        │
│              Rust backend (Tauri v2)                           │
│  lib.rs      — плагины, setup, cleanup на выходе               │
│  window.rs   — позиционирование, анимация высоты, layout меню  │
│  engine.rs   — AgentEngine, sidecar, профиль, приватный сервер │
│  opencode.rs — процессы движка, события, скриншоты, модели     │
│  tray.rs     — TrayIcon, пульсация статуса                     │
└────────────────────────────────────────────────────────────────┘
                               │ shell
                               ▼
              встроенный sidecar: Snapcode.app/Contents/MacOS/opencode
              (override из настроек → sidecar → login-shell PATH)
              opencode serve (приватный сервер) + SSE API
              opencode models / debug config / auth list --standalone
```

Основное окно `main` (label `main`, ширина 720 px, стартовая высота 126 px),
без декораций, прозрачное, `alwaysOnTop`, `skipTaskbar`. В Dock не
показывается: в `setup` выставляется `ActivationPolicy::Accessory`.

Настройки открываются отдельным модальным окном `settings` (label
`settings`, 560×700): без декораций, прозрачное, `alwaysOnTop`,
`visibleOnAllWorkspaces`, не дочернее окну `main` (чтобы AppKit не показал
его до применения full-screen-свойств), центрируется по центру `main` и
поднимается поверх него. Основное окно при этом не разворачивается и
остаётся компактным. Окно создаётся лениво командой `open_settings_window`;
после закрытия уничтожается, при следующем открытии создаётся заново.

Оба окна на macOS — плавающие overlay-окна на всех Spaces, включая
полноэкранные Space других приложений: `NSWindow` получает
`collectionBehavior = CanJoinAllSpaces | FullScreenAuxiliary | Stationary`,
уровень `NSFloatingWindowLevel`, `hidesOnDeactivate = false`; показ идёт
через `makeKeyAndOrderFront` + `orderFrontRegardless`, затем
`NSApp.activate()` и `NSRunningApplication.currentApplication()
.activateWithOptions(ActivateAllWindows | ActivateIgnoringOtherApps)` с
короткими повторами (на macOS 14+ активация может откладываться).
`ActivationPolicy::Accessory` выставляется на `App` до `app.run()`, чтобы
AppKit создавал основное окно уже в режиме accessory — иначе окно,
созданное как regular, не присоединяется к чужим полноэкранным Space.

## Rust-модули

### `src-tauri/src/lib.rs`

- Регистрирует плагины: `global-shortcut`, `shell`, `dialog`, `store`,
  `notification`.
- После `builder.build()` и до `app.run()` выставляет
  `ActivationPolicy::Accessory` (до создания окон AppKit).
- В `setup`:
  - собирает PATH из login-shell `/bin/zsh -l -c 'printf %s "$PATH"'` +
    унаследованный `PATH` (чтобы GUI-приложение находило Homebrew/пользовательский
    `opencode`) и сохраняет его в `TaskState`;
  - создаёт трей;
  - применяет overlay-свойства macOS к главному окну
    (`configure_main_overlay`).
- Регистрирует команды `invoke_handler`.
- В `RunEvent::Exit` останавливает активную задачу и удаляет все
  `/tmp/opencode_shot_*`.

### `src-tauri/src/engine.rs`

Граница движка `AgentEngine` и реализация `OpenCodeEngine`: разрешение
бинарника (override → встроенный sidecar → PATH), статус с источником и
версией (пин в `engine-version.json`), генерация управляемого профиля
(`engine-config/opencode.json`: `agents.build.system`, V2-permissions,
`update: disable`), изолирующие переменные окружения (`OPENCODE_CONFIG_DIR`,
`OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`),
`--standalone` для CLI-команд, запуск и парсинг URL/пароля приватного
`opencode serve`. Unit-тесты покрывают порядок разрешения, парсинг версии и
сервера, содержимое профиля и правила permissions.

### `src-tauri/src/opencode.rs`

`TaskState` (управляется Tauri, разделяется потоками):

| Поле | Назначение |
| --- | --- |
| `inner: Mutex<TaskInner>` | `pid` активного процесса CLI или `api_session` активной команды API, `run_id` |
| `path_env` | PATH из login-shell |
| `running`, `cancelled`, `exited` | атомарные флаги состояния задачи |
| `run_counter` | генератор `run_id` для фильтрации событий на фронте |
| `models_cache` | кэш `Vec<ModelOption>` по ключу `binary|cwd` |
| `chat: Mutex<ChatStore>` | текущие сессии/последний обмен по workspace + путь `chat-state.json` |
| `profile_dir` | `engine-config/` в app data: управляемый `opencode.json` (системный промпт, permissions, `update: disable`) |
| `engine_server` | процесс приватного `opencode serve` (URL/пароль), перезапускается при смене бинарника, гасится на выходе |
| `pending_permission` | очередь запросов разрешений, привязанных к `run_id`/`request_id` |

#### Запуск задачи

Актуальная реализация (`engine.rs` + `opencode.rs`):

- Все обращения к движку идут через `AgentEngine` (`OpenCodeEngine`).
  Бинарник: явный override из настроек → встроенный sidecar рядом с
  исполняемым файлом (`Contents/MacOS/opencode`) → fallback в login-shell PATH.
  Статус содержит `source` (`bundled`/`override`/`path`) и `version`.
- Каждый запуск движка получает изолированный профиль:
  `OPENCODE_CONFIG_DIR=<app data>/engine-config`,
  `OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`;
  CLI-команды (`models`, `debug config`, `auth list`, `run`) выполняются с
  `--standalone`, без общего фонового сервиса пользователя.
- Обычные промпты (и команды) идут через приватный `opencode serve
  --hostname 127.0.0.1 --port 0` (URL и пароль читаются из stdout, процесс
  живёт в `TaskState::engine_server`, перезапускается при смене бинарника и
  убивается на выходе). Перед `POST /api/session/{id}/prompt` (или
  `/command`) открывается SSE `GET /api/event?types=...`; события
  `session.*` маппятся в прежние `OpenCodeEvent`, а `permission.asked`
  превращается в `PermissionRequested` с человекочитаемой целью.
- Решения по разрешениям (`reply_permission`: `once`/`always`/`reject`)
  проверяются по очереди pending-запросов (run_id + request_id), затем
  отправляются в `POST /api/session/{session}/permission/{request}/reply`.
  Отмена/остановка/новый запуск/выход очищают очередь и отвечают `reject`.
  Устаревшие id отклоняются; при сетевой ошибке pending возвращается в
  очередь. Фронтенд показывает `PermissionDialog` с таймаутом 2 минуты
  (авто-отказ) и очередью запросов.
- CLI-ветка `opencode run --format json` остаётся fallback-ом только когда в
  настройках заданы дополнительные флаги (`extraArgs`) — при её
  использовании permissions движка недоступны интерактивно. Ниже — её
  устройство.

`run_opencode` (CLI fallback):

1. Проверяет, что задача не выполняется, и что `cwd` — существующая
   директория (`resolve_directory`, поддерживает `~`).
2. Находит бинарник: override → встроенный sidecar → поиск в PATH (login-shell
   PATH + `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`,
   `~/.opencode/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`).
3. Собирает аргументы:

   ```
   opencode run --format json
     [--model <provider/model>]
     [--file <path> ...]
     [<дополнительные флаги из настроек>]
     ["--" если промпт начинается с '-']
     <prompt>
   ```

   Дополнительные флаги разбиваются по словам с поддержкой одинарных/двойных
   кавычек и `\`.
4. Запускает процесс с `current_dir = cwd`, `PATH = login PATH`, stdin = null,
   stdout/stderr = pipe.
5. Потоки:
   - **stdout**: каждая непустая строка отправляется как событие
     `opencode-stream` (сырой NDJSON-чанк) и парсится в `OpenCodeEvent`;
     структурированные события уходят в `opencode-event`.
   - **stderr**: строки складываются в хвост (последние 40) для текста ошибки
     и отправляются как `OpenCodeEvent::Stderr`.
   - **waiter**: ждёт процесс, джойнит потоки чтения, сбрасывает состояние,
     отправляет `Done` и, если окно скрыто и задача не была отменена, вызывает
     системное уведомление `Snapcode` / «OpenCode завершил задачу» (или
     «…с ошибкой»).

Формат NDJSON `opencode run --format json` (v2.7):

```jsonc
{"type":"step_start","part":{"type":"step-start", ...}}
{"type":"tool_use","part":{"tool":"bash","state":{"status":"completed","title":"glob", ...}}}
{"type":"text","part":{"id":"prt_...","type":"text","text":"..."}}
{"type":"step_finish","part":{"reason":"stop", ...}}
```

`translate_event` превращает их в события фронтенда; неизвестные типы
игнорируются, не-JSON строки отправляются как `Log`.

#### Текущая сессия и история чата

- `TaskState::new(path_env, data_dir)` загружает `data_dir/chat-state.json`:
  `ChatEntry` на каждый canonical workspace (`session_id`, `user_prompt`,
  `response`, `attachments`, `cancelled`, `error`, `history` — последние
  100 отправленных запросов; служебный `active_run` не сериализуется).
  У старых файлов без `history` последний `user_prompt` мигрирует в историю.
  Запись атомарная (tmp + rename).
- `run_opencode` для обычного запроса без `extraArgs` создаёт/переиспользует
  сессию через API (`POST /api/session` с `id = session_id` для текущего
  workspace), открывает SSE и отправляет `POST /api/session/{id}/prompt`
  (`delivery: steer`); при наличии вложений они передаются как `file://` URL.
  Сессия сохраняется (`chat_set_session`), а по завершении SSE-потока
  `chat_update_outcome` сохраняет response/ошибку. CLI-ветка с
  `opencode run --session` используется только при заданных `extraArgs`.
- Команды через API используют сохранённый `session_id`: `POST /api/session`
  получает `id = session_id` (если сессия существует — возвращается она же;
  при ошибке выполняется fallback без `id`), затем `session.command` идёт в
  эту же сессию. После успешного `POST .../command` вызывается
  `chat_start_exchange`; по завершении SSE-потока response собирается из
  накопленных текстовых частей и сохраняется `chat_update_outcome`.
- `chat_update_outcome` применяется только если `entry.active_run == run_id`:
  это защищает от гонки «остановить/очистить → сразу новый запрос».
- `clear_chat_state(workspace)` сбрасывает `session_id` и последний обмен
  (следующий запрос создаёт новую сессию OpenCode), но сохраняет `history`.
  `get_chat_state(workspace)` отдаёт `ChatStateView` (включая `session_id`)
  для восстановления последнего запроса/ответа на фронте;
  `get_prompt_history(workspace)` — историю отправленных сообщений.
- `list_opencode_sessions(binary?, workspace?)` запрашивает
  `GET /api/session?parentID=null&archived=false&order=desc&limit=50` с
  `location[directory] = workspace`, сортирует по `time.updated` и помечает
  `active` сессию, совпадающую с сохранённой для workspace.
- `select_chat_session(binary?, workspace?, sessionId)` читает
  `GET /api/session/{id}/message?order=desc&limit=50`, вытаскивает последний
  запрос пользователя (и число файлов) и текст ответов ассистента после него
  (`parse_last_exchange`), сохраняет сессию как текущую для workspace
  (`chat_set_exchange`) и возвращает `ChatStateView`.
- При выходе из приложения активная задача останавливается; уже
  зафиксированные `session_id` и последний завершённый обмен остаются на
  диске.

#### Команды OpenCode (`opencode_api.rs` + API-ветка `opencode.rs`)

- `get_opencode_palette(binary?, workspace?)` поднимает/переиспользует
  приватный сервер приложения (`opencode serve`, пароль из stdout) и
  запрашивает
  `GET /api/command?location[directory]=…` и `GET /api/skill?...` с тем же
  `location`. Возвращает `{ commands: [{ name, description }], skills:
  [{ id, name, description }] }` для текущей рабочей директории.
- Если `run_opencode` получает `command`, задача идёт не через
  `opencode run`, а через HTTP API OpenCode (как TUI):
  1. `POST /api/session` с `title: "/<command>"`, `location.directory = cwd`
     и выбранной моделью (если задана в Snapcode);
  2. подписка на SSE `GET /api/event?types=...` (текст, шаги, инструменты,
     завершение/ошибка/прерывание, `permission.asked`/`permission.replied`);
  3. `POST /api/session/{id}/command` с `{ name, text: arguments, files?,
     skills? }`; файлы передаются как `file://` URL, `@skill-id` из аргументов
     — как `skills: [{ id }]`;
  4. события SSE фильтруются по `sessionID` и переводятся в те же
     `OpenCodeEvent` (`step_start`, `text` с накоплением дельт,
     `tool` с именем/заголовком инструмента, `done`);
  5. `stop_task` для API-задачи вызывает `POST /api/session/{id}/interrupt`.
- Ошибки создания сессии/запуска команды приходят как `Done` с `error`;
  уведомление скрытого окна и обновление трея работают так же, как для CLI.
- `parse_model_ref`, `path_to_file_url`, `derive_tool_title`,
  `extract_api_error` и парсеры палитры покрыты unit-тестами.

#### Остановка задачи

`stop_task` берёт текущий `pid`, выставляет `cancelled = true`, отправляет
`SIGTERM` и запускает watchdog: если процесс не завершился за 2 секунды
(проверяется флаг `exited`, который выставляет waiter после `wait()`),
отправляется `SIGKILL`. Использование `exited` вместо повторного
`kill(pid, 0)` исключает сигнал уже переиспользованному PID.

#### Модели

- `get_current_model(binary, workspace)` запускает
  `opencode debug config` в `cwd` и разбирает массив документов конфигурации
  (`type == "document"`). Ищется модель `build`-агента
  (`info.agents.build.model` или `info.agent.build.model`, поддерживаются
  строка и объект `{providerID, model}`); если её нет — верхнеуровневый
  `info.model`. Последний документ перекрывает предыдущий. Возвращает
  `Option<String>` вида `provider/model`.
- `list_opencode_models` запускает `opencode models` в `spawn_blocking`,
  парсит строки `provider/model` (первый `/` — разделитель провайдера),
  дедуплицирует и кэширует результат в `TaskState::models_cache`.
- `parse_current_model` и `parse_models_output` покрыты unit-тестами.
- `check_opencode_auth(binary?)` запускает `opencode auth list --format json`
  и возвращает `true`, если хотя бы у одного провайдера есть `connections`;
  используется гайдом первого запуска (`parse_auth_has_credentials`, есть
  unit-тест).

#### Скриншоты и вложения

- `capture_screenshot` — async-команда: через `tauri-plugin-shell`
  запускает `/usr/sbin/screencapture -i /tmp/opencode_shot_<ms>.png` и ждёт
  завершения. Если файла нет или он пуст (Esc/нет разрешения) — возвращает
  `null`, предварительно удалив файл.
- `save_temp_image` — сохраняет data URL / base64 из буфера обмена в
  `/tmp/opencode_shot_<ms>.<ext>` (расширение нормализуется, коллизии
  обрабатываются суффиксом).
- `read_image_data_url` — читает локальное изображение (до 30 МБ) и отдаёт
  data URL для превью в webview (без asset-протокола).
- `cleanup_temp_screenshots(paths?)` — удаляет переданные файлы, только если
  они лежат в `/tmp` или `/private/tmp` и имя начинается с `opencode_shot_`;
  без аргументов удаляет все временные скриншоты.

### `src-tauri/src/tray.rs`

- `TrayIconBuilder::with_id("main-tray")` с template-иконкой
  `icons/tray-idle.png` (`.icon_templated(...)`) и меню:
  - `toggle` — «Открыть / Скрыть» (показ/скрытие окна), акселератор
    `CommandOrControl+Shift+Space` — отображается как подсказка хоткея;
  - `screenshot` — «Скриншот в чат», акселератор `CommandOrControl+Shift+S`;
    отправляет фронтенду событие `take-screenshot`, и он запускает тот же
    сценарий, что и глобальный хоткей;
  - `stop` — «Остановить текущую задачу» (`opencode::stop_task`);
  - `settings` — показать окно и отправить событие `open-settings`;
  - `quit` — остановить задачу, удалить временные файлы, `app.exit(0)`.
- `update_tray_shortcuts(toggle, screenshot)` — команда синхронизации:
  обновляет акселераторы пунктов `toggle`/`screenshot` (хранятся в
  `TrayMenuItems`), «красивую» строку хоткея (`⌘⇧Space`) в tooltip трея
  (форматирование `pretty_shortcut`) и текущий tooltip. Вызывается фронтом
  после первичной регистрации хоткеев и после сохранения настроек.
- Левый клик по иконке — показать/сфокусировать окно (клик по status item
  уже снимает фокус с окна и скрывает его по blur, поэтому toggle привёл бы
  к гонке).
- `set_tray_working(app, working)`:
  - всегда использует `set_icon_templated` — `TrayIcon::set_icon` сбрасывает
    macOS template-флаг, и иконка рисуется чёрной на тёмной панели;
  - в рабочем состоянии запускает фоновый поток-пульсацию, чередующий
    `tray-working.png` / `tray-working-alt.png` каждые 550 мс (точка-индикатор
    меняет размер), и обновляет tooltip;
  - по завершении возвращает `tray-idle.png` и tooltip «готов».

Иконки — чёрные с альфой (44×44 px, template): полноразмерная рамка терминала
с `>_` и точка-индикатор внутри консоли в правом верхнем углу (иконка не
уменьшается). macOS сам красит template-иконку (белая на тёмной панели,
тёмная на светлой).

### `src-tauri/src/window.rs`

- `position_window(window, height?)` — центрирует окно на текущем мониторе
  (горизонтально и вертикально), логические координаты через `scale_factor`.
- `show` — центрирует, показывает, фокусирует и шлёт `window-shown`;
  `show_on_startup` показывает окно только один раз (после `frontend_ready`).
- `hide`, `toggle` — скрытие и переключение.
- `set_window_height(height)` — изменяет высоту (720 px ширина) и
  перецентрирует окно; вызывается из анимации высоты на фронте (190 мс,
  easing `1-(1-p)^3`).
- **Layout меню** — `open_menu_space(compactHeight, menuHeight)` и
  `close_menu_space(compactHeight, lift)`:
  - пока нет чата/настроек, окно компактное; для открытия dropdown окно
    временно увеличивается, но карточка остаётся на прежних экранных
    координатах.
  - `open_menu_space`: если под окном достаточно места
    (`monitorBottom - windowTop >= max(compactHeight, menuHeight)`) — окно
    растёт вниз, top-left не меняется, `MenuPlacement { flip_up: false, lift: 0 }`.
    Иначе, если сверху есть ≥ `MENU_LIFT` (440 px) — окно сдвигается вверх на
    440 px и увеличивается на 440 px; фронт добавляет такой же `paddingTop`
    карточке, поэтому карточка остаётся на месте, а popover открывается вверх
    (`MenuPlacement { flip_up: true, lift: 440 }`). Если места нет нигде —
    fallback вниз.
  - `close_menu_space`: при `lift > 0` возвращает окно вниз на `lift` и
    сжимает до `compactHeight`; при `lift == 0` просто сжимает, не меняя
    top-left.
  - Высоты меню, передаваемые фронтом: `workspace: 430`, `model: 540`.
    При открытом чате окно уже 600 px, layout меню не вызывается.
  - `open_settings_window` — создаёт (или показывает) окно `settings`
    560×700 с `WebviewUrl::App("index.html")`, `always_on_top`,
    `visible_on_all_workspaces`, `transparent`, без декораций, `visible(false)`
    + `focused(false)` (свойства overlay применяются до первого показа),
    позиционирует по центру `main` с клампом по границам монитора, затем
    поднимает поверх с ретраями активации. Если окно уже есть — показывает,
    фокусирует и шлёт `settings-shown`.
  - `close_settings_window` — закрывает окно `settings`, возвращает фокус
    `main` и шлёт ему событие `settings-closed`.
  - `configure_overlay_ns_window` / `apply_overlay_properties` /
    `show_overlay_ns_window` / `schedule_activation_retries` — macOS-часть
    overlay: collection behavior, floating level, показ и повторная активация
    `main`/`settings` на главном потоке.
  - Для палитры команд/скиллов (`PromptPalette`) используется тот же механизм:
    `menuHeight = max(520, compactHeight + 360)`; `open_menu_space` вызывается
    до монтирования popover, чтобы избежать мигания позиции. При `flip_up`
    popover открывается над карточкой (`sideOffset = 48`), в раскрытом чате —
    над полем ввода.

## Tauri-команды (IPC)

| Команда | Аргументы | Результат |
| --- | --- | --- |
| `check_opencode` | `binary?: string` | `{ ok, path, message }` |
| `check_opencode_auth` | `binary?: string` | `boolean` (есть ли подключения провайдеров) |
| `check_update` | — | `{ version, notes, date } \| null` (через `tauri-plugin-updater`) |
| `download_update` | — | скачивает обновление в `PendingUpdate`, шлёт `update-progress`, возвращает версию |
| `install_update` | — | устанавливает скачанные байты и перезапускает приложение |
| `set_autostart` / `get_autostart` | `enabled` / — | автозапуск через `tauri-plugin-autostart` (macOS `LaunchAgent`) |
| `get_current_model` | `binary?, workspace?` | `string \| null` |
| `list_opencode_models` | `binary?, workspace?` | `ModelOption[]` |
| `get_opencode_palette` | `binary?, workspace?` | `{ commands: CommandOption[], skills: SkillOption[] }` |
| `get_home_dir` | — | домашняя директория (canonical) |
| `resolve_workspace` | `path` | canonical путь (пусто → home) |
| `frontend_ready` | — | показать окно при первом запуске |
| `run_opencode` | `prompt, displayPrompt?, cwd, files?, model?, extraArgs?, binary?, command?, skills?` | `runId` |
| `stop_opencode` | — | — |
| `get_chat_state` | `workspace` | `ChatStateView \| null` |
| `clear_chat_state` | `workspace` | — |
| `get_prompt_history` | `workspace` | `string[]` |
| `list_opencode_sessions` | `binary?, workspace?` | `SessionSummary[]` |
| `select_chat_session` | `binary?, workspace?, sessionId` | `ChatStateView` |
| `get_session_cards` | `binary?, workspace?` | `ChatCard[]` (все обмены сессии) |
| `save_temp_image` | `data, extension?` | путь в `/tmp` |
| `read_image_data_url` | `path` | data URL |
| `capture_screenshot` | — | путь или `null` |
| `cleanup_temp_screenshots` | `paths?` | — |
| `update_tray_shortcuts` | `toggle, screenshot` | — |
| `open_settings_window` / `close_settings_window` | — | — |
| `set_window_height` | `height` | — |
| `open_menu_space` | `compactHeight, menuHeight` | `{ flip_up, lift }` |
| `close_menu_space` | `compactHeight, lift` | — |
| `show_main_window` / `hide_main_window` / `toggle_main_window` | — | — |

Имена аргументов в JS — camelCase (`extraArgs`, `compactHeight`,
`menuHeight`), Tauri преобразует их в snake_case Rust-параметров.

## События (Rust → Frontend)

| Канал | Payload |
| --- | --- |
| `opencode-event` | `OpenCodeEvent` (см. ниже) |
| `opencode-stream` | сырая строка NDJSON из stdout (для отладки/совместимости) |
| `window-shown` | `()` — окно показано; фронт фокусирует textarea |
| `open-settings` | `()` — из трея; фронт открывает окно настроек |
| `open-setup-guide` | `()` — из окна настроек; `main` открывает гайд настройки OpenCode |
| `update-progress` | `{ downloaded, total, finished }` — прогресс загрузки обновления |

| `settings-closed` | `()` — окно настроек закрыто; `main` возвращает фокус в textarea |
| `settings-shown` | `()` — окно `settings` показано повторно; перечитывает настройки |
| `take-screenshot` | `()` — из пункта трея «Скриншот в чат»; фронт запускает `capture_screenshot` |
| `settings-save-request` | `{ id, settings }` — `settings` → `main`; `main` сохраняет и применяет |
| `settings-save-result` | `{ id, error }` — `main` → `settings`; результат сохранения |

### Локализация

- `src/lib/i18n.tsx` — словари `ru`/`en` с типизированными ключами,
  `translate(lang, key, params)`, `I18nProvider` и хук `useT()`. `App`
  использует локальный `t`/`tr` и оборачивает дерево в `I18nProvider`;
  `SettingsWindow` — свой провайдер по `settings.language`.
- `Settings.language: "ru" | "en"` (по умолчанию `"ru"`), переключатель —
  секция «Язык» в `SettingsDialog`; после сохранения main обновляет
  `settings` и вызывает `set_app_language(language)`.
- `set_app_language` (Rust) обновляет подписи трея (`TrayMenuItems`), tooltip
  и заголовок окна `settings`, а также флаг `LANG_EN`, который используют
  уведомления `opencode.rs` и ошибки `updater.rs`.

`OpenCodeEvent` — serde-тег `kind` в snake_case:

```ts
type OpenCodeEvent =
  | { kind: "started"; run_id: number; pid: number }
  | { kind: "text"; run_id: number; part_id: string; text: string }
  | { kind: "tool"; run_id: number; tool: string; status: string; title: string | null }
  | { kind: "step_start"; run_id: number }
  | { kind: "step_finish"; run_id: number; reason: string | null }
  | { kind: "log"; run_id: number; line: string }
  | { kind: "stderr"; run_id: number; line: string }
  | { kind: "error"; run_id: number; message: string }
  | { kind: "done"; run_id: number; exit_code: number | null; success: boolean; cancelled: boolean; error: string | null };
```

Текст собирается по `part_id`: повторное событие с тем же id заменяет текст
части, новые части добавляются и склеиваются через пустую строку.

## Frontend

### `src/App.tsx`

Состояние:

- окно/меню: `openMenu` (`"workspace" | "model" | "theme" | null`),
  `menuFlipUp`, `menuLift`, `settingsOpen`, `dragging`, `toast`;
- чат: `input`, `attachments`, `userPrompt`, `parts`, `running`, `stopping`,
  `phase` (`idle | thinking | tools`), `activeTool`, `error`, `cancelled`;
- окружение: `settings`, `workspace`, `recentWorkspaces`, `currentModel`,
  `models` (+ loading/error), `binaryStatus`, `shortcutError`.

Ключевые механики:

- **Гидратация**: параллельно читает настройки из store и `get_home_dir`,
  резолвит рабочую директорию (defaultWorkspace → home), проверяет
  `opencode`, показывает окно через `frontend_ready`. После этого запрашивает
  разрешение уведомлений (подавляя blur-hide на время системного диалога).
- **Восстановление чата и папки**: при гидратации рабочая директория берётся
  из `lastWorkspace` (`settings.json`), затем из `defaultWorkspace`, затем
  home; выбранная папка сохраняется в `lastWorkspace` при ручном выборе/
  сбросе и при сохранении настроек. Эффект на `hydrated / workspace` (если
  задача не выполняется) вызывает `get_chat_state(workspace)` и
  восстанавливает `userPrompt`, `response` (как одна part),
  `sentAttachmentCount`, `error` и `cancelled`; окно разворачивается до
  600 px, как при обычном ответе.
- **Новый чат (`+`)**: `clearChat` останавливает задачу, вызывает
  `clear_chat_state` для текущей и целевой (директория по умолчанию)
  директорий, сбрасывает workspace на директорию по умолчанию
  (`manualWorkspaceRef = false`, `lastWorkspace` обновляется) и выставляет
  `skipRestoreRef`, чтобы эффект восстановления не вернул старый чат.
  Смена workspace подхватывает сохранённый чат этой директории. В `submit` в
  `run_opencode` передаётся `displayPrompt` (исходная строка пользователя,
  например `/quick …`).
- **История промптов**: эффект на `hydrated / workspace` вызывает
  `get_prompt_history(workspace)` в `promptHistoryRef`; успешный `submit`
  дописывает запрос в ref (до 100, без подряд идущих дублей). В `PromptInput`
  `↑/↓` в пустом input (или пока идёт листание истории) вызывает
  `handleHistoryNavigate`: `↑` листает историю назад, `↓` — вперёд до
  сохранённого черновика; при непустом вводе стрелки двигают курсор.
- **Вкладки сессий**: `Shift+←/→` переключают на предыдущую/следующую вкладку
  без зацикливания (`selectTab`/`switch_session_tab`); полоса вкладок
  прокручивается горизонтально колесом/трекпадом и перетаскиванием.
- **Карточки сессии**: `Shift+↑/↓` (up — старее, down — новее)
  переключают карточки «промпт + ответ» внутри текущей сессии через
  `navigateCards`/`get_session_cards` (`/api/session/{id}/message` с
  пагинацией, кеш до следующего `submit`/смены чата). `viewedCardIndex = null`
  показывает live-состояние; последняя карточка API, совпадающая с текущим
  `userPrompt`, исключается из истории, чтобы не дублировать live-обмен.
  Клавиши работают и при фокусе в textarea, и глобально через window-listener
  (если нет открытых overlay).
- **Прошлые чаты**: `ChatHistoryMenu` в шапке справа от `+` открывается как
  ещё один anchored-menu (`MenuKind = "history"`), при открытии вызывает
  `list_opencode_sessions`; выбор сессии закрывает меню, останавливает
  активную задачу (если была), вызывает `select_chat_session` и
  восстанавливает полученный `ChatStateView` (запрос, ответ, вложения).
- **Blur-hide**: `getCurrentWindow().onFocusChanged` — при потере фокуса
  (если не активен `suppressBlurUntil`) закрывает открытое меню и вызывает
  `hide_main_window`. Флаг `suppressBlurUntilRef` подавляет скрытие на время
  нативных диалогов (`dialog.open`), `screencapture` и запроса разрешений.
- **Escape**: capture-обработчик `keydown`; если в DOM есть открытый
  dialog/popover/dropdown/tooltip (`data-slot`), событие отдаётся Radix
  (закрывает слой). Иначе — `hide_main_window`.
- **Высота окна**:
  - `chatExpanded = hasResponse` (настройки больше не разворачивают основное
    окно — они живут в отдельном окне `settings`);
  - `targetHeight = chatExpanded ? 600 : compactHeight`, где
    `compactHeight = 126 + (вложения ? 62 : 0) + (textarea выше 40 px)`.
  - анимация вызывает `set_window_height` на каждом кадре;
  - если открыто меню при компактном окне, анимация не запускается — layout
    меню управляется `open_menu_space`/`close_menu_space`.
- **Автообновление**: `src-tauri/src/updater.rs` (`tauri-plugin-updater`):
  endpoint — `releases/latest/download/latest.json` GitHub Releases, pubkey в
  `tauri.conf.json`. Main-окно через 4 с после гидратации один раз вызывает
  `check_update` и при наличии версии показывает иконку в шапке;
  `SettingsDialog` при открытии проверяет обновления, показывает статус и
  кнопку «Проверить обновления»: она превращается в прогресс-бар
  (`download_update`, прогресс через `update-progress`), затем в кнопку
  «Установить X.Y.Z» (`install_update`, затем `app.restart()`). Пункт трея «Проверить
  обновления…» открывает настройки. Локальный `pnpm release` собирает universal-сборку, подписывает
  её (`TAURI_SIGNING_PRIVATE_KEY`) и генерирует `latest.json`.
- **Окно настроек**: `openSettings` закрывает меню/палитру, подавляет
  blur-hide на время открытия и вызывает `open_settings_window`. Пункт трея
  `open-settings` и кнопки в шапке используют этот же путь. Основное окно
  слушает `settings-save-request`, вызывает `handleSaveSettings` (сохраняет в
  store, обновляет settings/тему/шрифт, рабочую директорию, хоткеи и трей) и
  отвечает `settings-save-result` в окно `settings`.
- **Окно `settings`** (`src/main.tsx` выбирает `SettingsWindow` по label окна
  или `?settings`): самостоятельно читает настройки из store, применяет тему
  и шрифт, подтягивает текущую модель, рендерит `SettingsDialog` как карточку
  без Radix Dialog и отправляет сохранение в `main` через
  `settings-save-request`. `Esc`, крестик, «Отмена» или успешное сохранение
  вызывают `close_settings_window`.
- **Меню**: `handleMenuOpenChange(kind, open)` — единая точка:
  - open: грузит модели (для `model`), при компактном окне вызывает
    `open_menu_space`, сохраняет `flip_up/lift`, затем выставляет `openMenu`;
  - close: сбрасывает `openMenu`, `menuLift=0`, вызывает `close_menu_space`;
  - `closeOpenMenuRef` используется из blur/`open-settings`/Escape-путей.
- **Гайд первого запуска**: `checkSetup` проверяет бинарник
  (`check_opencode`), текущую модель (`get_current_model`) и при её отсутствии
  авторизацию (`check_opencode_auth`). Если бинарник не найден или нет ни
  авторизации, ни модели — открывается `SetupGuide` (окно разворачивается до
  600 px, чат и поле ввода скрываются) с шагами установки, `opencode auth
  login` и кнопкой «Проверить снова». Повторно гайд открывается из меню папки
  («Как настроить OpenCode») или из окна настроек (событие
  `open-setup-guide`). «Продолжить без настройки» закрывает гайд до
  следующего запуска (`setupDismissedRef`).
- **Модели**: эффект на `hydrated / workspace / opencodePath` вызывает
  `checkSetup` (он же обновляет `get_current_model`). Список `list_opencode_models`
  загружается лениво при открытии меню модели и кешируется по
  `binary|workspace` (`modelsKeyRef`); ошибки показываются в поповере с
  кнопкой «Повторить». Это убирает лишний `opencode`-подпроцесс на старте и
  при смене папки.
- **Команды и скиллы**: `get_opencode_palette` также вызывается лениво —
  при открытии палитры (`openPromptPalette`) или при отправке запроса,
  начинающегося с `/` (`submit` дожидается загрузки). Результат кешируется по
  `binary|workspace` в `paletteDataRef`/`paletteKeyRef` и сбрасывается при
  смене папки или бинарника (без запуска подпроцесса).
  `detectPalette(value, caret)` в `PromptPalette.tsx` распознаёт `/query`
  в начале ввода (команды) и `@query` после пробела/в начале (скиллы);
  `handlePromptChange` открывает popover с ожиданием layout-пространства
  окна, `handlePaletteKeyDown` обрабатывает `↑/↓/Enter/Tab/Escape` до
  отправки из `PromptInput`. Выбор вставляет `/имя ` или `@id ` в textarea.
  При отправке `submit` ищет самое длинное совпадение `/имя` в списке команд,
  извлекает аргументы и `@skill-id` (передаёт их в `run_opencode` как
  `command`/`skills`); обычные запросы со ссылкой `@id` уходят в CLI без
  изменений. При открытой палитре `Escape` закрывает её (и возвращает окно),
  не скрывая окно.
- **Стриминг без лишних ререндеров**: события `text` приходят на каждый
  токен; они пишутся в `partsRef` и сбрасываются в React-state не чаще раза
  в 70 мс (`schedulePartsFlush`), при `document.hidden` обновления не
  планируются вовсе (flush по `visibilitychange` / `done`), а по `done` буфер
  сбрасывается немедленно. `replaceParts` (restore/новый запрос/очистка)
  отменяет отложенный таймер. Итог: Markdown перепарсивается ~14 раз/с вместо
  сотен раз в секунду, а скрытое окно не тратит CPU на стриминг.
- **Вложения**: `addAttachment(path, temp)` читает превью через
  `read_image_data_url`; временные файлы регистрируются в `createdTempRef`
  и удаляются при удалении чипа, очистке чата и выходе.
- **Drag-and-drop**: `getCurrentWebview().onDragDropEvent`, фильтр по
  расширениям изображений, оверлей «Отпустите изображение…».
- **Копирование**: `navigator.clipboard.writeText` с fallback на
  `textarea + execCommand`.
- **Версия в настройках**: `vite.config.ts` подставляет `__APP_VERSION__` из
  `package.json` (define); `SettingsDialog` показывает `Версия X.Y.Z` в левой
  части нижней панели.
- **Тема**: строго монохромная палитра (`src/tokens.css`, подключается из `src/index.css`): белый, чёрный и
  оттенки серого (включая `destructive`, `chart-*` и подсветку `hljs`).

### `src/components/`

- `ModelPicker.tsx` — кнопка в шапке (`Cpu` + короткое имя модели + chevron)
  и `Popover` + `Command`:
  - группа «По умолчанию»: «Как в OpenCode · Сейчас: …» → сохраняет
    `model = ""`;
  - группы по провайдерам (красивые имена для opencode/opencode-go/openai/…),
    поиск по `id + провайдер`, галочка выбранной модели;
  - `side` (`top`/`bottom`) приходит из `App` (layout меню); при `top`
    `sideOffset = 16`, чтобы не перекрывать карточку;
  - состояния загрузки/ошибки.
- `ChatHistoryMenu.tsx` — иконка истории справа от `+` (`Popover` +
  `Command`): поиск по прошлым чатам, название, локальное время последнего
  обновления, галочка текущей сессии, spinner при переключении, skeleton
  загрузки и ошибка с «Повторить».
- `SessionSearchMenu.tsx` — иконка лупы между `+` и историей: `Popover` +
  `Command` с `shouldFilter={false}` и контролируемым запросом; заголовки и
  папки ищет `lib/sessionSearch.ts` (fuzzy с ограниченным расстоянием
  Дамерау–Левенштейна), а промпты/ответы — команда `search_session_content`
  (стриминговый grep по `session_message` и `session_part` из
  `~/.local/share/opencode/opencode.db` через `sqlite3` read-only, без
  загрузки всей базы в память; сниппеты и число совпадений). Результаты
  объединяются, выбор пункта открывает сессию через `select_chat_session`.
- `FontSelect.tsx` — combobox шрифтов в настройках (`Popover` + `Command`,
  поиск по списку); список семейств отдаёт команда `list_font_families`
  (`fonts.rs`, CoreText `CTFontManagerCopyAvailableFontFamilyNames`).
- `PromptInput.tsx` — превью вложений, кнопки камеры/скрепки, textarea с
  автоувеличением (40–140 px), отправка `Enter` / `Shift+Enter`, вставка
  изображений из буфера, история промптов `↑/↓` в пустом поле
  (`onHistoryNavigate`), карточки сессии `Shift+↑/↓` (`onCardNavigate`),
  вкладки `Shift+←/→` (`onTabNavigate`).
  Иконки и textarea выровнены по первой строке
  (`items-start` + `.prompt-tool-btn` с отступом
  `calc(font-size * 0.725 - 6px)`). При `paletteActive` получает клавиши
  палитры команд/скиллов. Placeholder подсказывает `/` и `@`.
- `PromptPalette.tsx` — поиск и список команд (`Terminal`) / скиллов
  (`Sparkles`) с описаниями, состояниями загрузки/ошибки/пустого результата и
  подсказкой клавиш; до 60 скиллов без запроса и до 100 с фильтром.
- `Markdown.tsx` — `react-markdown` + `remark-gfm` + `rehype-highlight`;
  кастомный `pre` с шапкой языка и кнопкой «Копировать код»; ссылки
  открываются через `@tauri-apps/plugin-shell` (`open`), таблицы в
  горизонтальном скролле. Компонент грузится лениво (`React.lazy`) отдельным
  чанком ~330 КБ: тяжёлый стек markdown/highlight.js не парсится на старте
  компактного окна и в окне настроек. Пока чанк грузится, показывается
  plain-text fallback (`whitespace-pre-wrap`).
- `CopyButton.tsx` — вынесенная кнопка копирования (используется и в `App`,
  и в `Markdown`), чтобы `App` не тянул markdown-стек ради кнопки.
- `SetupGuide.tsx` — пошаговый гайд настройки OpenCode (установка CLI,
  `opencode auth login`, статусы бинарника/авторизации/модели, кнопки
  «Проверить снова», «Настройки», «Продолжить без настройки»).
- `SettingsDialog.tsx` — форма с локальным черновиком; при открытии
  синхронизирует `settings` и проверяет бинарник. Поля: директория, модель,
  флаги, путь к бинарнику (+ «Проверить»), кнопка «Как настроить OpenCode»
  (закрывает настройки и открывает гайд в основном окне), хоткеи, тема, размер
  шрифта (`−`/`+`/число, 11–20) и семейство шрифта; внизу — версия приложения.
  Хоткеи задаются записью сочетания: клик по всему блоку с иконкой карандаша включает режим
  `recordingHotkey`, capture-listener `keydown` на `window` преобразует
  `event.code` + модификаторы в accelerator (`CommandOrControl+Shift+K`),
  `Esc` отменяет запись; при открытом диалоге `Esc` не закрывает окно.
  Сохранение нормализует значения и возвращает ошибку, если не удалось
  зарегистрировать хоткеи (диалог остаётся открытым).
- `ui/skeleton.tsx` + `lib/useDelayedFlag.ts` — скелетоны загрузки: в ответе
  skeleton появляется только если первый текст не пришёл за 600 мс
  (`useDelayedFlag`), затем мгновенно сменяется стримингом; skeleton-строки
  также показываются при загрузке списка команд, моделей и окна настроек.
- `ui/*` — сгенерированные компоненты shadcn/ui (Radix): Button, Input,
  Textarea, Dialog, Popover, Command, DropdownMenu, Tooltip, Badge,
  ScrollArea, Separator, InputGroup.

### Типографика и темы (`src/tokens.css` + `src/index.css`)

- CSS-переменные на `:root` и `.dark` в `src/tokens.css`:
  - `--app-font-family` (по умолчанию `"JetBrainsMono Nerd Font",
    "JetBrainsMono NF", "JetBrains Mono", ui-monospace, …`);
  - `--app-font-size` (по умолчанию `14px`).
  `App` обновляет их из настроек (`settings.fontFamily`, `settings.fontSize`).
- `--font-sans` и `--font-mono` в `@theme inline` указывают на
  `var(--app-font-family)` — шрифт применяется ко всему UI, Markdown и коду.
- Классы масштабирования: `.fs-app`, `.fs-code`, `.fs-ui-lg/md/ui/sm/xs`
  считаются от `--app-font-size` (например, `.fs-ui` = base − 1.5 px).
  Префикс `fs-*` выбран намеренно: `tailwind-merge` считает классы `text-*`
  текстовыми/цветовыми и вырезает незнакомые из `cn()`.
- Для примитивов shadcn без наших классов: `.group\/button` (базовый класс
  `Button`, т.к. `data-slot` перезаписывается триггерами Tooltip/Popover),
  `[data-slot="command-input"]`, `[data-slot="command-empty"]`,
  `[data-slot="tooltip-content"]`.
- Markdown использует `var(--app-font-size)` для основного текста, `em` —
  для заголовков/инлайн-кода, `calc(base - 2px)` — для таблиц и блоков кода.
- Темы: `.dark` на `<html>` (system/dark/light); фон/тень карточки —
  `.spotlight-card` через токены `--spotlight-*` (`color-mix` + `backdrop-filter`).
- Подсветка кода — собственные правила `.hljs-*` в оттенках серого через
  токены `--hljs-*`, без импорта внешней темы.

### Настройки (`src/lib/settings.ts`)

```ts
interface Settings {
  defaultWorkspace: string;      // "" → домашняя директория
  lastWorkspace: string;         // последняя рабочая папка (восстанавливается при запуске)
  model: string;                 // "" → «Как в OpenCode», иначе --model
  extraArgs: string;             // дополнительные флаги CLI
  hotkeyToggle: string;          // "CommandOrControl+Shift+Space"
  hotkeyScreenshot: string;      // "CommandOrControl+Shift+S"
  theme: "system" | "dark" | "light";
  opencodePath: string;          // "" → автопоиск
  recentWorkspaces: string[];    // до 5 путей
  fontSize: number;              // 11..20, по умолчанию 14
  fontFamily: string;            // "JetBrainsMono Nerd Font"
}
```

### Загрузка чанков и производительность

- `src/main.tsx` лениво импортирует `App` и `SettingsWindow`: окно настроек не
  парсит код основного окна, а основное окно — код настроек; общий вендор
  (~335 КБ) и CSS общие. Главный чанк приложения — ~116 КБ, markdown — ~331 КБ
  (лениво), окно настроек — ~16 КБ.
- В `index.css` убрано `text-rendering: optimizeLegibility` и уменьшен
  `backdrop-filter` карточки (`blur(20px) saturate(1.3)`) — меньше работы GPU
  при каждом кадре.
- В простое нет таймеров, polling и rAF-циклов; все таймеры (`toastTimerRef`,
  `partsFlushTimerRef`, таймер копирования, сохранения настроек) очищаются
  при размонтировании/закрытии.

Хранилище — `tauri-plugin-store`, файл `settings.json` в app data dir
(`~/Library/Application Support/com.dmitriy-zverev.snapcode/`), значение
под ключом `settings`. `sanitizeSettings` при загрузке отбрасывает
некорректные значения, клампит размер шрифта и дедуплицирует историю.
`mutateSettings` в `App` обновляет state и сохраняет на диск.

## Tauri capabilities (`src-tauri/capabilities/default.json`)

Окна `main` и `settings` получают:

- `core:default`
- `dialog:default`
- `shell:default` (открытие внешних ссылок через `plugin-shell`)
- `store:default`
- `notification:default`
- `global-shortcut:allow-register`, `allow-unregister`,
  `allow-unregister-all`, `allow-is-registered`

Кастомные команды Rust не требуют отдельных разрешений.

## Тесты и проверка

- `cargo test` — 17 unit-тестов: сборка аргументов (включая `--session`),
  разбор флагов, перевод NDJSON-событий (`text`, `tool`, unknown),
  `expand_tilde`, парсинг `opencode debug config` (build-агент, fallback на
  top-level model), `opencode models`, парсеры палитры команд/скиллов,
  `file://` URL, ошибки API, сохранение/загрузку/очистку `chat-state.json` и
  разбор `opencode auth list --format json`.
- `cargo test real_opencode_smoke -- --ignored` — реальный `opencode run`
  с запросом «Say OK and nothing else» и проверкой текста в событиях.
- `cargo test real_models_smoke -- --ignored` — реальные `debug config` /
  `models` через найденный бинарник.
- `pnpm build` — `tsc` (strict, `noUnusedLocals`) + Vite production build.
- `pnpm smoke:engine` — офлайн smoke-тест staged/bundled бинарника движка
  (версия, managed-профиль, auth list, models, NDJSON-стриминг через локальный
  stub-провайдер). Процесс обновления пина и локальный релиз — см.
  [`docs/engine-updates.md`](engine-updates.md).
- UI-потоки (меню, настройки, вложения, стоп, скролл, копирование, темы,
  выравнивание, направление меню) проверялись в Playwright с мок-реализацией
  Tauri IPC, а критичные сценарии (реальный ответ `opencode`, остановка,
  фоновая работа при скрытом окне, неизменность позиции окна при открытии
  меню, показ Snapcode и окна настроек поверх полноэкранного приложения на
  том же Space с фокусом в textarea) — на реальном Tauri-приложении.
