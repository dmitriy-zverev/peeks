import * as React from "react";

export type Language = "ru" | "en";

export type TranslationParams = Record<string, string | number>;

const en = {
  "common.copy": "Copy",
  "common.copied": "Copied",
  "common.copyCode": "Copy code",
  "common.codeCopied": "Code copied",
  "common.copyAnswer": "Copy answer",
  "common.answerCopied": "Answer copied",
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.retry": "Retry",
  "common.close": "Close",
  "common.settings": "Settings",

  "app.saveSettingsError": "Failed to save settings: {error}",
  "app.ready": "OpenCode is ready",
  "app.pickImagesTitle": "Choose images",
  "app.pickImagesFilter": "Images",
  "app.pasteImageError": "Failed to paste image: {error}",
  "app.pickWorkspaceTitle": "Choose working directory",
  "app.hotkeyToggleLabel": "Window toggle hotkey",
  "app.hotkeyScreenshotLabel": "Screenshot hotkey",
  "app.hotkeyDuplicate":
    "Window toggle and screenshot hotkeys must be different",
  "app.defaultWorkspaceError": "Default directory is unavailable: {error}",
  "app.folderFallback": "Folder",
  "app.phaseThinking": "Thinking…",
  "app.phaseTools": "Running commands…",
  "app.workspaceAria": "Choose working directory",
  "app.searchWorkspaces": "Search recent directories…",
  "app.noWorkspaces": "No matching directories",
  "app.groupRecent": "Recent",
  "app.groupActions": "Actions",
  "app.chooseFolder": "Choose folder…",
  "app.setupGuideItem": "How to set up OpenCode",
  "app.defaultWorkspaceItem": "Default directory",
  "app.opencodeNotFound": "opencode not found",
  "app.opencodeNotFoundHint": "Set the opencode binary path in Settings.",
  "app.hotkeyErrorAria": "Hotkey error",
  "app.stop": "Stop",
  "app.stopping": "Stopping…",
  "app.updateAvailableAria": "Update {version} available",
  "app.updateTooltip": "Update {version} available. Open Settings",
  "app.newChatAria": "New chat",
  "app.newChatTooltip": "New chat (⌘N). Clears history and resets folder",
  "app.searchSessionsAria": "Search sessions",
  "app.searchSessionsTooltip": "Search sessions (⌘F)",
  "app.searchSessionsPlaceholder": "Search sessions…",
  "app.noSessionsFound": "No sessions found",
  "app.searchingContent": "Searching prompts and answers…",
  "app.sessionsLoading": "Loading sessions…",
  "app.chatHistoryAria": "Chat history",
  "app.chatHistoryTooltip": "Past chats (⌘H)",
  "app.searchChats": "Search chats…",
  "app.groupChats": "Chats",
  "app.noChats": "No past chats yet",
  "app.chatsLoading": "Loading chats…",
  "app.chatUntitled": "Untitled",
  "app.settingsAria": "Settings",
  "app.photoBadge": "+{count} photos",
  "app.expandPrompt": "Show full prompt",
  "app.collapsePrompt": "Collapse prompt",
  "app.toolCommands": "Running commands:",
  "app.noTextResponse": "OpenCode finished without a text response.",
  "app.stopped": "Task stopped.",
  "app.stoppedByUser": "Generation stopped by user.",
  "app.dropOverlay": "Drop image to attach",
  "app.autostartError": "Failed to change launch at login: {error}",

  "settings.title": "Snapcode Settings",
  "settings.subtitle":
    "Working directory, model, hotkeys and appearance. Settings are saved to disk.",
  "settings.closeAria": "Close settings",
  "settings.defaultWorkspace": "Default working directory",
  "settings.choose": "Choose…",
  "settings.defaultWorkspaceHint":
    "Used on startup until you pick another folder in the current session. Empty means the home directory.",
  "settings.model": "Default model",
  "settings.modelHint":
    "You can also pick a model in the window header. Empty uses the current model from OpenCode settings",
  "settings.modelNow": " (now: {model})",
  "settings.flags": "Extra CLI flags",
  "settings.flagsHint":
    "For example, --auto to auto-approve tools or --agent build.",
  "settings.binary": "opencode binary path",
  "settings.binaryPlaceholder": "Auto-detect",
  "settings.check": "Check",
  "settings.found": "Found: {path}",
  "settings.binaryHint":
    "GUI apps don't read .zshrc, so Snapcode loads PATH through the login shell. You can also set the path manually.",
  "settings.setupGuideLink": "How to set up OpenCode",
  "settings.hotkeys": "Hotkeys",
  "settings.hotkeyToggle": "Window toggle",
  "settings.hotkeyScreenshot": "Screenshot to chat",
  "settings.hotkeyRecording": "Press shortcut…",
  "settings.hotkeyCancelAria": "Cancel recording: {label}",
  "settings.hotkeyAssignAria": "Assign hotkey: {label}",
  "settings.hotkeyHint":
    "Click the shortcut field and press a key combination (e.g. ⌘⇧Space). Esc cancels recording. Window toggle and screenshot shortcuts must differ.",
  "settings.theme": "Theme",
  "settings.themeSystem": "System",
  "settings.themeDark": "Dark",
  "settings.themeLight": "Light",
  "settings.font": "Font",
  "settings.fontSize": "Font size",
  "settings.decreaseAria": "Decrease font size",
  "settings.increaseAria": "Increase font size",
  "settings.fontSizeDefault": "default {size} px",
  "settings.fontSizeHint":
    "Size of response text, input field and UI elements ({min}–{max} px).",
  "settings.fontFamily": "Font family",
  "settings.fontFamilySearch": "Search font…",
  "settings.fontFamilyEmpty": "No fonts found",
  "settings.fontFamilyLoading": "Loading fonts…",
  "settings.fontFamilyHint":
    "Defaults to JetBrainsMono Nerd Font (JetBrains Nerd Font). The font must be installed on your system.",
  "settings.language": "Language",
  "settings.hotkeyRequired": "Set both hotkeys",
  "settings.version": "Version {version}",
  "settings.updateChecking": "Checking for updates…",
  "settings.updateLatest": "Up to date",
  "settings.updateAvailable": "{version} available",
  "settings.updateInstall": "Update",
  "settings.updateDownloading": "Downloading… {percent}%",
  "settings.updateInstalling": "Installing…",
  "settings.updateFailed": "Update check failed",
  "settings.updateRetryAria": "Retry update check",
  "settings.updateCheck": "Check for updates",
  "settings.updateReady": "Install {version}",
  "settings.helpAria": "More info",
  "settings.launchAtLogin": "Launch at login",
  "settings.launchAtLoginHelp":
    "Snapcode starts automatically in the background when you log in to macOS and lives in the menu bar.",
  "settings.themeHelp":
    "System follows the macOS appearance. All themes are monochrome: white, black and shades of gray.",
  "settings.languageHelp":
    "Language of the interface, tray menu, notifications and hotkey hints.",
  "settingsWindow.closedError": "Settings window closed",
  "settingsWindow.timeoutError": "Snapcode did not respond to saving settings",
  "settingsWindow.pickTitle": "Choose working directory",

  "setup.title": "OpenCode setup",
  "setup.intro":
    "Snapcode runs on top of local OpenCode. This is a one-time terminal setup; after that everything works from the window via hotkey.",
  "setup.closeAria": "Close guide",
  "setup.step1Title": "Install the OpenCode CLI",
  "setup.brew": "With Homebrew:",
  "setup.installScript": "or with the install script:",
  "setup.step1Hint":
    "Verify: opencode --version. If the binary is not in PATH, set its path in Settings.",
  "setup.step2Title": "Connect a provider and model",
  "setup.authIntro": "Sign in to OpenCode: the token is stored locally:",
  "setup.authHint":
    "Pick a provider or OpenCode subscription and follow the prompts. Check access: opencode auth list. Local models and custom providers are configured in ~/.config/opencode/opencode.json.",
  "setup.step3Title": "Verify in Snapcode",
  "setup.step3Hint":
    "Click “Check again”. When ready, the guide closes and you can send your first prompt. / commands and @ skills are picked up automatically.",
  "setup.binaryLabel": "opencode binary",
  "setup.checking": "checking…",
  "setup.foundShort": "found",
  "setup.notFoundShort": "not found",
  "setup.authLabel": "Authentication",
  "setup.authConnected": "connected",
  "setup.authMissing": "not connected; run opencode auth login",
  "setup.modelLabel": "Current model",
  "setup.modelDefault": "uses OpenCode default model",
  "setup.continueWithout": "Continue without setup",
  "setup.recheck": "Check again",
  "setup.copyCommand": "Copy command",

  "input.removeAria": "Remove {name}",
  "input.removeTitle": "Remove",
  "input.screenshotAria": "Screenshot region",
  "input.screenshotTooltip": "Screenshot region ({shortcut})",
  "input.attachAria": "Attach image",
  "input.attachTooltip": "Attach image",
  "input.placeholderMissing": "opencode not found. Open Settings",
  "input.placeholder": "Ask OpenCode… (/ for commands, @ for skills)",
  "input.textareaAria": "Prompt to OpenCode",
  "input.cardPositionAria": "Card {current} of {total}",
  "input.cardPositionTooltip": "Card {current} of {total}\nShift+arrows: switch",
  "input.sendAria": "Send",
  "input.sendBusyTooltip":
    "OpenCode is working. Wait for the response or press Stop",
  "input.sendTooltip":
    "Send: Enter\nNew line: Shift+Enter\nPrompt history: ↑/↓ in empty input\nSession cards: Shift+arrows",
  "input.stopping": "Stopping task…",

  "palette.commandsTitle": "OpenCode commands",
  "palette.skillsTitle": "OpenCode skills",
  "palette.hint": "/ for commands, @ for skills",
  "palette.loading": "Loading list…",
  "palette.noCommand": "No command found",
  "palette.noSkill": "No skill found",
  "palette.footer": "↑↓ select, Enter insert, Esc close",
  "palette.more": "Showing {shown} of {total}. Refine your query",

  "model.placeholder": "OpenCode model",
  "model.titleSelected": "Model: {id}",
  "model.titleDefault": "As in OpenCode: {model}",
  "model.titleFallback": "OpenCode default model",
  "model.aria": "Model: {name}",
  "model.defaultOption": "default",
  "model.search": "Search models…",
  "model.groupDefault": "Default",
  "model.asOpenCode": "As in OpenCode",
  "model.now": "Now: {model}",
  "model.currentConfig": "Current OpenCode settings",
  "model.loading": "Loading models…",
  "model.empty": "No model found",
  "model.refreshing": "Refreshing list…",

  "markdown.code": "code",

  "tool.bash": "Running command",
  "tool.glob": "Searching files",
  "tool.grep": "Searching code",
  "tool.read": "Reading file",
  "tool.write": "Writing file",
  "tool.edit": "Editing file",
  "tool.apply_patch": "Editing file",
  "tool.webfetch": "Fetching page",
  "tool.websearch": "Searching the web",
  "tool.task": "Running subtask",
  "tool.todowrite": "Updating plan",
  "tool.todoread": "Reading plan",
  "tool.question": "Asking a question",
} as const;

