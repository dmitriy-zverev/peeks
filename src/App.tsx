import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import {
  register,
  unregister,
  type ShortcutHandler,
} from "@tauri-apps/plugin-global-shortcut";
import {
  isPermissionGranted,
  requestPermission,
} from "@tauri-apps/plugin-notification";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronsUpDown,
  Download,
  Folder,
  FolderOpen,
  Loader2,
  Plus,
  RotateCcw,
  Settings as SettingsIcon,
} from "lucide-react";

import { ChatHistoryMenu } from "@/components/ChatHistoryMenu";
import { SessionSearchMenu } from "@/components/SessionSearchMenu";
import { SessionTabs } from "@/components/SessionTabs";
import { TasksPopover } from "@/components/TasksPopover";
import { CopyButton } from "@/components/CopyButton";
import { ModelPicker } from "@/components/ModelPicker";
import { PermissionDialog } from "@/components/PermissionDialog";
import { PromptInput } from "@/components/PromptInput";
import { SetupGuide } from "@/components/SetupGuide";
import {
  PromptPalette,
  detectPalette,
  filterPaletteItems,
  type PaletteItem,
  type PaletteTrigger,
} from "@/components/PromptPalette";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  IMAGE_EXTENSIONS,
  isImagePath,
  joinParts,
  type Attachment,
  type BinaryStatus,
  type ChatStateView,
  type ChatSyncView,
  type CloseSessionTabView,
  type CommandOption,
  type ModelOption,
  type OpenCodeEvent,
  type PermissionDecision,
  type PermissionRequest,
  type ChatCard,
  type Palette,
  type RunPhase,
  type SessionSummary,
  type SessionTab,
  type SessionTabsView,
  type UpdateInfo,
  type UsageInfo,
} from "@/lib/opencode";
import { enqueuePermission, removePermission } from "@/lib/permissionQueue";
import {
  addRecentWorkspace,
  basename,
  clampFontSize,
  DEFAULT_FONT_FAMILY,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  type Settings,
} from "@/lib/settings";
import {
  I18nProvider,
  translate,
  type Translate,
  type TranslationKey,
  type TranslationParams,
} from "@/lib/i18n";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import {
  friendlyErrorMessage,
  rawErrorMessage,
  sanitizeUserMessage,
} from "@/lib/errors";
import {
  formatLocalDateTime,
  translateTaskError,
  type ScheduledTask,
  type TaskSchedule,
} from "@/lib/tasks";
import {
  cn,
  fileToDataUrl,
  hasOpenShortcutOverlay,
  isEditableTarget,
} from "@/lib/utils";

const Markdown = React.lazy(() =>
  import("@/components/Markdown").then((module) => ({
    default: module.Markdown,
  })),
);

const EMPTY_PALETTE: Palette = { commands: [], skills: [] };

const COMPACT_HEIGHT = 158;
const EXPANDED_HEIGHT = 600;
const ATTACHMENTS_EXTRA = 62;
const MAX_PROMPT_HISTORY = 100;

type MenuKind = "workspace" | "model" | "history" | "search" | "tasks";
const MENU_HEIGHTS: Record<MenuKind, number> = {
  workspace: 430,
  model: 540,
  history: 430,
  search: 430,
  tasks: 460,
};


