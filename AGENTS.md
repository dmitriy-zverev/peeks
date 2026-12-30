## GitHub-facing text: English only

- Everything published on GitHub is written in English: `README.md`, release titles and release notes, GitHub Issues and PR titles/descriptions/comments, commit messages, and public docs under `docs/`.
- App UI copy stays bilingual through `src/lib/i18n.tsx` (ru/en); this rule applies to GitHub-facing text, not the in-app interface.

## Agent skills

### Issue tracker

Issues live in GitHub Issues (`dmitriy-zverev/snapcode`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at repo root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.

## Версионирование и релизы

- Не бампать версию на каждое отдельное изменение. Patch-версию (например, `0.3.2` → `0.3.3`) и релиз выпускать, когда с прошлого релиза набралось **от трёх изменений** (фич или фиксов); после релиза счётчик начинается заново.
- Если пользователь явно просит выпустить версию раньше — выпустить по его просьбе, даже если изменений меньше трёх.
- Бамп версии затрагивает `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` и версию в `README.md`; коммит — `chore: release vX.Y.Z`, затем тег `vX.Y.Z`.
- GitHub-facing текст релиза (название, заметки, коммиты) — на английском.

## Дизайн: только токенная система

- Все визуальные значения берутся из токенной системы проекта в `src/tokens.css` (подключается из `src/index.css`): семантические CSS-переменные (`--background`, `--foreground`, `--primary`, `--muted`, `--border`, `--ring`, `--radius*`), типографика `--app-font-size` / `--app-font-family` и классы `fs-*`, а также готовые компоненты `src/components/ui/*`.
- Не хардкодить в компонентах цвета, тени, радиусы, размеры шрифтов и прочие визуальные константы. Если нужного значения нет — сначала добавить токен в `:root` / `.dark` (или `@theme inline`), затем использовать его.
- Светлая и тёмная темы — только через `.dark` и семантические токены; отдельные цветовые ветки в JSX не добавлять.
- Отступы и размеры — из стандартной шкалы Tailwind; произвольные `[...]`-значения допустимы только для размеров окна/позиционирования, которые нельзя выразить токеном.
- UI-копия через `src/lib/i18n.tsx`: русский и английский; новые строки добавлять в оба словаря и брать через `useT()`/`translate()`. Изменения проверять в светлой и тёмной теме и на ширинах 360–1440 px.

## Производительность: минимум CPU и RAM

- Приложение должно быть максимально лёгким: минимизировать потребление CPU и ОЗУ как в простое, так и во время работы.
- В простое не должно быть постоянных таймеров, polling, `requestAnimationFrame`, бесконечных CSS/JS-анимаций и фоновых циклов. Любые интервалы и анимации запускаются только по событию и обязательно останавливаются при скрытии окна, завершении операции и размонтировании компонента.
- Тяжёлые операции (`opencode`, HTTP/SSE, парсинг больших JSON, файловые операции) выполнять асинхронно/вне UI-потока и main thread macOS; не блокировать интерфейс.
- Не копить данные в памяти: ограничивать буферы, историю и кэши, освобождать подписки, слушатели, таймеры, временные файлы и процессы при закрытии/очистке/выходе.
- Стриминг обрабатывать инкрементально; избегать лишних ререндеров React — обновлять только изменившуюся часть, мемоизировать тяжёлые вычисления и стабильные колбэки, не перерисовывать всё дерево на каждый delta.
- Не добавлять зависимости, фоновые процессы и постоянные подписки без необходимости; предпочитать нативные и лёгкие решения.
- Любую новую фичу проверять на отсутствие постоянной нагрузки в idle и на отсутствие регрессий CPU/RAM во время стриминга (Activity Monitor / Instruments).