export type TranslationKey = keyof typeof en;

const ru: Record<TranslationKey, string> = {
  "common.copy": "Копировать",
  "common.copied": "Скопировано",
  "common.copyCode": "Копировать код",
  "common.codeCopied": "Код скопирован",
  "common.copyAnswer": "Скопировать ответ",
  "common.answerCopied": "Ответ скопирован",
  "common.cancel": "Отмена",
  "common.save": "Сохранить",
  "common.retry": "Повторить",
  "common.close": "Закрыть",
  "common.settings": "Настройки",

  "app.saveSettingsError": "Не удалось сохранить настройки: {error}",
  "app.ready": "OpenCode готов к работе",
  "app.pickImagesTitle": "Выберите изображения",
  "app.pickImagesFilter": "Изображения",
  "app.pasteImageError": "Не удалось вставить изображение: {error}",
  "app.pickWorkspaceTitle": "Выберите рабочую директорию",
  "app.hotkeyToggleLabel": "Хоткей вызова окна",
  "app.hotkeyScreenshotLabel": "Хоткей скриншота",
  "app.hotkeyDuplicate":
    "Хоткеи вызова окна и скриншота не должны совпадать",
  "app.defaultWorkspaceError": "Директория по умолчанию недоступна: {error}",
  "app.folderFallback": "Папка",
  "app.phaseThinking": "Думает…",
  "app.phaseTools": "Выполняет команды…",
  "app.workspaceAria": "Выбрать рабочую директорию",
  "app.searchWorkspaces": "Поиск по недавним директориям…",
  "app.noWorkspaces": "Нет подходящих директорий",
  "app.groupRecent": "Недавние",
  "app.groupActions": "Действия",
  "app.chooseFolder": "Выбрать папку…",
  "app.setupGuideItem": "Как настроить OpenCode",
  "app.defaultWorkspaceItem": "Директория по умолчанию",
  "app.opencodeNotFound": "opencode не найден",
  "app.opencodeNotFoundHint":
    "Укажите путь к бинарнику opencode в настройках.",
  "app.hotkeyErrorAria": "Ошибка горячих клавиш",
  "app.stop": "Стоп",
  "app.stopping": "Стоп…",
  "app.updateAvailableAria": "Доступно обновление {version}",
  "app.updateTooltip": "Доступно обновление {version}. Откройте настройки",
  "app.newChatAria": "Новый чат",
  "app.newChatTooltip": "Новый чат (⌘N). Очистит историю и сбросит папку",
  "app.searchSessionsAria": "Поиск по сессиям",
  "app.searchSessionsTooltip": "Поиск по сессиям (⌘F)",
  "app.searchSessionsPlaceholder": "Поиск по сессиям…",
  "app.noSessionsFound": "Сессии не найдены",
  "app.searchingContent": "Ищем в промптах и ответах…",
  "app.sessionsLoading": "Загружаем сессии…",
  "app.chatHistoryAria": "История чатов",
  "app.chatHistoryTooltip": "Прошлые чаты (⌘H)",
  "app.searchChats": "Поиск по чатам…",
  "app.groupChats": "Чаты",
  "app.noChats": "Прошлых чатов пока нет",
  "app.chatsLoading": "Загружаем чаты…",
  "app.chatUntitled": "Без названия",
  "app.settingsAria": "Настройки",
  "app.photoBadge": "+{count} фото",
  "app.expandPrompt": "Показать промпт полностью",
  "app.collapsePrompt": "Свернуть промпт",
  "app.toolCommands": "Выполняет команды:",
  "app.noTextResponse": "OpenCode завершил задачу без текстового ответа.",
  "app.stopped": "Задача остановлена.",
  "app.stoppedByUser": "Генерация остановлена пользователем.",
  "app.dropOverlay": "Отпустите изображение, чтобы прикрепить",
  "app.autostartError": "Не удалось изменить автозапуск: {error}",

  "settings.title": "Настройки Snapcode",
  "settings.subtitle":
    "Рабочая директория, модель, хоткеи и внешний вид. Настройки сохраняются на диск.",
  "settings.closeAria": "Закрыть настройки",
  "settings.defaultWorkspace": "Рабочая директория по умолчанию",
  "settings.choose": "Выбрать…",
  "settings.defaultWorkspaceHint":
    "Используется при запуске, пока вы не выбрали другую папку в текущей сессии. Пусто означает домашнюю директорию.",
  "settings.model": "Модель по умолчанию",
  "settings.modelHint":
    "Модель также выбирается в шапке окна. Пусто означает текущую модель из настроек OpenCode",
  "settings.modelNow": " (сейчас: {model})",
  "settings.flags": "Дополнительные флаги CLI",
  "settings.flagsHint":
    "Например, --auto для автоодобрения инструментов или --agent build.",
  "settings.binary": "Путь к бинарнику opencode",
  "settings.binaryPlaceholder": "Автоопределение",
  "settings.check": "Проверить",
  "settings.found": "Найден: {path}",
  "settings.binaryHint":
    "GUI-приложения не читают .zshrc, поэтому Snapcode подгружает PATH через login-shell. Можно указать путь вручную.",
  "settings.setupGuideLink": "Как настроить OpenCode",
  "settings.hotkeys": "Горячие клавиши",
  "settings.hotkeyToggle": "Быстрый вызов окна",
  "settings.hotkeyScreenshot": "Скриншот в чат",
  "settings.hotkeyRecording": "Нажмите сочетание…",
  "settings.hotkeyCancelAria": "Отменить назначение: {label}",
  "settings.hotkeyAssignAria": "Назначить горячую клавишу: {label}",
  "settings.hotkeyHint":
    "Нажмите на поле сочетания и введите комбинацию клавиш (например, ⌘⇧Space). Esc отменяет запись. Сочетания вызова окна и скриншота должны различаться.",
  "settings.theme": "Тема",
  "settings.themeSystem": "Системная",
  "settings.themeDark": "Тёмная",
  "settings.themeLight": "Светлая",
  "settings.font": "Шрифт",
  "settings.fontSize": "Размер шрифта",
  "settings.decreaseAria": "Уменьшить размер шрифта",
  "settings.increaseAria": "Увеличить размер шрифта",
  "settings.fontSizeDefault": "по умолчанию {size} px",
  "settings.fontSizeHint":
    "Размер текста ответа, поля ввода и элементов интерфейса ({min}–{max} px).",
  "settings.fontFamily": "Шрифт",
  "settings.fontFamilySearch": "Поиск шрифта…",
  "settings.fontFamilyEmpty": "Шрифты не найдены",
  "settings.fontFamilyLoading": "Загружаем шрифты…",
  "settings.fontFamilyHint":
    "По умолчанию JetBrainsMono Nerd Font (Nerd Font от JetBrains). Шрифт должен быть установлен в системе.",
  "settings.language": "Язык",
  "settings.hotkeyRequired": "Укажите обе горячие клавиши",
  "settings.version": "Версия {version}",
  "settings.updateChecking": "Проверяем обновления…",
  "settings.updateLatest": "Последняя версия",
  "settings.updateAvailable": "доступно {version}",
  "settings.updateInstall": "Обновить",
  "settings.updateDownloading": "Загрузка… {percent}%",
  "settings.updateInstalling": "Установка…",
  "settings.updateFailed": "Ошибка проверки обновлений",
  "settings.updateRetryAria": "Повторить проверку обновлений",
  "settings.updateCheck": "Проверить обновления",
  "settings.updateReady": "Установить {version}",
  "settings.helpAria": "Подробнее",
  "settings.launchAtLogin": "Запускать при старте системы",
  "settings.launchAtLoginHelp":
    "Snapcode будет автоматически запускаться в фоне при входе в macOS и жить в строке меню.",
  "settings.themeHelp":
    "Системная следует настройке macOS. Все темы монохромные: белый, чёрный и оттенки серого.",
  "settings.languageHelp":
    "Язык интерфейса, меню трея, уведомлений и подсказок горячих клавиш.",
  "settingsWindow.closedError": "Окно настроек закрыто",
  "settingsWindow.timeoutError":
    "Snapcode не ответил на сохранение настроек",
  "settingsWindow.pickTitle": "Выберите рабочую директорию",

  "setup.title": "Настройка OpenCode",
  "setup.intro":
    "Snapcode работает поверх локального OpenCode. Это разовая настройка в терминале; потом всё будет работать из окна по хоткею.",
  "setup.closeAria": "Закрыть гайд",
  "setup.step1Title": "Установите OpenCode CLI",
  "setup.brew": "Через Homebrew:",
  "setup.installScript": "или установочным скриптом:",
  "setup.step1Hint":
    "Проверить установку: opencode --version. Если бинарник лежит не в PATH, укажите путь к нему в настройках.",
  "setup.step2Title": "Подключите провайдера и модель",
  "setup.authIntro":
    "Авторизуйтесь в OpenCode: токен сохранится локально:",
  "setup.authHint":
    "Выберите провайдера или подписку OpenCode и следуйте подсказкам. Проверить, что доступ есть: opencode auth list. Локальные модели и нестандартные провайдеры настраиваются в ~/.config/opencode/opencode.json.",
  "setup.step3Title": "Проверьте в Snapcode",
  "setup.step3Hint":
    "Нажмите «Проверить снова». Если всё готово, гайд закроется и можно отправлять первый запрос. Команды / и скиллы @ подхватятся автоматически.",
  "setup.binaryLabel": "Бинарник opencode",
  "setup.checking": "проверяем…",
  "setup.foundShort": "найден",
  "setup.notFoundShort": "не найден",
  "setup.authLabel": "Авторизация",
  "setup.authConnected": "подключена",
  "setup.authMissing": "не найдена; выполните opencode auth login",
  "setup.modelLabel": "Текущая модель",
  "setup.modelDefault": "используется модель OpenCode по умолчанию",
  "setup.continueWithout": "Продолжить без настройки",
  "setup.recheck": "Проверить снова",
  "setup.copyCommand": "Скопировать команду",

  "input.removeAria": "Удалить {name}",
  "input.removeTitle": "Удалить",
  "input.screenshotAria": "Скриншот области",
  "input.screenshotTooltip": "Скриншот области ({shortcut})",
  "input.attachAria": "Прикрепить изображение",
  "input.attachTooltip": "Прикрепить изображение",
  "input.placeholderMissing": "opencode не найден. Откройте настройки",
  "input.placeholder": "Спросите OpenCode… (/ команды, @ скиллы)",
  "input.textareaAria": "Запрос к OpenCode",
  "input.cardPositionAria": "Карточка {current} из {total}",
  "input.cardPositionTooltip": "Карточка {current} из {total}\nShift+стрелки: переключение",
  "input.sendAria": "Отправить",
  "input.sendBusyTooltip":
    "OpenCode работает. Дождитесь ответа или нажмите «Стоп»",
  "input.sendTooltip":
    "Отправить: Enter\nПеренос строки: Shift+Enter\nИстория промптов: ↑/↓ в пустом поле\nКарточки сессии: Shift+стрелки",
  "input.stopping": "Останавливаем задачу…",

  "palette.commandsTitle": "Команды OpenCode",
  "palette.skillsTitle": "Скиллы OpenCode",
  "palette.hint": "/ команды, @ скиллы",
  "palette.loading": "Загружаем список…",
  "palette.noCommand": "Команда не найдена",
  "palette.noSkill": "Скилл не найден",
  "palette.footer": "↑↓ выбор, Enter вставить, Esc закрыть",
  "palette.more": "Показаны {shown} из {total}. Уточните запрос",

  "model.placeholder": "Модель OpenCode",
  "model.titleSelected": "Модель: {id}",
  "model.titleDefault": "Как в OpenCode: {model}",
  "model.titleFallback": "Модель OpenCode по умолчанию",
  "model.aria": "Модель: {name}",
  "model.defaultOption": "по умолчанию",
  "model.search": "Поиск модели…",
  "model.groupDefault": "По умолчанию",
  "model.asOpenCode": "Как в OpenCode",
  "model.now": "Сейчас: {model}",
  "model.currentConfig": "Текущие настройки OpenCode",
  "model.loading": "Загружаем модели…",
  "model.empty": "Модель не найдена",
  "model.refreshing": "Обновляем список…",

  "markdown.code": "код",

  "tool.bash": "Выполняет команду",
  "tool.glob": "Ищет файлы",
  "tool.grep": "Ищет по коду",
  "tool.read": "Читает файл",
  "tool.write": "Записывает файл",
  "tool.edit": "Редактирует файл",
  "tool.apply_patch": "Редактирует файл",
  "tool.webfetch": "Загружает страницу",
  "tool.websearch": "Ищет в интернете",
  "tool.task": "Запускает подзадачу",
  "tool.todowrite": "Обновляет план",
  "tool.todoread": "Читает план",
  "tool.question": "Задаёт вопрос",
};

export const translations: Record<Language, Record<TranslationKey, string>> = {
  ru,
  en,
};

export function translate(
  lang: Language,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const template = translations[lang][key] ?? en[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

export type Translate = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

const I18nContext = React.createContext<{ lang: Language; t: Translate }>({
  lang: "ru",
  t: (key, params) => translate("ru", key, params),
});

export function I18nProvider({
  lang,
  children,
}: {
  lang: Language;
  children: React.ReactNode;
}) {
  const value = React.useMemo(
    () => ({
      lang,
      t: (key: TranslationKey, params?: TranslationParams) =>
        translate(lang, key, params),
    }),
    [lang],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return React.useContext(I18nContext);
}

export function useT(): Translate {
  return React.useContext(I18nContext).t;
}
