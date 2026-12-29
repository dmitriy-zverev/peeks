# Snapcode

Нативное macOS-приложение (Tauri v2 + React + TypeScript) — минималистичный
плавающий клиент для локального CLI-агента `opencode` в стиле Spotlight / Raycast.

## Возможности

- **Плавающее окно без рамок** с прозрачным фоном, скруглёнными углами и
  адаптивной высотой: компактная строка ввода → разворачивается до ~600 px,
  когда идёт генерация или есть ответ.
- **Живёт в Menu Bar** (`ActivationPolicy::Accessory`, без иконки в Dock).
  Template-иконка (белая на тёмной панели) с точкой-индикатором: точка
  пульсирует, пока агент работает в фоне.
- **Глобальные хоткеи** (настраиваемые, по умолчанию):
  - `⌘⇧Space` — открыть / скрыть окно и сфокусировать ввод;
  - `⌘⇧S` — интерактивный скриншот (`screencapture -i`) с прикреплением
    превью к запросу. `Esc` при выборе области отменяет скриншот.
- **Работа в фоне**: окно скрывается по `Esc` или клику мимо, но процесс
  `opencode` продолжает работу. По завершении приходит системное уведомление,
  а результат ждёт в окне.
- **Стриминг ответа** из `opencode run --format json`: текст, статусы
  «Думает…» / «Выполняет команды…», название активного инструмента.
- **Markdown** с GFM, подсветкой синтаксиса, кнопками «Копировать код» и
  «Скопировать ответ».
- **Вложения**: скриншот области, выбор файлов, вставка изображения из буфера
  (`⌘V`), drag-and-drop. Пути передаются в `opencode` через `--file`.
- **Рабочие директории**: выбор папки, история последних 5 директорий,
  директория по умолчанию из настроек.
- **Выбор модели прямо в шапке окна**: поиск по списку `opencode models`,
  группировка по провайдерам. По умолчанию используется текущая модель из
  настроек OpenCode пользователя (из `agents.build.model` / `model` в
  `opencode debug config`); выбор конкретной модели сохраняется как `--model`.
- **Настройки** (`tauri-plugin-store`): дефолтная директория, модель
  (`--model`), дополнительные флаги CLI, путь к `opencode`, хоткеи, тема
  (системная / тёмная / светлая), размер шрифта (по умолчанию 14 px,
  11–20 px) и семейство шрифта (по умолчанию `JetBrainsMono Nerd Font`,
  должен быть установлен в системе).
- **Остановка задачи** кнопкой «Стоп» в шапке или из меню трея
  (`SIGTERM`, затем `SIGKILL`).
- **Автоочистка** временных файлов `/tmp/opencode_shot_*` при очистке чата и
  выходе из приложения.
- **Поиск `opencode`** с учётом PATH из login-shell (`/bin/zsh -l`), плюс
  ручной путь к бинарнику в настройках.

> Для скриншотов macOS может запросить у Snapcode разрешение
> «Запись экрана» (System Settings → Privacy & Security → Screen Recording).
> Без него `screencapture` вернёт пустой файл, и приложение просто ничего не
> прикрепит.

## Стек

- Tauri v2 (Rust), React 19, TypeScript, Vite, Tailwind CSS v4, shadcn/ui
- Плагины Tauri: `global-shortcut`, `shell`, `dialog`, `store`, `notification`
- `react-markdown`, `remark-gfm`, `rehype-highlight`

## Разработка

Требования: macOS с Command Line Tools, Rust (`~/.cargo/bin`), pnpm, Node 20+,
установленный `opencode` (v2.x, поддерживается `opencode run --format json`) или
путь к нему в настройках.

```bash
pnpm install
pnpm tauri dev      # запуск в dev-режиме
pnpm tauri build    # сборка .app и .dmg в src-tauri/target/release/bundle
```

Проверки:

```bash
pnpm build                                   # tsc + vite build
cd src-tauri && cargo test                   # unit-тесты Rust
```

## Структура

```
src/
  App.tsx                    # окно, состояние чата, хоткеи, трей-события
  components/
    Markdown.tsx             # markdown + блоки кода + копирование
    PromptInput.tsx          # textarea, вложения, drag-and-drop
    SettingsDialog.tsx       # окно настроек
    ui/                      # shadcn/ui компоненты
  lib/
    opencode.ts              # типы событий, утилиты
    settings.ts              # настройки + tauri-plugin-store
src-tauri/
  src/lib.rs                 # сборка Tauri, плагины, cleanup на выходе
  src/opencode.rs            # запуск/стриминг/остановка opencode, скриншоты
  src/tray.rs                # иконка и меню в Menu Bar
  src/window.rs              # позиционирование, показ/скрытие окна
  capabilities/default.json  # разрешения плагинов
```