export default function App() {
  const [hydrated, setHydrated] = React.useState(false);
  const [settings, setSettings] = React.useState<Settings>(DEFAULT_SETTINGS);
  const [homeDir, setHomeDir] = React.useState("");
  const [workspace, setWorkspace] = React.useState("");
  const [openMenu, setOpenMenu] = React.useState<MenuKind | null>(null);
  const [menuFlipUp, setMenuFlipUp] = React.useState(false);
  const [menuLift, setMenuLift] = React.useState(0);
  const [binaryStatus, setBinaryStatus] = React.useState<BinaryStatus | null>(
    null,
  );
  const [shortcutError, setShortcutError] = React.useState<string | null>(null);
  const [currentModel, setCurrentModel] = React.useState<string | null>(null);
  const [models, setModels] = React.useState<ModelOption[]>([]);
  const [connectedProviders, setConnectedProviders] = React.useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = React.useState(false);
  const [modelsError, setModelsError] = React.useState<string | null>(null);
  const [usage, setUsage] = React.useState<UsageInfo | null>(null);
  const [usageLoading, setUsageLoading] = React.useState(true);
  const [paletteData, setPaletteData] = React.useState<Palette>(EMPTY_PALETTE);
  const [paletteLoading, setPaletteLoading] = React.useState(false);
  const [paletteError, setPaletteError] = React.useState<string | null>(null);
  const [promptPalette, setPromptPalette] =
    React.useState<PaletteTrigger | null>(null);
  const [paletteIndex, setPaletteIndex] = React.useState(0);
  const [taskMode, setTaskMode] = React.useState(false);
  const [scheduleOpen, setScheduleOpen] = React.useState(false);
  const [tasks, setTasks] = React.useState<ScheduledTask[]>([]);

  const [input, setInput] = React.useState("");
  const [inputExtra, setInputExtra] = React.useState(0);
  const [attachments, setAttachments] = React.useState<Attachment[]>([]);
  const [userPrompt, setUserPrompt] = React.useState("");
  const [sentAttachmentCount, setSentAttachmentCount] = React.useState(0);
  const [parts, setParts] = React.useState<{ id: string; text: string }[]>([]);
  const [running, setRunning] = React.useState(false);
  const [externalRunning, setExternalRunning] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const [phase, setPhase] = React.useState<RunPhase>("idle");
  const [error, setError] = React.useState<string | null>(null);
  const [cancelled, setCancelled] = React.useState(false);
  const [dragging, setDragging] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);
  const [setupGuideOpen, setSetupGuideOpen] = React.useState(false);
  const [pendingPermissions, setPendingPermissions] = React.useState<
    PermissionRequest[]
  >([]);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [updateAvailable, setUpdateAvailable] = React.useState<string | null>(
    null,
  );
  const [setupChecking, setSetupChecking] = React.useState(false);
  const [authOk, setAuthOk] = React.useState<boolean | null>(null);
  const [tabs, setTabs] = React.useState<SessionTab[]>([]);
  const [activeTab, setActiveTab] = React.useState("");
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = React.useState(false);
  const [sessionsError, setSessionsError] = React.useState<string | null>(null);
  const [switchingSessionId, setSwitchingSessionId] = React.useState<
    string | null
  >(null);
  const [historyCards, setHistoryCards] = React.useState<ChatCard[] | null>(
    null,
  );
  const [viewedCardIndex, setViewedCardIndex] = React.useState<number | null>(
    null,
  );
  const [promptExpanded, setPromptExpanded] = React.useState(false);
  const [promptClamped, setPromptClamped] = React.useState(false);
  const promptTextRef = React.useRef<HTMLSpanElement | null>(null);

  const inputRef = React.useRef(input);
  inputRef.current = input;
  const promptHistoryRef = React.useRef<string[]>([]);
  const historyIndexRef = React.useRef<number | null>(null);
  const historyDraftRef = React.useRef("");
  const sessionsSeqRef = React.useRef(0);
  const tabsSeqRef = React.useRef(0);
  const tabsRef = React.useRef(tabs);
  tabsRef.current = tabs;
  const activeTabRef = React.useRef(activeTab);
  activeTabRef.current = activeTab;
  const switchingSessionRef = React.useRef(false);
  const userPromptRef = React.useRef(userPrompt);
  userPromptRef.current = userPrompt;
  const historyCardsRef = React.useRef<ChatCard[] | null>(null);
  historyCardsRef.current = historyCards;
  const viewedCardIndexRef = React.useRef<number | null>(viewedCardIndex);
  viewedCardIndexRef.current = viewedCardIndex;
  const cardsLoadSeqRef = React.useRef(0);
  const cardsLoadingRef = React.useRef<Promise<ChatCard[]> | null>(null);
  const cardNavigateRef = React.useRef<(direction: "older" | "newer") => void>(
    () => {},
  );
  const tabNavigateRef = React.useRef<
    (direction: "previous" | "next") => void
  >(() => {});
  const settingsRef = React.useRef(settings);
  settingsRef.current = settings;
  const workspaceRef = React.useRef(workspace);
  workspaceRef.current = workspace;
  const languageRef = React.useRef(settings.language);
  languageRef.current = settings.language;
  const tr = React.useCallback(
    (key: TranslationKey, params?: TranslationParams) =>
      translate(languageRef.current, key, params),
    [],
  );
  const t: Translate = React.useMemo(
    () => (key, params) => translate(settings.language, key, params),
    [settings.language],
  );

  const friendly = React.useCallback(
    (error: unknown, fallbackKey: TranslationKey = "error.generic") =>
      friendlyErrorMessage(error, tr, fallbackKey),
    [tr],
  );

  const runningRef = React.useRef(running);
  runningRef.current = running;
  const hydratedRef = React.useRef(hydrated);
  hydratedRef.current = hydrated;
  const externalRunningRef = React.useRef(externalRunning);
  externalRunningRef.current = externalRunning;
  const scheduledActiveRef = React.useRef(false);
  const scheduledTaskRef = React.useRef<ScheduledTask | null>(null);
  const scheduledRunIdRef = React.useRef<number | null>(null);
  const pendingScheduledRef = React.useRef<ScheduledTask | null>(null);
  const claimingRef = React.useRef(false);
  const processScheduledRef = React.useRef<() => void>(() => {});
  const finishScheduledRef = React.useRef<
    (success: boolean, error: string | null) => void
  >(() => {});
  const scheduleOpenRef = React.useRef(false);
  const scheduleSeqRef = React.useRef(0);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const attachmentsRef = React.useRef<Attachment[]>([]);
  const createdTempRef = React.useRef<Set<string>>(new Set());
  const manualWorkspaceRef = React.useRef(false);
  const suppressBlurUntilRef = React.useRef(0);
  const capturingRef = React.useRef(false);
  const activeRunIdRef = React.useRef<number | null>(null);
  const partsRef = React.useRef<{ id: string; text: string }[]>([]);
  const partsFlushTimerRef = React.useRef<number | null>(null);
  const partsDirtyRef = React.useRef(false);
  const paletteDataRef = React.useRef<Palette>(EMPTY_PALETTE);
  const paletteKeyRef = React.useRef<string | null>(null);
  const palettePromiseRef = React.useRef<{
    key: string;
    promise: Promise<Palette>;
  } | null>(null);
  const submittingRef = React.useRef(false);
  const skipRestoreRef = React.useRef<string | null>(null);
  const setupDismissedRef = React.useRef(false);
  const ignoredRunIdRef = React.useRef<number | null>(null);
  const lastRunIdRef = React.useRef<number | null>(null);
  const registeredShortcutsRef = React.useRef<string[]>([]);
  const toastTimerRef = React.useRef<number | null>(null);
  const screenshotFlowRef = React.useRef<() => Promise<void>>(async () => {});
  const modelsRef = React.useRef<ModelOption[]>([]);
  const modelsKeyRef = React.useRef<string | null>(null);
  const modelsInFlightRef = React.useRef<string | null>(null);
  const usageSeqRef = React.useRef(0);
  const usageLoadRef = React.useRef<() => void>(() => {});
  const usageRef = React.useRef<UsageInfo | null>(null);
  usageRef.current = usage;
  const usageWorkspaceRef = React.useRef("");
  const syncSeqRef = React.useRef(0);
  const syncChatStateRef = React.useRef<() => void>(() => {});

  const workspaceOpen = openMenu === "workspace";
  const modelOpen = openMenu === "model";
  const historyOpen = openMenu === "history";
  const searchOpen = openMenu === "search";
  const tasksOpen = openMenu === "tasks";
  const openMenuRef = React.useRef<MenuKind | null>(openMenu);
  openMenuRef.current = openMenu;
  const menuLayoutRef = React.useRef<{ active: boolean; lift: number }>({
    active: false,
    lift: 0,
  });
  const menuSeqRef = React.useRef(0);
  const closeOpenMenuRef = React.useRef<() => void>(() => {});
  const chatExpandedRef = React.useRef(false);
  const compactHeightRef = React.useRef(COMPACT_HEIGHT);
  const promptPaletteRef = React.useRef<PaletteTrigger | null>(null);
  const closePaletteRef = React.useRef<() => void>(() => {});
  const paletteOpeningRef = React.useRef<Promise<void> | null>(null);
  const paletteLayoutReadyRef = React.useRef(false);

  const currentHeightRef = React.useRef(COMPACT_HEIGHT);
  const animationRef = React.useRef<number | null>(null);
  const sizeInitializedRef = React.useRef(false);

  const suppressBlur = React.useCallback((ms = 2000) => {
    suppressBlurUntilRef.current = Math.max(
      suppressBlurUntilRef.current,
      Date.now() + ms,
    );
  }, []);

  // Replace the response parts (restore / new prompt / clear): keep the
  // streaming buffer in sync and drop any pending throttled flush.
  const replaceParts = React.useCallback(
    (next: { id: string; text: string }[]) => {
      if (partsFlushTimerRef.current !== null) {
        window.clearTimeout(partsFlushTimerRef.current);
        partsFlushTimerRef.current = null;
      }
      partsDirtyRef.current = false;
      partsRef.current = next;
      setParts(next);
    },
    [],
  );

  const resetCardNavigation = React.useCallback(() => {
    cardsLoadSeqRef.current += 1;
    cardsLoadingRef.current = null;
    historyCardsRef.current = null;
    setHistoryCards(null);
    viewedCardIndexRef.current = null;
    setViewedCardIndex(null);
  }, []);

  const scrollResponseToTop = React.useCallback(() => {
    window.requestAnimationFrame(() => {
      const viewport = document.querySelector<HTMLElement>(
        '[data-slot="scroll-area-viewport"]',
      );
      if (viewport) viewport.scrollTop = 0;
    });
  }, []);

  const applyTabsMeta = React.useCallback((view: SessionTabsView) => {
    setTabs(Array.isArray(view.tabs) ? view.tabs : []);
    setActiveTab(view.active_tab ?? "");
  }, []);

  const refreshTabs = React.useCallback(async (ws: string) => {
    if (!ws) return;
    const seq = ++tabsSeqRef.current;
    try {
      const view = await invoke<SessionTabsView>("get_session_tabs", {
        workspace: ws,
      });
      if (seq !== tabsSeqRef.current || workspaceRef.current !== ws) return;
      applyTabsMeta(view);
    } catch {
      // Best-effort: keep the current strip if the workspace is unavailable.
    }
  }, [applyTabsMeta]);

  // Refresh titles of open session tabs from OpenCode session summaries once
  // after a run completes; failures keep the current titles.
  const refreshTabTitles = React.useCallback(async (ws: string) => {
    if (!ws) return;
    const seq = ++tabsSeqRef.current;
    try {
      const binary = settingsRef.current.opencodePath.trim();
      const view = await invoke<SessionTabsView>("refresh_session_tab_titles", {
        binary: binary ? binary : null,
        workspace: ws,
      });
      if (seq !== tabsSeqRef.current || ws !== workspaceRef.current) return;
      applyTabsMeta(view);
    } catch {
      // Best-effort: keep the current strip if titles cannot be resolved.
    }
  }, [applyTabsMeta]);

  // Apply the exchange of the active tab to the chat UI.
  const applyChatState = React.useCallback(
    (state: ChatStateView | null) => {
      setUserPrompt(state?.user_prompt ?? "");
      setSentAttachmentCount(state?.attachments ?? 0);
      replaceParts(
        state?.response ? [{ id: "restored", text: state.response }] : [],
      );
      setError(sanitizeUserMessage(state?.error ?? null, tr, "app.chatError"));
      setCancelled(Boolean(state?.cancelled));
      setExternalRunning(false);
      setStopping(false);
      setPhase("idle");
      historyIndexRef.current = null;
      historyDraftRef.current = "";
      resetCardNavigation();
      scrollResponseToTop();
    },
    [replaceParts, resetCardNavigation, scrollResponseToTop],
  );

  const applyTabsView = React.useCallback(
    (view: SessionTabsView, focus = false) => {
      tabsSeqRef.current += 1;
      applyTabsMeta(view);
      applyChatState(view.state ?? null);
      if (focus) textareaRef.current?.focus();
    },
    [applyChatState, applyTabsMeta],
  );

  // Stop a local run before switching away from/closing the active tab, the
  // same way the session picker already does.
  const stopLocalRunForSwitch = React.useCallback(async () => {
    if (!runningRef.current) return;
    ignoredRunIdRef.current = activeRunIdRef.current ?? lastRunIdRef.current;
    activeRunIdRef.current = null;
    try {
      await invoke("stop_opencode");
    } catch {
      // Keep switching even if stopping failed.
    }
    setRunning(false);
    setStopping(false);
    setPhase("idle");
    setPendingPermissions([]);
  }, []);

  const showToast = React.useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const mutateSettings = React.useCallback(
    (patch: Partial<Settings> | ((prev: Settings) => Settings)) => {
      const previous = settingsRef.current;
      const next =
        typeof patch === "function" ? patch(previous) : { ...previous, ...patch };
      settingsRef.current = next;
      setSettings(next);
      void saveSettings(next).catch(() => {
        showToast(tr("app.saveSettingsError"));
      });
    },
    [showToast, tr],
  );

  const loadModels = React.useCallback(
    async (ws: string, binary: string, force = false) => {
      if (!ws) return;
      const key = `${binary.trim()}|${ws}`;
      if (
        !force &&
        modelsKeyRef.current === key &&
        modelsRef.current.length > 0
      ) {
        return;
      }
      if (modelsInFlightRef.current === key) return;
      modelsInFlightRef.current = key;
      setModelsLoading(true);
      setModelsError(null);
      try {
        const binaryArg = binary.trim() ? binary.trim() : null;
        const [list, providers] = await Promise.all([
          invoke<ModelOption[]>("list_opencode_models", {
            binary: binaryArg,
            workspace: ws,
          }),
          invoke<string[]>("get_connected_providers", {
            binary: binaryArg,
          }).catch(() => [] as string[]),
        ]);
        modelsRef.current = list;
        modelsKeyRef.current = key;
        setModels(list);
        setConnectedProviders(Array.isArray(providers) ? providers : []);
      } catch (err) {
        setModelsError(friendly(err, "model.loadError"));
      } finally {
        if (modelsInFlightRef.current === key) {
          modelsInFlightRef.current = null;
        }
        setModelsLoading(false);
      }
    },
    [],
  );

  const loadUsage = React.useCallback(async (ws: string, binary: string) => {
    if (!ws) {
      usageSeqRef.current += 1;
      usageRef.current = null;
      setUsage(null);
      setUsageLoading(false);
      return;
    }
    const seq = ++usageSeqRef.current;
    if (usageRef.current === null) setUsageLoading(true);
    try {
      const info = await invoke<UsageInfo | null>("get_usage_info", {
        binary: binary.trim() ? binary.trim() : null,
        workspace: ws,
      });
      if (seq !== usageSeqRef.current) return;
      usageRef.current = info ?? null;
      setUsage(info ?? null);
      setUsageLoading(false);
    } catch {
      if (seq === usageSeqRef.current) {
        usageRef.current = null;
        setUsage(null);
        setUsageLoading(false);
      }
    }
  }, []);

  usageLoadRef.current = () => {
    if (workspaceRef.current) {
      void loadUsage(workspaceRef.current, settingsRef.current.opencodePath);
    }
  };

  // OpenCode Go limits / local token+cost totals for the prompt bar.
  // Refresh on workspace/settings change, after each run and once a minute
  // while the window is visible.
  React.useEffect(() => {
    if (!hydrated || !workspace) {
      usageSeqRef.current += 1;
      usageWorkspaceRef.current = "";
      usageRef.current = null;
      setUsage(null);
      setUsageLoading(false);
      return;
    }
    const ws = workspace;
    if (usageWorkspaceRef.current !== ws) {
      usageWorkspaceRef.current = ws;
      usageSeqRef.current += 1;
      usageRef.current = null;
      setUsage(null);
      setUsageLoading(true);
    }
    const binary = settings.opencodePath;
    void loadUsage(ws, binary);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadUsage(ws, binary);
      }
    }, 60000);
    return () => window.clearInterval(timer);
  }, [
    hydrated,
    workspace,
    settings.opencodePath,
    running,
    loadUsage,
  ]);

  // Restore the current OpenCode session view for this workspace. The session
  // id itself is stored and reused by the Rust backend; only the last
  // exchange is restored here (default = continue the same chat).
  React.useEffect(() => {
    if (!hydrated || !workspace) return;
    if (runningRef.current) return;
    // «Новый чат» уже очистил состояние целевой папки — не восстанавливаем его.
    if (skipRestoreRef.current === workspace) {
      skipRestoreRef.current = null;
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const state = await invoke<ChatStateView | null>("get_chat_state", {
          workspace,
        });
        if (cancelled || runningRef.current) return;
        if (workspaceRef.current !== workspace) return;
        applyChatState(state ?? null);
      } catch {
        // History restoration is best-effort; keep the empty chat on failure.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, workspace, applyChatState]);

  // Open session tabs for the current workspace: restored on startup and
  // refreshed whenever the workspace changes.
  React.useEffect(() => {
    if (!hydrated || !workspace) {
      tabsSeqRef.current += 1;
      setTabs([]);
      setActiveTab("");
      return;
    }
    void refreshTabs(workspace);
  }, [hydrated, workspace, refreshTabs]);

  // Sessions may be driven by another OpenCode client (TUI, Desktop, another
  // runner). OpenCode keeps them in its local storage, so refresh the last
  // exchange from there while the window is visible: this fills in missing
  // responses, shows a new externally sent prompt and tracks external runs.
  const applySyncedState = React.useCallback(
    (state: ChatStateView) => {
      const nextPrompt = state.user_prompt ?? "";
      const promptChanged =
        userPromptRef.current.length > 0 &&
        userPromptRef.current !== nextPrompt;
      if (promptChanged && viewedCardIndexRef.current === null) {
        resetCardNavigation();
      }
      if (userPromptRef.current !== nextPrompt) {
        setUserPrompt(nextPrompt);
      }
      const nextResponse = state.response ?? "";
      if (joinParts(partsRef.current) !== nextResponse) {
        replaceParts(
          nextResponse ? [{ id: "synced", text: nextResponse }] : [],
        );
      }
      setSentAttachmentCount(state.attachments ?? 0);
      setError(sanitizeUserMessage(state.error ?? null, tr, "app.chatError"));
      setCancelled(Boolean(state.cancelled));
    },
    [replaceParts, resetCardNavigation],
  );

  const syncChatState = React.useCallback(
    async (ws: string) => {
      if (!ws || runningRef.current || scheduledActiveRef.current) return;
      const seq = ++syncSeqRef.current;
      try {
        const result = await invoke<ChatSyncView>("sync_chat_state", {
          workspace: ws,
        });
        if (
          seq !== syncSeqRef.current ||
          workspaceRef.current !== ws ||
          runningRef.current ||
          scheduledActiveRef.current
        ) {
          return;
        }
        setExternalRunning(Boolean(result.running));
        if (result.state) applySyncedState(result.state);
      } catch {
        // Best-effort sync: keep the local state if storage is unavailable.
      }
    },
    [applySyncedState],
  );

  syncChatStateRef.current = () => {
    if (workspaceRef.current) {
      void syncChatState(workspaceRef.current);
    }
  };

  React.useEffect(() => {
    if (!hydrated || !workspace || running) {
      if (running || !workspace) setExternalRunning(false);
      return;
    }
    const ws = workspace;
    void syncChatState(ws);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !runningRef.current) {
        void syncChatState(ws);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hydrated, workspace, running, syncChatState]);

  // Sent prompts for the current workspace, recalled in the input with
  // Shift+ArrowUp / Shift+ArrowDown (persisted by the Rust chat store).
  React.useEffect(() => {
    historyIndexRef.current = null;
    historyDraftRef.current = "";
    promptHistoryRef.current = [];
    if (!hydrated || !workspace) return;
    let cancelled = false;
    invoke<string[]>("get_prompt_history", { workspace })
      .then((list) => {
        if (cancelled) return;
        promptHistoryRef.current = Array.isArray(list) ? list : [];
      })
      .catch(() => {
        if (!cancelled) promptHistoryRef.current = [];
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, workspace]);

  React.useEffect(() => {
    resetCardNavigation();
  }, [workspace, resetCardNavigation]);

  // Commands/skills are fetched lazily: only when the palette opens or the
  // user submits something that looks like `/command` or `@skill`. This keeps
  // the idle path free of an extra `opencode` subprocess at startup.
  const loadPaletteData = React.useCallback(
    async (ws: string, binary: string, force = false): Promise<Palette> => {
      const key = `${binary.trim()}|${ws}`;
      if (!ws) return EMPTY_PALETTE;
      if (!force && paletteKeyRef.current === key) {
        return paletteDataRef.current;
      }
      if (!force && palettePromiseRef.current?.key === key) {
        return palettePromiseRef.current.promise;
      }
      setPaletteLoading(true);
      setPaletteError(null);
      const promise = invoke<Palette>("get_opencode_palette", {
        binary: binary.trim() ? binary.trim() : null,
        workspace: ws,
      })
        .then((data) => {
          const normalized: Palette = {
            commands: data.commands ?? [],
            skills: data.skills ?? [],
          };
          paletteDataRef.current = normalized;
          paletteKeyRef.current = key;
          setPaletteData(normalized);
          return normalized;
        })
        .catch((err) => {
          paletteDataRef.current = EMPTY_PALETTE;
          paletteKeyRef.current = null;
          setPaletteData(EMPTY_PALETTE);
          setPaletteError(friendly(err, "palette.loadError"));
          return EMPTY_PALETTE;
        })
        .finally(() => {
          if (palettePromiseRef.current?.key === key) {
            palettePromiseRef.current = null;
          }
          setPaletteLoading(false);
        });
      palettePromiseRef.current = { key, promise };
      return promise;
    },
    [],
  );

  /**
   * Single entry point for opening/closing the workspace/model/theme menus.
   * When the window is compact, opening a menu temporarily expands the window
   * while keeping the card pinned at the same screen coordinates. The extra
   * space goes below the card by default, or above it when there is not enough
   * room below (the popover then opens upward).
   */
  const loadSessions = React.useCallback(
    async (ws: string, binary: string) => {
      if (!ws) return;
      const seq = ++sessionsSeqRef.current;
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        const list = await invoke<SessionSummary[]>("list_opencode_sessions", {
          binary: binary.trim() ? binary.trim() : null,
          workspace: ws,
        });
        if (seq !== sessionsSeqRef.current) return;
        setSessions(Array.isArray(list) ? list : []);
      } catch (err) {
        if (seq !== sessionsSeqRef.current) return;
        setSessionsError(friendly(err, "app.sessionsLoadError"));
      } finally {
        if (seq === sessionsSeqRef.current) setSessionsLoading(false);
      }
    },
    [],
  );

  const loadTasks = React.useCallback(async () => {
    try {
      const list = await invoke<ScheduledTask[]>("list_tasks");
      if (Array.isArray(list)) setTasks(list);
    } catch {
      // Keep the last known list; the store stays the source of truth.
    }
  }, []);

  React.useEffect(() => {
    if (!hydrated) return;
    void loadTasks();
  }, [hydrated, loadTasks]);

  const handleMenuOpenChange = React.useCallback(
    async (kind: MenuKind, open: boolean) => {
      const seq = ++menuSeqRef.current;
      if (open) {
        if (kind === "tasks") {
          void loadTasks();
        }
        if (kind === "model" && workspaceRef.current) {
          void loadModels(
            workspaceRef.current,
            settingsRef.current.opencodePath,
          );
        }
        if (
          (kind === "history" || kind === "search") &&
          workspaceRef.current
        ) {
          void loadSessions(
            workspaceRef.current,
            settingsRef.current.opencodePath,
          );
        }
        if (openMenuRef.current === kind) return;

        if (!menuLayoutRef.current.active && !chatExpandedRef.current) {
          let placement = { flip_up: false, lift: 0 };
          try {
            placement = await invoke<{ flip_up: boolean; lift: number }>(
              "open_menu_space",
              {
                compactHeight: compactHeightRef.current,
                menuHeight: MENU_HEIGHTS[kind],
              },
            );
          } catch {
            // If the window cannot be expanded, the popover still opens
            // within the current window bounds.
          }
          if (menuSeqRef.current !== seq) return;
          menuLayoutRef.current = {
            active: true,
            lift: placement.lift,
          };
          setMenuFlipUp(placement.flip_up);
          setMenuLift(placement.lift);
        }

        if (menuSeqRef.current !== seq) return;
        setOpenMenu(kind);
      } else {
        if (openMenuRef.current !== kind) return;
        setOpenMenu(null);
        if (menuLayoutRef.current.active) {
          const { lift } = menuLayoutRef.current;
          menuLayoutRef.current = { active: false, lift: 0 };
          setMenuFlipUp(false);
          setMenuLift(0);
          void invoke("close_menu_space", {
            compactHeight: compactHeightRef.current,
            lift,
          }).catch(() => {});
        }
      }
    },
    [loadModels, loadSessions, loadTasks],
  );

  const selectModel = React.useCallback(
    (model: string) => {
      mutateSettings({ model });
      void handleMenuOpenChange("model", false);
    },
    [handleMenuOpenChange, mutateSettings],
  );

  const closePromptPalette = React.useCallback(() => {
    paletteLayoutReadyRef.current = false;
    if (!promptPaletteRef.current) return;
    promptPaletteRef.current = null;
    setPromptPalette(null);
    if (
      openMenuRef.current === null &&
      !paletteOpeningRef.current &&
      menuLayoutRef.current.active
    ) {
      const { lift } = menuLayoutRef.current;
      menuLayoutRef.current = { active: false, lift: 0 };
      setMenuFlipUp(false);
      setMenuLift(0);
      void invoke("close_menu_space", {
        compactHeight: compactHeightRef.current,
        lift,
      }).catch(() => {});
    }
  }, []);
  closePaletteRef.current = closePromptPalette;

  const closeSchedule = React.useCallback(() => {
    if (!scheduleOpenRef.current) return;
    scheduleOpenRef.current = false;
    scheduleSeqRef.current += 1;
    setScheduleOpen(false);
    if (
      menuLayoutRef.current.active &&
      openMenuRef.current === null &&
      !paletteOpeningRef.current &&
      !promptPaletteRef.current
    ) {
      const { lift } = menuLayoutRef.current;
      menuLayoutRef.current = { active: false, lift: 0 };
      setMenuFlipUp(false);
      setMenuLift(0);
      void invoke("close_menu_space", {
        compactHeight: compactHeightRef.current,
        lift,
      }).catch(() => {});
    }
  }, []);

  const openSchedule = React.useCallback(async () => {
    if (scheduleOpenRef.current) return;
    scheduleOpenRef.current = true;
    const seq = ++scheduleSeqRef.current;
    closePromptPalette();
    if (!menuLayoutRef.current.active && !chatExpandedRef.current) {
      try {
        const placement = await invoke<{ flip_up: boolean; lift: number }>(
          "open_menu_space",
          { compactHeight: compactHeightRef.current, menuHeight: 680 },
        );
        if (seq !== scheduleSeqRef.current) {
          void invoke("close_menu_space", {
            compactHeight: compactHeightRef.current,
            lift: placement.lift,
          }).catch(() => {});
          return;
        }
        menuLayoutRef.current = { active: true, lift: placement.lift };
        setMenuFlipUp(placement.flip_up);
        setMenuLift(placement.lift);
      } catch {
        // The popover still opens within the current window bounds.
      }
    }
    if (seq !== scheduleSeqRef.current) return;
    setScheduleOpen(true);
  }, [closePromptPalette]);

  const ensurePaletteLayout = React.useCallback(() => {
    if (menuLayoutRef.current.active || chatExpandedRef.current) {
      return Promise.resolve();
    }
    if (paletteOpeningRef.current) return paletteOpeningRef.current;
    const compact = compactHeightRef.current;
    const menuHeight = Math.max(520, compact + 360);
    const promise = invoke<{ flip_up: boolean; lift: number }>(
      "open_menu_space",
      { compactHeight: compact, menuHeight },
    )
      .then((placement) => {
        paletteOpeningRef.current = null;
        if (!promptPaletteRef.current) {
          // The palette was closed while the window was expanding.
          void invoke("close_menu_space", {
            compactHeight: compactHeightRef.current,
            lift: placement.lift,
          }).catch(() => {});
          return;
        }
        if (menuLayoutRef.current.active) return;
        menuLayoutRef.current = { active: true, lift: placement.lift };
        setMenuFlipUp(placement.flip_up);
        setMenuLift(placement.lift);
      })
      .catch(() => {
        paletteOpeningRef.current = null;
      });
    paletteOpeningRef.current = promise;
    return promise;
  }, []);

  const openPromptPalette = React.useCallback(
    (trigger: PaletteTrigger) => {
      promptPaletteRef.current = trigger;
      if (workspaceRef.current) {
        void loadPaletteData(
          workspaceRef.current,
          settingsRef.current.opencodePath,
        );
      }
      if (paletteLayoutReadyRef.current || chatExpandedRef.current) {
        setPromptPalette(trigger);
        return;
      }
      // Wait for the anchored window space before mounting the popover so it
      // is positioned correctly on the very first render (no flip flicker).
      void ensurePaletteLayout().then(() => {
        if (!promptPaletteRef.current) return;
        paletteLayoutReadyRef.current = true;
        setPromptPalette(promptPaletteRef.current);
      });
    },
    [ensurePaletteLayout, loadPaletteData],
  );

  closeOpenMenuRef.current = () => {
    const kind = openMenuRef.current;
    if (kind) void handleMenuOpenChange(kind, false);
    closePaletteRef.current();
    closeSchedule();
  };

  const openSettings = React.useCallback(() => {
    closeOpenMenuRef.current();
    suppressBlur(3000);
    void invoke("open_settings_window").catch((err) => {
      showToast(friendly(err, "app.openSettingsError"));
    });
  }, [friendly, showToast, suppressBlur]);

  const refreshBinaryStatus = React.useCallback(
    async (path: string): Promise<BinaryStatus | null> => {
      try {
        const status = await invoke<BinaryStatus>("check_opencode", {
          binary: path.trim() ? path.trim() : null,
        });
        setBinaryStatus(status);
        return status;
      } catch (err) {
        const status: BinaryStatus = {
          ok: false,
          path: null,
          source: null,
          version: null,
          message: friendly(err, "engine.notFound"),
        };
        setBinaryStatus(status);
        return status;
      }
    },
    [friendly],
  );

  // Detect whether OpenCode is ready to use (binary + provider/auth + model).
  // If not, show the first-run setup guide unless the user dismissed it.
  const checkSetup = React.useCallback(
    async (openIfNeeded: boolean): Promise<boolean> => {
      const ws = workspaceRef.current;
      const binary = settingsRef.current.opencodePath;
      const binaryArg = binary.trim() ? binary.trim() : null;
      const status = await refreshBinaryStatus(binary);
      if (!status || !status.ok) {
        setAuthOk(null);
        setCurrentModel(null);
        if (openIfNeeded && !setupDismissedRef.current) {
          setSetupGuideOpen(true);
        }
        return false;
      }
      let model: string | null = null;
      try {
        model = await invoke<string | null>("get_current_model", {
          binary: binaryArg,
          workspace: ws,
        });
      } catch {
        model = null;
      }
      setCurrentModel(model ?? null);
      const hasManualModel = settingsRef.current.model.trim().length > 0;
      let auth: boolean | null = null;
      if (model === null && !hasManualModel) {
        try {
          auth = await invoke<boolean>("check_opencode_auth", {
            binary: binaryArg,
          });
        } catch {
          auth = null;
        }
      }
      setAuthOk(auth);
      const needsSetup = model === null && !hasManualModel && auth === false;
      if (needsSetup && openIfNeeded && !setupDismissedRef.current) {
        setSetupGuideOpen(true);
      }
      return !needsSetup;
    },
    [refreshBinaryStatus],
  );

  const closeSetupGuide = React.useCallback(() => {
    setupDismissedRef.current = true;
    setSetupGuideOpen(false);
    textareaRef.current?.focus();
  }, []);

  const openSetupGuide = React.useCallback(() => {
    setupDismissedRef.current = false;
    setSetupGuideOpen(true);
    void checkSetup(false);
  }, [checkSetup]);

  const handleRecheckSetup = React.useCallback(async () => {
    setSetupChecking(true);
    try {
      const ready = await checkSetup(false);
      if (ready) {
        setSetupGuideOpen(false);
        showToast(tr("app.ready"));
        textareaRef.current?.focus();
      }
    } finally {
      setSetupChecking(false);
    }
  }, [checkSetup, showToast, tr]);

  // ---------------------------------------------------------------------------
  // Attachments
  // ---------------------------------------------------------------------------

  const addAttachment = React.useCallback(async (path: string, temp: boolean) => {
    if (!path) return;
    if (attachmentsRef.current.some((a) => a.path === path)) return;
    let preview = "";
    try {
      preview = await invoke<string>("read_image_data_url", { path });
    } catch {
      // Keep the attachment even if preview failed (e.g. unsupported format).
    }
    if (attachmentsRef.current.some((a) => a.path === path)) return;
    const attachment: Attachment = {
      path,
      name: basename(path),
      preview,
      temp,
    };
    const next = [...attachmentsRef.current, attachment];
    attachmentsRef.current = next;
    setAttachments(next);
    if (temp) createdTempRef.current.add(path);
  }, []);

  const removeAttachment = React.useCallback((path: string) => {
    const target = attachmentsRef.current.find((a) => a.path === path);
    const next = attachmentsRef.current.filter((a) => a.path !== path);
    attachmentsRef.current = next;
    setAttachments(next);
    if (target?.temp) {
      createdTempRef.current.delete(path);
      void invoke("cleanup_temp_screenshots", { paths: [path] }).catch(() => {});
    }
  }, []);

  const triggerScreenshot = React.useCallback(async () => {
    if (capturingRef.current) return;
    capturingRef.current = true;
    suppressBlur(5000);
    try {
      const path = await invoke<string | null>("capture_screenshot");
      if (path) {
        await addAttachment(path, true);
        suppressBlur(500);
        await invoke("show_main_window");
      }
    } catch (err) {
      showToast(friendly(err, "app.screenshotError"));
    } finally {
      capturingRef.current = false;
    }
  }, [addAttachment, friendly, showToast, suppressBlur]);
  screenshotFlowRef.current = triggerScreenshot;

  const pickImages = React.useCallback(async () => {
    suppressBlur(5000);
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: tr("app.pickImagesTitle"),
        filters: [
          { name: tr("app.pickImagesFilter"), extensions: IMAGE_EXTENSIONS },
        ],
      });
      const paths = Array.isArray(selected)
        ? selected
        : selected
          ? [selected]
          : [];
      for (const path of paths) {
        await addAttachment(path, false);
      }
    } catch (err) {
      showToast(friendly(err, "app.pickImagesError"));
    } finally {
      suppressBlur(300);
    }
  }, [addAttachment, friendly, showToast, suppressBlur]);

  const handlePasteImages = React.useCallback(
    async (files: File[]) => {
      for (const file of files) {
        try {
          const dataUrl = await fileToDataUrl(file);
          const subtype = file.type.startsWith("image/")
            ? file.type.slice("image/".length).split("+")[0]
            : "png";
          const path = await invoke<string>("save_temp_image", {
            data: dataUrl,
            extension: subtype || "png",
          });
          await addAttachment(path, true);
        } catch (err) {
          showToast(friendly(err, "app.pasteImageError"));
        }
      }
    },
    [addAttachment, friendly, showToast, tr],
  );

  // ---------------------------------------------------------------------------
  // Workspaces
  // ---------------------------------------------------------------------------

  const applyWorkspace = React.useCallback(
    (path: string) => {
      manualWorkspaceRef.current = true;
      setWorkspace(path);
      workspaceRef.current = path;
      mutateSettings((prev) => ({
        ...prev,
        lastWorkspace: path,
        recentWorkspaces: addRecentWorkspace(prev.recentWorkspaces, path),
      }));
    },
    [mutateSettings],
  );

  const pickDirectory = React.useCallback(
    async (startPath?: string): Promise<string | null> => {
      suppressBlur(15000);
      try {
        const selected = await open({
          directory: true,
          multiple: false,
          title: tr("app.pickWorkspaceTitle"),
          defaultPath: startPath || workspaceRef.current || homeDir || undefined,
        });
        if (typeof selected !== "string" || !selected) return null;
        return await invoke<string>("resolve_workspace", { path: selected });
      } catch (err) {
        showToast(friendly(err, "app.pickWorkspaceError"));
        return null;
      } finally {
        suppressBlur(400);
      }
    },
    [friendly, homeDir, showToast, suppressBlur, tr],
  );

  const chooseWorkspace = React.useCallback(async () => {
    const resolved = await pickDirectory();
    if (resolved) applyWorkspace(resolved);
  }, [applyWorkspace, pickDirectory]);

  const resetToDefaultWorkspace = React.useCallback(async () => {
    try {
      const resolved = await invoke<string>("resolve_workspace", {
        path: settingsRef.current.defaultWorkspace || "",
      });
      manualWorkspaceRef.current = false;
      setWorkspace(resolved);
      workspaceRef.current = resolved;
      mutateSettings({ lastWorkspace: resolved });
    } catch (err) {
      showToast(tr("app.defaultWorkspaceError"));
    }
  }, [mutateSettings, showToast, tr]);

  // ---------------------------------------------------------------------------
  // Shortcuts
  // ---------------------------------------------------------------------------

  const shortcutsPausedRef = React.useRef(false);
  const registerShortcuts = React.useCallback(
    async (
      toggleCombo: string,
      shotCombo: string,
    ): Promise<string | null> => {
      const errors: string[] = [];
      for (const combo of registeredShortcutsRef.current) {
        try {
          await unregister(combo);
        } catch {
          // ignore — the shortcut might already be gone
        }
      }
      registeredShortcutsRef.current = [];

      const attempt = async (
        combo: string,
        handler: ShortcutHandler,
        label: string,
      ) => {
        try {
          await register(combo, handler);
          registeredShortcutsRef.current.push(combo);
        } catch (err) {
          errors.push(`${label} «${combo}»: ${friendly(err, "app.hotkeyUnavailable")}`);
        }
      };

      await attempt(
        toggleCombo,
        (event) => {
          if (event.state === "Pressed") void invoke("toggle_main_window");
        },
        tr("app.hotkeyToggleLabel"),
      );

      if (shotCombo === toggleCombo) {
        errors.push(tr("app.hotkeyDuplicate"));
      } else {
        await attempt(
          shotCombo,
          (event) => {
            if (event.state === "Pressed") {
              void screenshotFlowRef.current();
            }
          },
          tr("app.hotkeyScreenshotLabel"),
        );
      }

      const message = errors.length > 0 ? errors.join("\n") : null;
      setShortcutError(message);
      return message;
    },
    [tr],
  );

  const resumeShortcuts = React.useCallback(() => {
    if (!shortcutsPausedRef.current) return;
    shortcutsPausedRef.current = false;
    const current = settingsRef.current;
    void registerShortcuts(
      current.hotkeyToggle,
      current.hotkeyScreenshot,
    ).then(() => {
      void invoke("update_tray_shortcuts", {
        toggle: current.hotkeyToggle,
        screenshot: current.hotkeyScreenshot,
      }).catch(() => {});
    });
  }, [registerShortcuts]);

  React.useEffect(() => {
    if (!hydrated) return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<{ recording: boolean }>("hotkeys-recording", (event) => {
      if (event.payload.recording) {
        shortcutsPausedRef.current = true;
        for (const combo of registeredShortcutsRef.current) {
          void unregister(combo).catch(() => {});
        }
        registeredShortcutsRef.current = [];
      } else {
        resumeShortcuts();
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [hydrated, resumeShortcuts]);

  // ---------------------------------------------------------------------------
  // Hydration, theme, notifications, shortcuts
  // ---------------------------------------------------------------------------

  React.useEffect(() => {
    let cancelledFlag = false;
    (async () => {
      const [loaded, home] = await Promise.all([
        loadSettings(),
        invoke<string>("get_home_dir").catch(() => ""),
      ]);
      if (cancelledFlag) return;
      setHomeDir(home);
      setSettings(loaded);
      settingsRef.current = loaded;

      // Resume the folder the user last worked in; fall back to the default
      // workspace from settings, then the home directory.
      let ws = home;
      const candidates = [loaded.lastWorkspace, loaded.defaultWorkspace].filter(
        (path) => path.trim().length > 0,
      );
      let restored = false;
      for (const candidate of candidates) {
        try {
          ws = await invoke<string>("resolve_workspace", {
            path: candidate,
          });
          restored = true;
          break;
        } catch {
          // Unavailable directory — try the next candidate.
        }
      }
      if (!restored) {
        try {
          ws = await invoke<string>("resolve_workspace", { path: "" });
        } catch {
          try {
            ws = await invoke<string>("resolve_workspace", { path: home });
          } catch {
            ws = home;
          }
        }
      }
      if (cancelledFlag) return;
      manualWorkspaceRef.current = loaded.lastWorkspace.trim().length > 0;
      setWorkspace(ws);
      workspaceRef.current = ws;
      await refreshBinaryStatus(loaded.opencodePath);
      if (cancelledFlag) return;
      setHydrated(true);
    })();
    return () => {
      cancelledFlag = true;
    };
  }, []);

  React.useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark =
        settings.theme === "dark" ||
        (settings.theme === "system" && media.matches);
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
    };
    apply();
    if (settings.theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [settings.theme]);

  // Apply typography settings as CSS variables so the whole app (including
  // portaled popovers/dialogs) scales together.
  React.useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty(
      "--app-font-size",
      `${clampFontSize(settings.fontSize)}px`,
    );
    const family =
      (settings.fontFamily || DEFAULT_FONT_FAMILY).trim() ||
      DEFAULT_FONT_FAMILY;
    const safeFamily = family.replace(/["\\]/g, "");
    root.style.setProperty(
      "--app-font-family",
      `"${safeFamily}", "JetBrainsMono Nerd Font", "JetBrainsMono NF", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
    );
  }, [settings.fontSize, settings.fontFamily]);

  // Drop the cached command/skill palette when the folder or binary changes;
  // it will be refetched lazily the next time it is actually needed.
  React.useEffect(() => {
    paletteKeyRef.current = null;
    palettePromiseRef.current = null;
    paletteDataRef.current = EMPTY_PALETTE;
    setPaletteData(EMPTY_PALETTE);
    setPaletteError(null);
  }, [workspace, settings.opencodePath]);

  React.useEffect(() => {
    if (!hydrated) return;
    const current = settingsRef.current;
    void registerShortcuts(
      current.hotkeyToggle,
      current.hotkeyScreenshot,
    ).then(() => {
      void invoke("update_tray_shortcuts", {
        toggle: current.hotkeyToggle,
        screenshot: current.hotkeyScreenshot,
      }).catch(() => {});
    });
  }, [hydrated, registerShortcuts]);

  // Resolve the user's current OpenCode model and detect an unconfigured
  // setup when the workspace or binary changes. The model list and command
  // palette are loaded lazily on demand (opening the model menu / palette or
  // submitting `/…` / `@…`), so startup and folder switches stay free of extra
  // `opencode` subprocesses.
  React.useEffect(() => {
    if (!hydrated || !workspace) return;
    void checkSetup(true);
  }, [hydrated, workspace, settings.opencodePath, checkSetup]);

  // Reopen the setup guide from the settings window.
  React.useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen("open-setup-guide", () => {
      openSetupGuide();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [openSetupGuide]);

  React.useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      // Show the window for the first time once settings and layout are ready.
      await invoke("frontend_ready").catch(() => {});
      if (cancelled) return;
      try {
        const granted = await isPermissionGranted();
        if (granted || cancelled) return;
        // The permission sheet steals focus: suppress blur-hide around it.
        suppressBlur(60000);
        const permission = await requestPermission();
        suppressBlur(400);
        if (!cancelled && permission === "granted") {
          await invoke("show_main_window").catch(() => {});
        }
      } catch {
        // Notifications are optional — ignore permission errors.
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hydrated, suppressBlur]);

  React.useEffect(() => {
    if (!hydrated) return;
    void invoke("set_app_language", { language: settings.language }).catch(
      () => {},
    );
  }, [hydrated, settings.language]);

  // Silent update check once per launch (after the window has settled): if a
  // newer signed release is published on GitHub Releases, show a small badge
  // in the header that opens Settings, where the update can be installed.
  React.useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const info = await invoke<UpdateInfo | null>("check_update", {
          channel: settings.updateChannel,
        });
        if (!cancelled && info) setUpdateAvailable(info.version);
      } catch {
        // Offline or updater endpoint unavailable — ignore silently.
      }
    }, 4000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hydrated, settings.updateChannel]);

  // ---------------------------------------------------------------------------
  // OpenCode events + window/tray/webview listeners
  // ---------------------------------------------------------------------------

  // Streaming events arrive for every token. Updating React state (and thus
  // re-parsing Markdown) on each one burns CPU, so text deltas are buffered in
  // a ref and flushed at most every 70 ms (and not at all while the window is
  // hidden). The final flush happens immediately on `done`.
  const schedulePartsFlush = React.useCallback(() => {
    partsDirtyRef.current = true;
    if (partsFlushTimerRef.current !== null) return;
    if (document.hidden) return;
    partsFlushTimerRef.current = window.setTimeout(() => {
      partsFlushTimerRef.current = null;
      if (!partsDirtyRef.current) return;
      if (document.hidden) return;
      partsDirtyRef.current = false;
      setParts(partsRef.current.slice());
    }, 70);
  }, []);

  const handleOpencodeEvent = React.useCallback((ev: OpenCodeEvent) => {
    if (ev.run_id === ignoredRunIdRef.current) return;
    if (activeRunIdRef.current !== null && ev.run_id !== activeRunIdRef.current) {
      return;
    }
    lastRunIdRef.current = ev.run_id;
    if (ev.kind === "started") {
      activeRunIdRef.current = ev.run_id;
    }
    if (ev.kind === "permission_requested") {
      const request: PermissionRequest = {
        run_id: ev.run_id,
        request_id: ev.request_id,
        action: ev.action,
        resources: ev.resources,
        message: ev.message,
        target: ev.target,
      };
      setPendingPermissions((queue) => enqueuePermission(queue, request));
      return;
    }

    const backgroundScheduled =
      scheduledActiveRef.current &&
      scheduledTaskRef.current !== null &&
      scheduledTaskRef.current.workspace !== workspaceRef.current;
    if (backgroundScheduled) {
      if (ev.kind === "done") {
        finishScheduledRef.current(
          Boolean(ev.success && !ev.cancelled && !ev.error),
          ev.error ? sanitizeUserMessage(ev.error, tr, "app.chatError") : null,
        );
      }
      return;
    }

    switch (ev.kind) {
      case "started":
        setPendingPermissions([]);
        break;
      case "step_start":
        setPhase("thinking");
        break;
      case "tool":
        setPhase("tools");
        break;
      case "text": {
        const list = partsRef.current;
        const index = list.findIndex((p) => p.id === ev.part_id);
        if (index >= 0) {
          list[index] = { ...list[index], text: ev.text };
        } else {
          list.push({
            id: ev.part_id || `part-${Date.now()}-${list.length}`,
            text: ev.text,
          });
        }
        schedulePartsFlush();
        break;
      }
      case "error":
        setPendingPermissions([]);
        setError(friendly(ev.message, "app.chatError"));
        break;
      case "done":
        setPendingPermissions([]);
        if (partsFlushTimerRef.current !== null) {
          window.clearTimeout(partsFlushTimerRef.current);
          partsFlushTimerRef.current = null;
        }
        if (partsDirtyRef.current) {
          partsDirtyRef.current = false;
          setParts(partsRef.current.slice());
        }
        setRunning(false);
        setStopping(false);
        setPhase("idle");
        if (ev.cancelled) setCancelled(true);
        if (ev.error) {
          setError((prev) => prev ?? friendly(ev.error, "app.chatError"));
        }
        if (scheduledActiveRef.current) {
          finishScheduledRef.current(
            Boolean(ev.success && !ev.cancelled && !ev.error),
            ev.error ? sanitizeUserMessage(ev.error, tr, "app.chatError") : null,
          );
        }
        if (workspaceRef.current) {
          const ws = workspaceRef.current;
          void (async () => {
            await refreshTabs(ws);
            await refreshTabTitles(ws);
          })();
        }
        break;
      default:
        break;
    }
  }, [schedulePartsFlush, refreshTabs, refreshTabTitles]);

  // Flush buffered text when the window becomes visible again and clean up
  // the pending timer on unmount.
  React.useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden || !partsDirtyRef.current) return;
      partsDirtyRef.current = false;
      setParts(partsRef.current.slice());
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (partsFlushTimerRef.current !== null) {
        window.clearTimeout(partsFlushTimerRef.current);
        partsFlushTimerRef.current = null;
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const add = (promise: Promise<UnlistenFn>) => {
      promise
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch(() => {});
    };

    add(
      listen<OpenCodeEvent>("opencode-event", (event) => {
        handleOpencodeEvent(event.payload);
      }),
    );

    add(
      listen("task-due", () => {
        processScheduledRef.current();
      }),
    );

    add(
      listen("window-shown", () => {
        usageLoadRef.current();
        syncChatStateRef.current();
        window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
      }),
    );

    add(
      listen("take-screenshot", () => {
        void screenshotFlowRef.current();
      }),
    );

    add(
      listen("settings-opened", () => {
        setSettingsOpen(true);
      }),
    );

    add(
      listen("settings-closed", () => {
        setSettingsOpen(false);
        resumeShortcuts();
        window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
      }),
    );

    add(
      listen("open-settings", () => {
        openSettings();
      }),
    );

    add(
      getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (!focused && Date.now() > suppressBlurUntilRef.current) {
          closeOpenMenuRef.current();
          void invoke("hide_main_window").catch(() => {});
        }
      }),
    );

    add(
      getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragging(true);
        } else if (payload.type === "leave") {
          setDragging(false);
        } else if (payload.type === "drop") {
          setDragging(false);
          const images = payload.paths.filter(isImagePath);
          if (images.length > 0) {
            void (async () => {
              for (const path of images) {
                await addAttachment(path, false);
              }
              textareaRef.current?.focus();
            })();
          }
        }
      }),
    );

    return () => {
      disposed = true;
      unlisteners.forEach((unlisten) => {
        try {
          void Promise.resolve(unlisten()).catch(() => {});
        } catch {
          // Listener might already be gone (e.g. during a dev HMR reload).
        }
      });
    };
  }, [addAttachment, handleOpencodeEvent, openSettings, resumeShortcuts]);

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const overlay = document.querySelector(
        '[data-slot="dialog-content"], [data-slot="permission-dialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="tooltip-content"]',
      );
      if (overlay) return;
      event.preventDefault();
      void invoke("hide_main_window").catch(() => {});
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  // ---------------------------------------------------------------------------
  // Window height animation
  // ---------------------------------------------------------------------------

  const responseText = React.useMemo(() => joinParts(parts), [parts]);
  const viewedCard =
    viewedCardIndex !== null && historyCards !== null
      ? (historyCards[viewedCardIndex] ?? null)
      : null;
  const displayUserPrompt = viewedCard ? viewedCard.user_prompt : userPrompt;
  const displayResponseText = viewedCard ? viewedCard.response : responseText;
  const displayAttachments = viewedCard
    ? viewedCard.attachments
    : sentAttachmentCount;
  const displayError = viewedCard
    ? null
    : sanitizeUserMessage(error, t, "app.chatError");
  const displayCancelled = viewedCard ? false : cancelled;
  const displayRunning = viewedCard ? false : running || externalRunning;
  // Skeleton appears only when the first response takes noticeably long, then
  // hands off to the streamed Markdown as soon as the first text arrives.
  const showResponseSkeleton = useDelayedFlag(
    displayRunning && displayResponseText.length === 0,
    600,
  );
  const hasResponse =
    displayUserPrompt.length > 0 ||
    displayResponseText.length > 0 ||
    displayError !== null ||
    displayCancelled ||
    displayRunning;
  React.useEffect(() => {
    setPromptExpanded(false);
  }, [displayUserPrompt, viewedCardIndex]);

  React.useLayoutEffect(() => {
    if (promptExpanded) return;
    const el = promptTextRef.current;
    if (!el) {
      setPromptClamped(false);
      return;
    }
    setPromptClamped(el.scrollHeight > el.clientHeight + 1);
  }, [
    displayUserPrompt,
    viewedCardIndex,
    promptExpanded,
    settings.fontSize,
    settings.fontFamily,
  ]);

  const promptInteractive = promptClamped || promptExpanded;

  const liveCardExists = userPrompt.length > 0;
  const cardTotal =
    (historyCards?.length ?? 0) + (liveCardExists ? 1 : 0);
  const cardCurrent =
    viewedCardIndex !== null ? viewedCardIndex + 1 : cardTotal;
  const cardPosition =
    cardTotal > 1 && cardCurrent > 0
      ? { current: cardCurrent, total: cardTotal }
      : null;
  // Chat responses expand the window to 600px. Menus use their own anchored
  // layout (open_menu_space/close_menu_space) so the card never moves when a
  // dropdown is opened. Settings live in a separate modal window.
  const anyMenuOpen = openMenu !== null;
  const activePermission = pendingPermissions[0] ?? null;
  const chatExpanded =
    hasResponse || setupGuideOpen || pendingPermissions.length > 0;
  const cardFillsWindow = chatExpanded;

  const compactHeight =
    COMPACT_HEIGHT +
    (attachments.length > 0 ? ATTACHMENTS_EXTRA : 0) +
    Math.min(inputExtra, 110);
  const targetHeight = chatExpanded ? EXPANDED_HEIGHT : compactHeight;

  chatExpandedRef.current = chatExpanded;
  compactHeightRef.current = compactHeight;

  React.useEffect(() => {
    if (!hydrated) return;
    // While a menu owns the anchored window layout, the regular centered
    // resize animation must stay out of the way.
    if (anyMenuOpen && !chatExpanded) return;
    if (animationRef.current) cancelAnimationFrame(animationRef.current);
    const start = currentHeightRef.current;
    if (start === targetHeight) {
      if (!sizeInitializedRef.current) {
        sizeInitializedRef.current = true;
        void invoke("set_window_height", { height: targetHeight }).catch(
          () => {},
        );
      }
      return;
    }
    sizeInitializedRef.current = true;
    const startTime = performance.now();
    const duration = 190;
    const step = (now: number) => {
      const progress = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      const height = Math.round(start + (targetHeight - start) * eased);
      if (height !== currentHeightRef.current) {
        currentHeightRef.current = height;
        void invoke("set_window_height", { height }).catch(() => {});
      }
      if (progress < 1) {
        animationRef.current = requestAnimationFrame(step);
      } else {
        animationRef.current = null;
      }
    };
    animationRef.current = requestAnimationFrame(step);
    return () => {
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
    };
  }, [targetHeight, hydrated, anyMenuOpen, chatExpanded]);

  // ---------------------------------------------------------------------------
  // Slash-command and @skill palette
  // ---------------------------------------------------------------------------

  const paletteCommands = React.useMemo<CommandOption[]>(
    () => [
      { name: "task", description: t("task.commandDescription") },
      ...paletteData.commands.filter((command) => command.name !== "task"),
    ],
    [paletteData.commands, t],
  );

  const paletteResult = React.useMemo(
    () =>
      promptPalette
        ? filterPaletteItems(
            promptPalette.kind,
            promptPalette.query,
            paletteCommands,
            paletteData.skills,
          )
        : { items: [], total: 0 },
    [promptPalette, paletteCommands, paletteData.skills],
  );
  const paletteItems = paletteResult.items;
  const paletteTotal = paletteResult.total;
  const safePaletteIndex =
    paletteItems.length > 0
      ? Math.min(paletteIndex, paletteItems.length - 1)
      : 0;

  React.useEffect(() => {
    setPaletteIndex(0);
  }, [promptPalette?.kind, promptPalette?.query]);

  const insertPaletteItem = (item: PaletteItem) => {
    const trigger = promptPaletteRef.current;
    if (!trigger) return;
    if (item.kind === "command" && item.id === "task") {
      const next = (
        input.slice(0, trigger.start) + input.slice(trigger.end)
      ).trimStart();
      closePromptPalette();
      setInput(next);
      historyIndexRef.current = null;
      historyDraftRef.current = next;
      setTaskMode(true);
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus();
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      });
      return;
    }
    const insert =
      item.kind === "command" ? `/${item.id} ` : `@${item.id} `;
    const next =
      input.slice(0, trigger.start) + insert + input.slice(trigger.end);
    const caret = trigger.start + insert.length;
    closePromptPalette();
    setInput(next);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(caret, caret);
      }
    });
  };

  const handlePromptChange = (value: string) => {
    historyIndexRef.current = null;
    historyDraftRef.current = value;
    setInput(value);
    const caret = textareaRef.current?.selectionStart ?? value.length;
    const trigger = detectPalette(value, caret);
    if (!trigger) {
      closePromptPalette();
      return;
    }
    if (openMenuRef.current) {
      const kind = openMenuRef.current;
      void handleMenuOpenChange(kind, false);
    }
    openPromptPalette(trigger);
  };

  const handlePaletteKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ): boolean => {
    if (!promptPaletteRef.current) return false;
    if (event.key === "ArrowDown" && !event.shiftKey) {
      event.preventDefault();
      setPaletteIndex((index) =>
        paletteItems.length > 0
          ? Math.min(
              paletteItems.length - 1,
              Math.min(index, paletteItems.length - 1) + 1,
            )
          : 0,
      );
      return true;
    }
    if (event.key === "ArrowUp" && !event.shiftKey) {
      event.preventDefault();
      setPaletteIndex((index) =>
        Math.max(0, Math.min(index, paletteItems.length - 1) - 1),
      );
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePromptPalette();
      return true;
    }
    if (
      event.key === "Tab" ||
      (event.key === "Enter" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing)
    ) {
      const item = paletteItems[safePaletteIndex];
      if (!item) {
        closePromptPalette();
        if (event.key === "Enter") return false;
        event.preventDefault();
        return true;
      }
      event.preventDefault();
      insertPaletteItem(item);
      return true;
    }
    return false;
  };

  const placeCaretAtEnd = React.useCallback(() => {
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }, []);

  const handleHistoryNavigate = React.useCallback(
    (direction: "older" | "newer"): boolean => {
      const list = promptHistoryRef.current;
      if (list.length === 0) return false;
      closePromptPalette();
      const cursor = historyIndexRef.current;
      if (direction === "older") {
        if (cursor === null) {
          if (inputRef.current.length > 0) return false;
          historyDraftRef.current = inputRef.current;
          historyIndexRef.current = list.length - 1;
          setInput(list[list.length - 1]);
        } else if (cursor > 0) {
          historyIndexRef.current = cursor - 1;
          setInput(list[cursor - 1]);
        }
        placeCaretAtEnd();
        return true;
      }
      if (cursor === null) return false;
      if (cursor < list.length - 1) {
        historyIndexRef.current = cursor + 1;
        setInput(list[cursor + 1]);
      } else {
        historyIndexRef.current = null;
        setInput(historyDraftRef.current);
      }
      placeCaretAtEnd();
      return true;
    },
    [closePromptPalette, placeCaretAtEnd],
  );

  const loadSessionCards = React.useCallback(async (): Promise<ChatCard[]> => {
    if (historyCardsRef.current !== null) return historyCardsRef.current;
    if (cardsLoadingRef.current) return cardsLoadingRef.current;
    const seq = cardsLoadSeqRef.current;
    const ws = workspaceRef.current;
    const binary = settingsRef.current.opencodePath.trim();
    const promise = invoke<ChatCard[]>("get_session_cards", {
      binary: binary ? binary : null,
      workspace: ws,
    }).then((list) => {
      if (seq !== cardsLoadSeqRef.current || workspaceRef.current !== ws) {
        return [];
      }
      let cards = Array.isArray(list) ? list : [];
      const livePrompt = userPromptRef.current.trim();
      if (
        cards.length > 0 &&
        livePrompt &&
        cards[cards.length - 1].user_prompt.trim() === livePrompt
      ) {
        cards = cards.slice(0, -1);
      }
      historyCardsRef.current = cards;
      setHistoryCards(cards);
      return cards;
    });
    cardsLoadingRef.current = promise;
    try {
      return await promise;
    } finally {
      if (cardsLoadingRef.current === promise) {
        cardsLoadingRef.current = null;
      }
    }
  }, []);

  const navigateCards = React.useCallback(
    async (direction: "older" | "newer") => {
      closePromptPalette();
      if (viewedCardIndexRef.current === null) {
        if (direction === "newer") return;
        let cards: ChatCard[];
        try {
          cards = await loadSessionCards();
        } catch (err) {
          showToast(friendly(err, "app.chatHistoryError"));
          return;
        }
        if (cards.length === 0 || historyCardsRef.current !== cards) return;
        viewedCardIndexRef.current = cards.length - 1;
        setViewedCardIndex(cards.length - 1);
        scrollResponseToTop();
        return;
      }
      const index = viewedCardIndexRef.current;
      const cards = historyCardsRef.current ?? [];
      if (direction === "older") {
        if (index <= 0) return;
        viewedCardIndexRef.current = index - 1;
        setViewedCardIndex(index - 1);
      } else if (index >= cards.length - 1) {
        viewedCardIndexRef.current = null;
        setViewedCardIndex(null);
      } else {
        viewedCardIndexRef.current = index + 1;
        setViewedCardIndex(index + 1);
      }
      scrollResponseToTop();
    },
    [closePromptPalette, loadSessionCards, scrollResponseToTop, showToast],
  );
  cardNavigateRef.current = (direction) => {
    void navigateCards(direction);
  };

  React.useEffect(() => {
    if (!hydrated || !workspace) return;
    if (!userPrompt || historyCards !== null) return;
    void loadSessionCards().catch(() => {});
  }, [hydrated, workspace, userPrompt, historyCards, loadSessionCards]);

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        !event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const isCardKey = event.key === "ArrowUp" || event.key === "ArrowDown";
      const isTabKey = event.key === "ArrowLeft" || event.key === "ArrowRight";
      if (!isCardKey && !isTabKey) return;
      if (hasOpenShortcutOverlay()) return;
      if (isEditableTarget(event.target)) return;
      if (isTabKey) {
        if (event.repeat) return;
        event.preventDefault();
        tabNavigateRef.current(
          event.key === "ArrowLeft" ? "previous" : "next",
        );
        return;
      }
      event.preventDefault();
      cardNavigateRef.current(event.key === "ArrowUp" ? "older" : "newer");
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // ---------------------------------------------------------------------------
  // Task actions
  // ---------------------------------------------------------------------------

  const submit = React.useCallback(async () => {
    const prompt = input.trim();
    if (!prompt || running || !workspace) return;
    if (submittingRef.current) return;
    if (scheduledActiveRef.current) {
      showToast(tr("task.busy"));
      return;
    }
    // `/task` is a Peeks-local command: never forwarded to OpenCode.
    const taskMatch = /^\/task(?:\s+([\s\S]*))?$/.exec(prompt);
    if (taskMatch) {
      closePromptPalette();
      const rest = taskMatch[1] ?? "";
      setInput(rest);
      historyIndexRef.current = null;
      historyDraftRef.current = rest;
      setTaskMode(true);
      placeCaretAtEnd();
      return;
    }
    if (binaryStatus && !binaryStatus.ok) {
      openSettings();
      return;
    }
    closePromptPalette();

    // Commands and `@skill` mentions need the palette data. Load it on demand
    // (it is normally already cached after the palette opened).
    let palette = paletteDataRef.current;
    if (prompt.startsWith("/")) {
      const binary = settings.opencodePath;
      const key = `${binary.trim()}|${workspace}`;
      if (paletteKeyRef.current !== key) {
        submittingRef.current = true;
        try {
          palette = await loadPaletteData(workspace, binary);
        } finally {
          submittingRef.current = false;
        }
      }
    }

    let commandName: string | null = null;
    let argsText = prompt;
    if (prompt.startsWith("/")) {
      const matched = [...palette.commands]
        .sort((a, b) => b.name.length - a.name.length)
        .find(
          (command) =>
            prompt === `/${command.name}` ||
            prompt.startsWith(`/${command.name} `),
        );
      if (matched) {
        commandName = matched.name;
        argsText = prompt.slice(1 + matched.name.length).trimStart();
      }
    }
    const mentionedSkills = commandName
      ? Array.from(
          new Set(
            Array.from(argsText.matchAll(/@([A-Za-z0-9_:./-]+)/g))
              .map((match) => match[1])
              .filter((id) =>
                palette.skills.some((skill) => skill.id === id),
              ),
          ),
        )
      : [];

    const sentAttachments = attachmentsRef.current;
    const files = sentAttachments.map((a) => a.path);
    const attachmentCount = sentAttachments.length;

    activeRunIdRef.current = null;
    ignoredRunIdRef.current = null;
    resetCardNavigation();

    setUserPrompt(prompt);
    setSentAttachmentCount(attachmentCount);
    setInput("");
    setInputExtra(0);
    historyIndexRef.current = null;
    historyDraftRef.current = "";
    attachmentsRef.current = [];
    setAttachments([]);
    replaceParts([]);
    setError(null);
    setCancelled(false);
    setStopping(false);
    setPendingPermissions([]);
    setRunning(true);
    setPhase("thinking");
    scrollResponseToTop();

    try {
      const id = await invoke<number>("run_opencode", {
        prompt: commandName ? argsText : prompt,
        displayPrompt: prompt,
        cwd: workspace,
        files,
        model: settings.model.trim() ? settings.model.trim() : null,
        extraArgs:
          !commandName && settings.extraArgs.trim()
            ? settings.extraArgs.trim()
            : null,
        binary: settings.opencodePath.trim() ? settings.opencodePath.trim() : null,
        command: commandName,
        skills: mentionedSkills.length > 0 ? mentionedSkills : null,
      });
      if (activeRunIdRef.current === null) {
        activeRunIdRef.current = id;
        lastRunIdRef.current = id;
      }
      const history = promptHistoryRef.current;
      if (history[history.length - 1] !== prompt) {
        const next = [...history, prompt];
        if (next.length > MAX_PROMPT_HISTORY) {
          next.splice(0, next.length - MAX_PROMPT_HISTORY);
        }
        promptHistoryRef.current = next;
      }
    } catch (err) {
      activeRunIdRef.current = null;
      setRunning(false);
      setStopping(false);
      setPhase("idle");
      setUserPrompt("");
      setInput(prompt);
      historyDraftRef.current = prompt;
      attachmentsRef.current = sentAttachments;
      setAttachments(sentAttachments);
      setError(friendly(err, "app.chatError"));
    }
  }, [
    input,
    running,
    workspace,
    binaryStatus,
    settings.model,
    settings.extraArgs,
    settings.opencodePath,
    scrollResponseToTop,
    closePromptPalette,
    openSettings,
    loadPaletteData,
    replaceParts,
    resetCardNavigation,
    placeCaretAtEnd,
    showToast,
    tr,
  ]);

  const handlePermissionDecision = React.useCallback(
    async (request: PermissionRequest, decision: PermissionDecision) => {
      try {
        await invoke("reply_permission", {
          runId: request.run_id,
          requestId: request.request_id,
          decision,
        });
      } catch (err) {
        showToast(friendly(err, "app.permissionError"));
      } finally {
        setPendingPermissions((queue) =>
          removePermission(queue, request.request_id),
        );
      }
    },
    [friendly, showToast],
  );

  const stopTask = React.useCallback(async () => {
    if (!running || stopping) return;
    setPendingPermissions([]);
    setStopping(true);
    try {
      await invoke("stop_opencode");
    } catch (err) {
      setStopping(false);
      showToast(friendly(err, "app.stopError"));
    }
  }, [friendly, running, stopping, showToast]);

  const handleScheduleOpenChange = React.useCallback(
    (open: boolean) => {
      if (open) void openSchedule();
      else closeSchedule();
    },
    [closeSchedule, openSchedule],
  );

  const cancelTaskMode = React.useCallback(() => {
    closeSchedule();
    setTaskMode(false);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [closeSchedule]);

  const confirmSchedule = React.useCallback(
    async (promptValue: string, schedule: TaskSchedule): Promise<string | null> => {
      const prompt = promptValue.trim();
      if (!prompt) return tr("task.errorPrompt");
      const ws = workspaceRef.current;
      if (!ws) return tr("task.errorWorkspace");
      let task: ScheduledTask;
      try {
        task = await invoke<ScheduledTask>("create_task", {
          prompt,
          workspace: ws,
          schedule,
        });
      } catch (err) {
        return translateTaskError(rawErrorMessage(err), tr);
      }
      void loadTasks();
      closeSchedule();
      setTaskMode(false);
      setInput("");
      setInputExtra(0);
      historyIndexRef.current = null;
      historyDraftRef.current = "";
      const tempPaths = new Set(createdTempRef.current);
      for (const attachment of attachmentsRef.current) {
        if (attachment.temp) tempPaths.add(attachment.path);
      }
      createdTempRef.current.clear();
      attachmentsRef.current = [];
      setAttachments([]);
      if (tempPaths.size > 0) {
        void invoke("cleanup_temp_screenshots", {
          paths: Array.from(tempPaths),
        }).catch(() => {});
      }
      showToast(
        tr("task.scheduledToast", {
          time: formatLocalDateTime(
            task.next_run_at ?? Date.now(),
            languageRef.current,
          ),
        }),
      );
      window.requestAnimationFrame(() => textareaRef.current?.focus());
      return null;
    },
    [closeSchedule, loadTasks, showToast, tr],
  );

  const updateTask = React.useCallback(
    async (
      task: ScheduledTask,
      prompt: string,
      schedule: TaskSchedule,
    ): Promise<string | null> => {
      try {
        await invoke<ScheduledTask>("update_task", {
          taskId: task.id,
          prompt,
          schedule,
        });
      } catch (err) {
        return translateTaskError(rawErrorMessage(err), tr);
      }
      await loadTasks();
      showToast(tr("task.updatedToast"));
      return null;
    },
    [loadTasks, showToast, tr],
  );

  const toggleTask = React.useCallback(
    async (task: ScheduledTask, enabled: boolean) => {
      try {
        await invoke<ScheduledTask>("set_task_enabled", {
          taskId: task.id,
          enabled,
        });
      } catch (err) {
        showToast(translateTaskError(rawErrorMessage(err), tr));
      }
      await loadTasks();
    },
    [loadTasks, showToast, tr],
  );

  const deleteTask = React.useCallback(
    async (task: ScheduledTask) => {
      if (pendingScheduledRef.current?.id === task.id) {
        pendingScheduledRef.current = null;
      }
      setTasks((current) => current.filter((item) => item.id !== task.id));
      if (tasks.length <= 1) {
        void handleMenuOpenChange("tasks", false);
      }
      try {
        await invoke("delete_task", { taskId: task.id });
      } catch (err) {
        showToast(translateTaskError(rawErrorMessage(err), tr));
        await loadTasks();
      }
    },
    [handleMenuOpenChange, loadTasks, showToast, tasks.length, tr],
  );

  const finishScheduledRun = React.useCallback(
    async (success: boolean, error: string | null) => {
      const task = scheduledTaskRef.current;
      scheduledActiveRef.current = false;
      scheduledTaskRef.current = null;
      scheduledRunIdRef.current = null;
      activeRunIdRef.current = null;
      if (task) {
        try {
          await invoke("complete_task_run", {
            taskId: task.id,
            success,
            error,
          });
        } catch {
          // Best-effort result recording.
        }
      }
      void loadTasks();
      processScheduledRef.current();
    },
    [loadTasks],
  );

  finishScheduledRef.current = (success, error) => {
    void finishScheduledRun(success, error);
  };

  const startScheduledRun = React.useCallback(async (task: ScheduledTask) => {
    scheduledActiveRef.current = true;
    scheduledTaskRef.current = task;
    scheduledRunIdRef.current = null;
    pendingScheduledRef.current = null;
    activeRunIdRef.current = null;
    const visible = workspaceRef.current === task.workspace;
    if (visible) {
      setUserPrompt(task.prompt);
      replaceParts([]);
      setSentAttachmentCount(0);
      setError(null);
      setCancelled(false);
      setPendingPermissions([]);
      setRunning(true);
      setStopping(false);
      setPhase("thinking");
      scrollResponseToTop();
    }
    let runId: number;
    try {
      runId = await invoke<number>("run_opencode", {
        prompt: task.prompt,
        displayPrompt: task.prompt,
        cwd: task.workspace,
        files: [],
        model: settingsRef.current.model.trim() || null,
        extraArgs: settingsRef.current.extraArgs.trim() || null,
        binary: settingsRef.current.opencodePath.trim() || null,
        command: null,
        skills: null,
        notifyAlways: workspaceRef.current !== task.workspace,
      });
    } catch (err) {
      const raw = rawErrorMessage(err);
      const message = friendly(err, "task.errorGeneric");
      if (visible) {
        setRunning(false);
        setPhase("idle");
      }
      if (raw.includes("уже выполняется")) {
        // Another run owns the single OpenCode slot; retry once it finishes.
        scheduledActiveRef.current = false;
        scheduledTaskRef.current = null;
        pendingScheduledRef.current = task;
        return;
      }
      const windowVisible = await getCurrentWindow()
        .isVisible()
        .catch(() => false);
      const otherWorkspace = workspaceRef.current !== task.workspace;
      if (!windowVisible || otherWorkspace) {
        try {
          await invoke("notify_task_result", {
            success: false,
            prompt: task.prompt,
            detail: message,
          });
        } catch {
          // Notifications are optional — ignore permission errors.
        }
      }
      scheduledActiveRef.current = false;
      scheduledTaskRef.current = null;
      scheduledRunIdRef.current = null;
      try {
        await invoke("complete_task_run", {
          taskId: task.id,
          success: false,
          error: message,
        });
      } catch {
        // Best-effort result recording.
      }
      void loadTasks();
      processScheduledRef.current();
      return;
    }
    scheduledRunIdRef.current = runId;
  }, [friendly, replaceParts, scrollResponseToTop, loadTasks]);

  const processScheduled = React.useCallback(async () => {
    if (!hydratedRef.current) return;
    if (scheduledActiveRef.current || claimingRef.current) return;
    if (runningRef.current || externalRunningRef.current) return;
    if (pendingScheduledRef.current) {
      const pending = pendingScheduledRef.current;
      pendingScheduledRef.current = null;
      await startScheduledRun(pending);
      return;
    }
    claimingRef.current = true;
    let task: ScheduledTask | null = null;
    try {
      task = await invoke<ScheduledTask | null>("claim_due_task");
    } catch {
      task = null;
    } finally {
      claimingRef.current = false;
    }
    if (!task) return;
    void loadTasks();
    if (
      runningRef.current ||
      externalRunningRef.current ||
      scheduledActiveRef.current
    ) {
      // At most one pending scheduled run is held in memory.
      pendingScheduledRef.current = task;
      return;
    }
    await startScheduledRun(task);
  }, [loadTasks, startScheduledRun]);

  processScheduledRef.current = () => {
    void processScheduled();
  };

  React.useEffect(() => {
    if (!hydrated || running || externalRunning) return;
    processScheduledRef.current();
  }, [hydrated, running, externalRunning]);

  const newChat = React.useCallback(async () => {
    closePromptPalette();
    closeSchedule();
    setTaskMode(false);
    if (switchingSessionRef.current) return;
    const ws = workspaceRef.current;
    if (!ws) return;
    const previousTabId = activeTabRef.current;
    const previousTab = tabsRef.current.find((tab) => tab.id === previousTabId);
    const previousIsUntouchedDraft =
      Boolean(previousTab) &&
      previousTab!.draft &&
      !previousTab!.session_id &&
      !userPromptRef.current &&
      partsRef.current.length === 0;
    if (!previousIsUntouchedDraft) {
      await stopLocalRunForSwitch();
    }
    switchingSessionRef.current = true;
    try {
      const view = await invoke<SessionTabsView>("create_draft_tab", {
        workspace: ws,
      });
      if (workspaceRef.current !== ws) return;
      const sameDraft =
        view.active_tab === previousTabId && previousIsUntouchedDraft;
      applyTabsView(view, false);
      if (sameDraft) {
        textareaRef.current?.focus();
        return;
      }

      const tempPaths = new Set<string>(createdTempRef.current);
      for (const attachment of attachmentsRef.current) {
        if (attachment.temp) tempPaths.add(attachment.path);
      }
      createdTempRef.current.clear();
      if (tempPaths.size > 0) {
        void invoke("cleanup_temp_screenshots", {
          paths: Array.from(tempPaths),
        }).catch(() => {});
      }

      attachmentsRef.current = [];
      historyIndexRef.current = null;
      historyDraftRef.current = "";
      setAttachments([]);
      setInput("");
      setInputExtra(0);
      textareaRef.current?.focus();
    } catch (err) {
      showToast(friendly(err, "app.newChatError"));
      if (workspaceRef.current) void refreshTabs(workspaceRef.current);
    } finally {
      switchingSessionRef.current = false;
    }
  }, [
    applyTabsView,
    closePromptPalette,
    closeSchedule,
    friendly,
    refreshTabs,
    showToast,
    stopLocalRunForSwitch,
  ]);

  const selectSession = React.useCallback(
    async (session: SessionSummary) => {
      void handleMenuOpenChange("history", false);
      if (switchingSessionRef.current) return;
      switchingSessionRef.current = true;
      setSwitchingSessionId(session.id);
      closePromptPalette();
      await stopLocalRunForSwitch();
      try {
        const binary = settingsRef.current.opencodePath.trim();
        const view = await invoke<SessionTabsView>("open_session_tab", {
          binary: binary ? binary : null,
          workspace: workspaceRef.current,
          sessionId: session.id,
          title: session.title || "",
        });
        applyTabsView(view, true);
      } catch (err) {
        showToast(friendly(err, "app.openChatError"));
      } finally {
        switchingSessionRef.current = false;
        setSwitchingSessionId(null);
      }
    },
    [
      applyTabsView,
      closePromptPalette,
      friendly,
      handleMenuOpenChange,
      showToast,
      stopLocalRunForSwitch,
    ],
  );

  const selectTab = React.useCallback(
    async (tab: SessionTab) => {
      if (switchingSessionRef.current) return;
      if (tab.id === activeTabRef.current) {
        textareaRef.current?.focus();
        return;
      }
      switchingSessionRef.current = true;
      closePromptPalette();
      await stopLocalRunForSwitch();
      try {
        const binary = settingsRef.current.opencodePath.trim();
        const view = await invoke<SessionTabsView>("switch_session_tab", {
          binary: binary ? binary : null,
          workspace: workspaceRef.current,
          tabId: tab.id,
        });
        applyTabsView(view, true);
      } catch (err) {
        showToast(friendly(err, "app.openChatError"));
        if (workspaceRef.current) void refreshTabs(workspaceRef.current);
      } finally {
        switchingSessionRef.current = false;
      }
    },
    [
      applyTabsView,
      closePromptPalette,
      friendly,
      refreshTabs,
      showToast,
      stopLocalRunForSwitch,
    ],
  );

  const navigateTab = React.useCallback(
    (direction: "previous" | "next") => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const index = list.findIndex((tab) => tab.id === activeTabRef.current);
      if (index < 0) return;
      const target =
        direction === "previous" ? list[index - 1] : list[index + 1];
      if (!target) return;
      void selectTab(target);
    },
    [selectTab],
  );
  tabNavigateRef.current = navigateTab;

  const closeTab = React.useCallback(
    async (tab: SessionTab) => {
      if (switchingSessionRef.current) return;
      switchingSessionRef.current = true;
      if (tab.id === activeTabRef.current) {
        await stopLocalRunForSwitch();
      }
      try {
        const binary = settingsRef.current.opencodePath.trim();
        const result = await invoke<CloseSessionTabView>("close_session_tab", {
          binary: binary ? binary : null,
          workspace: workspaceRef.current,
          tabId: tab.id,
        });
        if (result.active_changed) {
          applyTabsView(result.tabs, true);
        } else {
          applyTabsMeta(result.tabs);
        }
      } catch (err) {
        showToast(friendly(err, "app.openChatError"));
        if (workspaceRef.current) void refreshTabs(workspaceRef.current);
      } finally {
        switchingSessionRef.current = false;
      }
    },
    [
      applyTabsMeta,
      applyTabsView,
      friendly,
      refreshTabs,
      showToast,
      stopLocalRunForSwitch,
    ],
  );

  React.useEffect(() => {
    const focusMenuInput = () => {
      window.requestAnimationFrame(() => {
        const input = document.querySelector<HTMLInputElement>(
          '[data-slot="popover-content"] [data-slot="command-input"]',
        );
        input?.focus();
        input?.select();
      });
    };
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (
        !event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "f") {
        event.preventDefault();
        closePromptPalette();
        if (openMenuRef.current === "search") {
          focusMenuInput();
        } else {
          void handleMenuOpenChange("search", true);
        }
        return;
      }
      if (key === "t" || key === "n") {
        event.preventDefault();
        closeOpenMenuRef.current();
        void newChat();
        return;
      }
      if (key === "h") {
        event.preventDefault();
        closePromptPalette();
        if (openMenuRef.current === "history") {
          focusMenuInput();
        } else {
          void handleMenuOpenChange("history", true);
        }
        return;
      }
      if (key === "w" || event.code === "KeyW") {
        event.preventDefault();
        const active = tabsRef.current.find(
          (tab) => tab.id === activeTabRef.current,
        );
        if (active) void closeTab(active);
        return;
      }
      if (key === "," || event.code === "Comma") {
        event.preventDefault();
        openSettings();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    closeTab,
    closePromptPalette,
    handleMenuOpenChange,
    newChat,
    openSettings,
  ]);

  const handleSaveSettings = React.useCallback(
    async (next: Settings): Promise<string | null> => {
      let ws = workspaceRef.current;
      if (!manualWorkspaceRef.current) {
        try {
          ws = await invoke<string>("resolve_workspace", {
            path: next.defaultWorkspace || "",
          });
        } catch (err) {
          return friendly(err, "app.defaultWorkspaceError");
        }
      }
      const merged: Settings = {
        ...next,
        lastWorkspace: ws,
        recentWorkspaces: settingsRef.current.recentWorkspaces,
      };
      try {
        await saveSettings(merged);
      } catch (err) {
        return friendly(err, "app.saveSettingsError");
      }
      settingsRef.current = merged;
      setSettings(merged);
      void refreshBinaryStatus(merged.opencodePath);
      try {
        await invoke("set_autostart", { enabled: merged.launchAtLogin });
      } catch (err) {
        return friendly(err, "app.autostartError");
      }

      if (ws !== workspaceRef.current) {
        setWorkspace(ws);
        workspaceRef.current = ws;
      }

      const shortcutResult = await registerShortcuts(
        merged.hotkeyToggle,
        merged.hotkeyScreenshot,
      );
      void invoke("update_tray_shortcuts", {
        toggle: merged.hotkeyToggle,
        screenshot: merged.hotkeyScreenshot,
      }).catch(() => {});
      return shortcutResult;
    },
    [registerShortcuts, tr],
  );

  React.useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<{ id: number; settings: Settings }>(
      "settings-save-request",
      (event) => {
        const { id, settings: next } = event.payload;
        void handleSaveSettings(next)
          .then((error) =>
            emitTo("settings", "settings-save-result", { id, error }),
          )
          .catch((err) =>
            emitTo("settings", "settings-save-result", {
              id,
              error: friendly(err, "app.saveSettingsError"),
            }),
          )
          .catch(() => {});
      },
    )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [handleSaveSettings]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const workspaceLabel = !hydrated
    ? "…"
    : workspace === homeDir
      ? "~"
      : basename(workspace) || t("app.folderFallback");

  const binaryMissing = binaryStatus !== null && !binaryStatus.ok;
  const phaseLabel =
    phase === "tools" ? t("app.phaseTools") : t("app.phaseThinking");

  const effectiveModelId = (settings.model.trim() || currentModel || "").trim();
  const effectiveModelOption = models.find(
    (item) => item.id === effectiveModelId,
  );
  const modelProvider =
    effectiveModelOption?.provider ??
    (effectiveModelId.includes("/") ? effectiveModelId.split("/")[0] : "");

  return (
    <I18nProvider lang={settings.language}>
    <div
      className="relative h-screen w-screen overflow-hidden p-3"
      style={{ paddingTop: 12 + menuLift }}
    >
      <div
        className={cn(
          "spotlight-card relative flex w-full flex-col overflow-hidden rounded-2xl p-2.5 transition-[filter,opacity,transform] duration-200",
          cardFillsWindow ? "h-full" : "h-auto",
          settingsOpen &&
            "pointer-events-none scale-[0.99] select-none opacity-80 blur-[1.2px]",
          dragging && "ring-2 ring-primary/80 ring-offset-0",
        )}
      >
        {/* Header */}
        <header className="flex h-6 shrink-0 items-center gap-1.5 pl-2.5 pr-2.5">
          <Popover
            open={workspaceOpen}
            onOpenChange={(open) =>
              void handleMenuOpenChange("workspace", open)
            }
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="icon-hit -ml-1.5 h-6 min-w-0 max-w-[140px] shrink gap-1.5 rounded-md px-1.5 fs-ui font-medium text-foreground/90 hover:bg-muted/60"
                aria-label={t("app.workspaceAria")}
              >
                <Folder className="size-3.5 shrink-0 text-primary" />
                <span className="min-w-0 truncate">{workspaceLabel}</span>
                <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              side={menuFlipUp ? "top" : "bottom"}
              sideOffset={menuFlipUp ? 16 : 6}
              className="w-[340px] gap-0 overflow-hidden p-0"
            >
              <Command>
                <CommandInput placeholder={t("app.searchWorkspaces")} />
                <CommandList>
                  <CommandEmpty>{t("app.noWorkspaces")}</CommandEmpty>
                  {settings.recentWorkspaces.length > 0 && (
                    <CommandGroup heading={t("app.groupRecent")}>
                      {settings.recentWorkspaces.map((path) => (
                        <CommandItem
                          key={path}
                          value={`${basename(path)} ${path}`}
                          onSelect={() => {
                            void handleMenuOpenChange("workspace", false);
                            applyWorkspace(path);
                          }}
                        >
                          <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                          <div className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate fs-ui">
                              {basename(path)}
                            </span>
                            <span className="truncate fs-ui-xs text-muted-foreground">
                              {path}
                            </span>
                          </div>
                          {path === workspace && (
                            <Check className="size-3.5 shrink-0 text-primary" />
                          )}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  )}
                  <CommandSeparator />
                  <CommandGroup heading={t("app.groupActions")}>
                    <CommandItem
                      value={`${t("app.chooseFolder")} directory open`}
                      onSelect={() => {
                        void handleMenuOpenChange("workspace", false);
                        void chooseWorkspace();
                      }}
                    >
                      <FolderOpen className="size-3.5" />
                      <span>{t("app.chooseFolder")}</span>
                    </CommandItem>
                    <CommandItem
                      value={`${t("app.setupGuideItem")} setup guide`}
                      onSelect={() => {
                        void handleMenuOpenChange("workspace", false);
                        openSetupGuide();
                      }}
                    >
                      <BookOpen className="size-3.5" />
                      <span>{t("app.setupGuideItem")}</span>
                    </CommandItem>
                    <CommandItem
                      value={`${t("app.defaultWorkspaceItem")} reset default`}
                      onSelect={() => {
                        void handleMenuOpenChange("workspace", false);
                        void resetToDefaultWorkspace();
                      }}
                    >
                      <RotateCcw className="size-3.5" />
                      <span>{t("app.defaultWorkspaceItem")}</span>
                    </CommandItem>
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>

          {!binaryMissing && (
            <>
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border/80" />
              <ModelPicker
                open={modelOpen}
                onOpenChange={(open) =>
                  void handleMenuOpenChange("model", open)
                }
                side={menuFlipUp ? "top" : "bottom"}
                value={settings.model}
                currentModel={currentModel}
                models={models}
                connectedProviders={connectedProviders}
                loading={modelsLoading}
                error={modelsError}
                onSelect={selectModel}
                onRetry={() =>
                  void loadModels(
                    workspaceRef.current,
                    settingsRef.current.opencodePath,
                    true,
                  )
                }
              />
            </>
          )}

          <div className="-mr-1.5 ml-auto flex shrink-0 items-center gap-1">
            {binaryMissing && !running && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 gap-1 rounded-md px-1.5 fs-ui-sm text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={openSettings}
                  >
                    <AlertTriangle className="size-3.5" />
                    {t("app.opencodeNotFound")}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[320px]">
                  {t("app.opencodeNotFoundHint")}
                </TooltipContent>
              </Tooltip>
            )}

            {shortcutError && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="icon-hit size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    aria-label={t("app.hotkeyErrorAria")}
                    onClick={openSettings}
                  >
                    <AlertTriangle className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[340px] whitespace-pre-line">
                  {shortcutError}
                </TooltipContent>
              </Tooltip>
            )}

            {updateAvailable && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="icon-hit relative size-6 rounded-md text-foreground hover:bg-muted/60"
                    aria-label={t("app.updateAvailableAria", {
                      version: updateAvailable,
                    })}
                    onClick={openSettings}
                  >
                    <Download className="size-3.5" />
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("app.updateTooltip", { version: updateAvailable })}
                </TooltipContent>
              </Tooltip>
            )}

            {tasks.length > 0 && (
              <TasksPopover
                open={tasksOpen}
                onOpenChange={(open) =>
                  void handleMenuOpenChange("tasks", open)
                }
                side={menuFlipUp ? "top" : "bottom"}
                tasks={tasks}
                onToggle={toggleTask}
                onDelete={deleteTask}
                onUpdate={updateTask}
              />
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="icon-hit size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label={t("app.newChatAria")}
                  onClick={() => void newChat()}
                >
                  <Plus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("app.newChatTooltip")}
              </TooltipContent>
            </Tooltip>

            <SessionSearchMenu
              open={searchOpen}
              onOpenChange={(open) =>
                void handleMenuOpenChange("search", open)
              }
              side={menuFlipUp ? "top" : "bottom"}
              sessions={sessions}
              loading={sessionsLoading}
              error={sessionsError}
              onSelect={(session) => {
                void handleMenuOpenChange("search", false);
                void selectSession(session);
              }}
              onRetry={() =>
                void loadSessions(
                  workspaceRef.current,
                  settingsRef.current.opencodePath,
                )
              }
            />

            <ChatHistoryMenu
              open={historyOpen}
              onOpenChange={(open) =>
                void handleMenuOpenChange("history", open)
              }
              side={menuFlipUp ? "top" : "bottom"}
              sessions={sessions}
              loading={sessionsLoading}
              error={sessionsError}
              switchingId={switchingSessionId}
              onSelect={(session) => void selectSession(session)}
              onRetry={() =>
                void loadSessions(
                  workspaceRef.current,
                  settingsRef.current.opencodePath,
                )
              }
            />

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="icon-hit size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label={t("app.settingsAria")}
                  onClick={openSettings}
                >
                  <SettingsIcon className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("common.settings")}</TooltipContent>
            </Tooltip>
          </div>
        </header>

        <SessionTabs
          tabs={tabs}
          activeTab={activeTab}
          running={running || externalRunning}
          onSelect={(tab) => void selectTab(tab)}
          onClose={(tab) => void closeTab(tab)}
        />

        {setupGuideOpen ? (
          <SetupGuide
            binaryOk={binaryStatus ? binaryStatus.ok : null}
            binaryMessage={binaryStatus?.message ?? null}
            binaryPath={binaryStatus?.path ?? null}
            binarySource={binaryStatus?.source ?? null}
            binaryVersion={binaryStatus?.version ?? null}
            authOk={authOk}
            currentModel={currentModel}
            checking={setupChecking}
            onRecheck={() => void handleRecheckSetup()}
            onOpenSettings={openSettings}
            onClose={closeSetupGuide}
          />
        ) : (
          <>
        {/* Last user prompt: a right-aligned bubble so user vs model text is
            distinguishable without labels. */}
        {hasResponse && displayUserPrompt.length > 0 && (
          <div className="mt-1.5 flex shrink-0 justify-end px-2.5">
            <div
              role={promptInteractive ? "button" : undefined}
              tabIndex={promptInteractive ? 0 : undefined}
              aria-expanded={promptInteractive ? promptExpanded : undefined}
              title={
                promptInteractive
                  ? promptExpanded
                    ? t("app.collapsePrompt")
                    : t("app.expandPrompt")
                  : undefined
              }
              onClick={() => {
                if (!promptInteractive) return;
                const selection = window.getSelection?.()?.toString();
                if (selection && selection.length > 0) return;
                setPromptExpanded((value) => !value);
              }}
              onKeyDown={(event) => {
                if (!promptInteractive) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setPromptExpanded((value) => !value);
                }
              }}
              className={cn(
                "flex max-w-[88%] flex-col items-start gap-1 rounded-2xl rounded-br-md border border-border/60 bg-muted/60 px-2.5 py-1.5",
                promptInteractive &&
                  "cursor-pointer transition-colors hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                promptExpanded && "max-h-[280px] overflow-y-auto",
              )}
            >
              <span
                ref={promptTextRef}
                className={cn(
                  "min-w-0 break-words fs-ui leading-[1.45] text-foreground",
                  promptExpanded ? "whitespace-pre-wrap" : "line-clamp-2",
                  promptExpanded && "select-text",
                )}
              >
                {displayUserPrompt}
              </span>
              {displayAttachments > 0 && (
                <Badge
                  variant="outline"
                  className="h-4 shrink-0 px-1 fs-ui-xs text-muted-foreground"
                >
                  {t("app.photoBadge", { count: displayAttachments })}
                </Badge>
              )}
            </div>
          </div>
        )}

        {/* Latest OpenCode response */}
        {hasResponse && (
          <div className="mt-1.5 flex min-h-0 flex-1 flex-col">
            <div className="relative min-h-0 flex-1">
              <ScrollArea className="h-full">
                <div className="space-y-2 px-2.5 pb-1 pt-0.5">
                  {displayError && (
                    <div className="flex select-text items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-2.5 py-2 fs-ui leading-relaxed text-destructive">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span className="break-words whitespace-pre-wrap">
                        {displayError}
                      </span>
                    </div>
                  )}

                  {displayResponseText.length > 0 && (
                    <React.Suspense
                      fallback={
                        <div className="markdown select-text whitespace-pre-wrap">
                          {displayResponseText}
                        </div>
                      }
                    >
                      <Markdown>{displayResponseText}</Markdown>
                    </React.Suspense>
                  )}

                  {displayRunning && displayResponseText.length === 0 && (
                    <div className="space-y-2.5 py-1">
                      <div className="flex items-center gap-2 fs-ui-md text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin text-primary" />
                        <span>{phaseLabel}</span>
                      </div>
                      {showResponseSkeleton && (
                        <div
                          role="status"
                          aria-label={phaseLabel}
                          className="space-y-2.5 pt-0.5"
                        >
                          <Skeleton className="h-3.5 w-[92%]" />
                          <Skeleton className="h-3.5 w-[81%]" />
                          <Skeleton className="h-3.5 w-[64%]" />
                        </div>
                      )}
                    </div>
                  )}

                  {!displayRunning &&
                    !displayResponseText &&
                    !displayError &&
                    !displayCancelled &&
                    displayUserPrompt.length > 0 && (
                      <p className="py-2 fs-ui-md text-muted-foreground">
                        {t("app.noTextResponse")}
                      </p>
                    )}

                  {!displayRunning &&
                    !displayResponseText &&
                    !displayError &&
                    displayCancelled && (
                      <p className="py-2 fs-ui-md text-muted-foreground">
                        {t("app.stopped")}
                      </p>
                    )}

                  {!displayRunning &&
                    displayCancelled &&
                    displayResponseText.length > 0 && (
                      <p className="fs-ui-sm text-muted-foreground">
                        {t("app.stoppedByUser")}
                      </p>
                    )}
                </div>
              </ScrollArea>
            </div>
            {displayResponseText.length > 0 && (
              <div className="mt-1 flex shrink-0 justify-end px-2.5">
                <CopyButton
                  text={displayResponseText}
                  label={t("common.copyAnswer")}
                  copiedLabel={t("common.answerCopied")}
                  className="-mr-1.5 h-5 px-1.5"
                />
              </div>
            )}
          </div>
        )}

        {/* Prompt input + slash-command / @skill palette */}
        <Popover
          open={promptPalette !== null}
          onOpenChange={(open) => {
            if (!open) closePromptPalette();
          }}
        >
          <PopoverAnchor asChild>
            <div className="mt-1.5 shrink-0">
              <PromptInput
                value={input}
                onChange={handlePromptChange}
                onSend={() => void submit()}
                onStop={() => void stopTask()}
                running={running || externalRunning}
                stopping={stopping}
                attachments={attachments}
                onRemoveAttachment={removeAttachment}
                onScreenshot={() => void triggerScreenshot()}
                onPickImages={() => void pickImages()}
                onPasteImages={(files) => void handlePasteImages(files)}
                textareaRef={textareaRef}
                onExtraHeight={setInputExtra}
                binaryMissing={binaryMissing}
                screenshotShortcut={settings.hotkeyScreenshot}
                paletteActive={promptPalette !== null}
                onPaletteKeyDown={handlePaletteKeyDown}
                onHistoryNavigate={handleHistoryNavigate}
                onCardNavigate={(direction) => void navigateCards(direction)}
                onTabNavigate={navigateTab}
                cardPosition={cardPosition}
                usage={usage}
                usageLoading={usageLoading}
                modelProvider={modelProvider}
                taskMode={taskMode}
                scheduleOpen={scheduleOpen}
                scheduleFlipUp={menuFlipUp}
                onScheduleOpenChange={handleScheduleOpenChange}
                onCancelTaskMode={cancelTaskMode}
                onConfirmSchedule={confirmSchedule}
              />
            </div>
          </PopoverAnchor>
          <PopoverContent
            align="start"
            side={menuFlipUp ? "top" : "bottom"}
            sideOffset={menuFlipUp ? 48 : 6}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              event.preventDefault();
              closePromptPalette();
            }}
            className="w-[560px] max-w-[calc(100vw-48px)] gap-0 overflow-hidden p-0"
          >
            {promptPalette && (
              <PromptPalette
                kind={promptPalette.kind}
                items={paletteItems}
                total={paletteTotal}
                selectedIndex={safePaletteIndex}
                loading={paletteLoading}
                error={paletteError}
                onHover={setPaletteIndex}
                onSelect={insertPaletteItem}
                onRetry={() =>
                  void loadPaletteData(
                    workspaceRef.current,
                    settingsRef.current.opencodePath,
                  )
                }
              />
            )}
          </PopoverContent>
        </Popover>

          </>
        )}

        {/* Drag & drop overlay */}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-2xl bg-background/90">
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-primary/60 bg-background/90 px-4 py-2.5 fs-ui-md font-medium text-foreground shadow-lg">
              <FolderOpen className="size-4 text-primary" />
              {t("app.dropOverlay")}
            </div>
          </div>
        )}

        {activePermission && (
          <PermissionDialog
            key={activePermission.request_id}
            request={activePermission}
            onDecision={(decision) =>
              void handlePermissionDecision(activePermission, decision)
            }
          />
        )}

        {/* Transient toast */}
        {toast && (
          <div className="pointer-events-none absolute bottom-14 left-1/2 z-50 max-w-[90%] -translate-x-1/2 rounded-lg bg-foreground px-3 py-1.5 fs-ui-sm font-medium text-background shadow-lg">
            {toast}
          </div>
        )}
      </div>

    </div>
    </I18nProvider>
  );
}
