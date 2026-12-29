import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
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
  Check,
  ChevronsUpDown,
  Eraser,
  Folder,
  FolderOpen,
  Loader2,
  Monitor,
  Moon,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  Sun,
  Wrench,
} from "lucide-react";

import { SettingsDialog } from "@/components/SettingsDialog";
import { Markdown, CopyButton } from "@/components/Markdown";
import { ModelPicker } from "@/components/ModelPicker";
import { PromptInput } from "@/components/PromptInput";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  IMAGE_EXTENSIONS,
  isImagePath,
  joinParts,
  toolLabel,
  type Attachment,
  type BinaryStatus,
  type ModelOption,
  type OpenCodeEvent,
  type Palette,
  type RunPhase,
} from "@/lib/opencode";
import {
  addRecentWorkspace,
  basename,
  clampFontSize,
  DEFAULT_FONT_FAMILY,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  type Settings,
  type ThemeMode,
} from "@/lib/settings";
import { cn, fileToDataUrl } from "@/lib/utils";

const COMPACT_HEIGHT = 126;
const EXPANDED_HEIGHT = 600;
const ATTACHMENTS_EXTRA = 62;

type MenuKind = "workspace" | "model" | "theme";
const MENU_HEIGHTS: Record<MenuKind, number> = {
  workspace: 430,
  model: 540,
  theme: 220,
};

const THEME_OPTIONS: {
  value: ThemeMode;
  label: string;
  icon: React.ElementType;
}[] = [
  { value: "system", label: "Системная", icon: Monitor },
  { value: "dark", label: "Тёмная", icon: Moon },
  { value: "light", label: "Светлая", icon: Sun },
];

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export default function App() {
  const [hydrated, setHydrated] = React.useState(false);
  const [settings, setSettings] = React.useState<Settings>(DEFAULT_SETTINGS);
  const [homeDir, setHomeDir] = React.useState("");
  const [workspace, setWorkspace] = React.useState("");
  const [openMenu, setOpenMenu] = React.useState<MenuKind | null>(null);
  const [menuFlipUp, setMenuFlipUp] = React.useState(false);
  const [menuLift, setMenuLift] = React.useState(0);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [binaryStatus, setBinaryStatus] = React.useState<BinaryStatus | null>(
    null,
  );
  const [shortcutError, setShortcutError] = React.useState<string | null>(null);
  const [currentModel, setCurrentModel] = React.useState<string | null>(null);
  const [models, setModels] = React.useState<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = React.useState(false);
  const [modelsError, setModelsError] = React.useState<string | null>(null);
  const [paletteData, setPaletteData] = React.useState<Palette>({
    commands: [],
    skills: [],
  });
  const [paletteLoading, setPaletteLoading] = React.useState(false);
  const [paletteError, setPaletteError] = React.useState<string | null>(null);
  const [promptPalette, setPromptPalette] =
    React.useState<PaletteTrigger | null>(null);
  const [paletteIndex, setPaletteIndex] = React.useState(0);

  const [input, setInput] = React.useState("");
  const [inputExtra, setInputExtra] = React.useState(0);
  const [attachments, setAttachments] = React.useState<Attachment[]>([]);
  const [userPrompt, setUserPrompt] = React.useState("");
  const [sentAttachmentCount, setSentAttachmentCount] = React.useState(0);
  const [parts, setParts] = React.useState<{ id: string; text: string }[]>([]);
  const [running, setRunning] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const [phase, setPhase] = React.useState<RunPhase>("idle");
  const [activeTool, setActiveTool] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [cancelled, setCancelled] = React.useState(false);
  const [dragging, setDragging] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);

  const settingsRef = React.useRef(settings);
  settingsRef.current = settings;
  const settingsOpenRef = React.useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const workspaceRef = React.useRef(workspace);
  workspaceRef.current = workspace;

  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const attachmentsRef = React.useRef<Attachment[]>([]);
  const createdTempRef = React.useRef<Set<string>>(new Set());
  const manualWorkspaceRef = React.useRef(false);
  const suppressBlurUntilRef = React.useRef(0);
  const capturingRef = React.useRef(false);
  const activeRunIdRef = React.useRef<number | null>(null);
  const ignoredRunIdRef = React.useRef<number | null>(null);
  const lastRunIdRef = React.useRef<number | null>(null);
  const registeredShortcutsRef = React.useRef<string[]>([]);
  const toastTimerRef = React.useRef<number | null>(null);
  const screenshotFlowRef = React.useRef<() => Promise<void>>(async () => {});
  const modelsRef = React.useRef<ModelOption[]>([]);
  const modelsKeyRef = React.useRef<string | null>(null);
  const modelsInFlightRef = React.useRef<string | null>(null);

  const workspaceOpen = openMenu === "workspace";
  const modelOpen = openMenu === "model";
  const themeMenuOpen = openMenu === "theme";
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
      void saveSettings(next).catch((err) => {
        showToast(`Не удалось сохранить настройки: ${describeError(err)}`);
      });
    },
    [showToast],
  );

  const refreshCurrentModel = React.useCallback(
    async (ws: string, binary: string) => {
      if (!ws) return;
      try {
        const model = await invoke<string | null>("get_current_model", {
          binary: binary.trim() ? binary.trim() : null,
          workspace: ws,
        });
        setCurrentModel(model ?? null);
      } catch {
        setCurrentModel(null);
      }
    },
    [],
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
        const list = await invoke<ModelOption[]>("list_opencode_models", {
          binary: binary.trim() ? binary.trim() : null,
          workspace: ws,
        });
        modelsRef.current = list;
        modelsKeyRef.current = key;
        setModels(list);
      } catch (err) {
        setModelsError(describeError(err));
      } finally {
        if (modelsInFlightRef.current === key) {
          modelsInFlightRef.current = null;
        }
        setModelsLoading(false);
      }
    },
    [],
  );

  const loadPaletteData = React.useCallback(
    async (ws: string, binary: string) => {
      if (!ws) return;
      setPaletteLoading(true);
      setPaletteError(null);
      try {
        const data = await invoke<Palette>("get_opencode_palette", {
          binary: binary.trim() ? binary.trim() : null,
          workspace: ws,
        });
        setPaletteData({
          commands: data.commands ?? [],
          skills: data.skills ?? [],
        });
      } catch (err) {
        setPaletteError(describeError(err));
      } finally {
        setPaletteLoading(false);
      }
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
  const handleMenuOpenChange = React.useCallback(
    async (kind: MenuKind, open: boolean) => {
      const seq = ++menuSeqRef.current;
      if (open) {
        if (kind === "model" && workspaceRef.current) {
          void loadModels(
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
    [loadModels],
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
    [ensurePaletteLayout],
  );

  closeOpenMenuRef.current = () => {
    const kind = openMenuRef.current;
    if (kind) void handleMenuOpenChange(kind, false);
    closePaletteRef.current();
  };

  async function refreshBinaryStatus(path: string): Promise<BinaryStatus | null> {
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
        message: describeError(err),
      };
      setBinaryStatus(status);
      return status;
    }
  }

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
      showToast(describeError(err));
    } finally {
      capturingRef.current = false;
    }
  }, [addAttachment, showToast, suppressBlur]);
  screenshotFlowRef.current = triggerScreenshot;

  const pickImages = React.useCallback(async () => {
    suppressBlur(5000);
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: "Выберите изображения",
        filters: [{ name: "Изображения", extensions: IMAGE_EXTENSIONS }],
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
      showToast(describeError(err));
    } finally {
      suppressBlur(300);
    }
  }, [addAttachment, showToast, suppressBlur]);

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
          showToast(`Не удалось вставить изображение: ${describeError(err)}`);
        }
      }
    },
    [addAttachment, showToast],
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
          title: "Выберите рабочую директорию",
          defaultPath: startPath || workspaceRef.current || homeDir || undefined,
        });
        if (typeof selected !== "string" || !selected) return null;
        return await invoke<string>("resolve_workspace", { path: selected });
      } catch (err) {
        showToast(describeError(err));
        return null;
      } finally {
        suppressBlur(400);
      }
    },
    [homeDir, showToast, suppressBlur],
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
    } catch (err) {
      showToast(describeError(err));
    }
  }, [showToast]);

  // ---------------------------------------------------------------------------
  // Shortcuts
  // ---------------------------------------------------------------------------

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
          errors.push(`${label} «${combo}»: ${describeError(err)}`);
        }
      };

      await attempt(
        toggleCombo,
        (event) => {
          if (event.state === "Pressed") void invoke("toggle_main_window");
        },
        "Хоткей вызова окна",
      );

      if (shotCombo === toggleCombo) {
        errors.push("Хоткеи вызова окна и скриншота не должны совпадать");
      } else {
        await attempt(
          shotCombo,
          (event) => {
            if (event.state === "Pressed") {
              void screenshotFlowRef.current();
            }
          },
          "Хоткей скриншота",
        );
      }

      const message = errors.length > 0 ? errors.join("\n") : null;
      setShortcutError(message);
      return message;
    },
    [],
  );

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

      let ws = home;
      try {
        ws = await invoke<string>("resolve_workspace", {
          path: loaded.defaultWorkspace || "",
        });
      } catch {
        try {
          ws = await invoke<string>("resolve_workspace", { path: home });
        } catch {
          ws = home;
        }
      }
      if (cancelledFlag) return;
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

  // Resolve the user's current OpenCode model and prefetch available models
  // whenever the workspace or the opencode binary changes.
  React.useEffect(() => {
    if (!hydrated || !workspace) return;
    if (binaryStatus && !binaryStatus.ok) return;
    void refreshCurrentModel(workspace, settings.opencodePath);
    void loadModels(workspace, settings.opencodePath);
    void loadPaletteData(workspace, settings.opencodePath);
  }, [
    hydrated,
    workspace,
    settings.opencodePath,
    binaryStatus,
    refreshCurrentModel,
    loadModels,
    loadPaletteData,
  ]);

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

  // ---------------------------------------------------------------------------
  // OpenCode events + window/tray/webview listeners
  // ---------------------------------------------------------------------------

  const handleOpencodeEvent = React.useCallback((ev: OpenCodeEvent) => {
    if (ev.run_id === ignoredRunIdRef.current) return;
    if (activeRunIdRef.current !== null && ev.run_id !== activeRunIdRef.current) {
      return;
    }
    lastRunIdRef.current = ev.run_id;

    switch (ev.kind) {
      case "started":
        activeRunIdRef.current = ev.run_id;
        break;
      case "step_start":
        setPhase("thinking");
        setActiveTool(null);
        break;
      case "tool":
        setPhase("tools");
        setActiveTool(ev.title || toolLabel(ev.tool));
        break;
      case "text":
        setParts((prev) => {
          const index = prev.findIndex((p) => p.id === ev.part_id);
          if (index >= 0) {
            const next = [...prev];
            next[index] = { ...next[index], text: ev.text };
            return next;
          }
          return [
            ...prev,
            { id: ev.part_id || `part-${Date.now()}-${prev.length}`, text: ev.text },
          ];
        });
        break;
      case "error":
        setError(ev.message);
        break;
      case "done":
        setRunning(false);
        setStopping(false);
        setPhase("idle");
        setActiveTool(null);
        if (ev.cancelled) setCancelled(true);
        if (ev.error) setError((prev) => prev ?? ev.error);
        break;
      default:
        break;
    }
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
      listen("window-shown", () => {
        window.requestAnimationFrame(() => {
          if (!settingsOpenRef.current) textareaRef.current?.focus();
        });
      }),
    );

    add(
      listen("take-screenshot", () => {
        void screenshotFlowRef.current();
      }),
    );

    add(
      listen("open-settings", () => {
        closeOpenMenuRef.current();
        setSettingsOpen(true);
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
  }, [addAttachment, handleOpencodeEvent]);

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const overlay = document.querySelector(
        '[data-slot="dialog-content"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="tooltip-content"]',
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
  const hasResponse =
    userPrompt.length > 0 ||
    parts.length > 0 ||
    error !== null ||
    cancelled ||
    running;
  // Chat responses and the settings dialog expand the window to 600px. Menus
  // use their own anchored layout (open_menu_space/close_menu_space) so the
  // card never moves when a dropdown is opened.
  const anyMenuOpen = openMenu !== null;
  const chatExpanded = hasResponse || settingsOpen;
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

  const paletteResult = React.useMemo(
    () =>
      promptPalette
        ? filterPaletteItems(
            promptPalette.kind,
            promptPalette.query,
            paletteData.commands,
            paletteData.skills,
          )
        : { items: [], total: 0 },
    [promptPalette, paletteData],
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
    if (event.key === "ArrowDown") {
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
    if (event.key === "ArrowUp") {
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

  const scrollResponseToTop = React.useCallback(() => {
    window.requestAnimationFrame(() => {
      const viewport = document.querySelector<HTMLElement>(
        '[data-slot="scroll-area-viewport"]',
      );
      if (viewport) viewport.scrollTop = 0;
    });
  }, []);

  // ---------------------------------------------------------------------------
  // Task actions
  // ---------------------------------------------------------------------------

  const submit = React.useCallback(async () => {
    const prompt = input.trim();
    if (!prompt || running || !workspace) return;
    if (binaryStatus && !binaryStatus.ok) {
      setSettingsOpen(true);
      return;
    }
    closePromptPalette();

    let commandName: string | null = null;
    let argsText = prompt;
    if (prompt.startsWith("/")) {
      const matched = [...paletteData.commands]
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
                paletteData.skills.some((skill) => skill.id === id),
              ),
          ),
        )
      : [];

    const sentAttachments = attachmentsRef.current;
    const files = sentAttachments.map((a) => a.path);
    const attachmentCount = sentAttachments.length;

    activeRunIdRef.current = null;
    ignoredRunIdRef.current = null;

    setUserPrompt(prompt);
    setSentAttachmentCount(attachmentCount);
    setInput("");
    setInputExtra(0);
    attachmentsRef.current = [];
    setAttachments([]);
    setParts([]);
    setError(null);
    setCancelled(false);
    setStopping(false);
    setRunning(true);
    setPhase("thinking");
    setActiveTool(null);
    scrollResponseToTop();

    try {
      const id = await invoke<number>("run_opencode", {
        prompt: commandName ? argsText : prompt,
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
    } catch (err) {
      activeRunIdRef.current = null;
      setRunning(false);
      setStopping(false);
      setPhase("idle");
      setUserPrompt("");
      setInput(prompt);
      attachmentsRef.current = sentAttachments;
      setAttachments(sentAttachments);
      setError(describeError(err));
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
    paletteData.commands,
    paletteData.skills,
  ]);

  const stopTask = React.useCallback(async () => {
    if (!running || stopping) return;
    setStopping(true);
    try {
      await invoke("stop_opencode");
    } catch (err) {
      setStopping(false);
      showToast(describeError(err));
    }
  }, [running, stopping, showToast]);

  const clearChat = React.useCallback(() => {
    closePromptPalette();
    if (running) {
      void invoke("stop_opencode").catch(() => {});
    }
    // Ignore any trailing events from the cancelled run.
    ignoredRunIdRef.current = activeRunIdRef.current ?? lastRunIdRef.current;
    activeRunIdRef.current = null;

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
    setAttachments([]);
    setInput("");
    setInputExtra(0);
    setUserPrompt("");
    setSentAttachmentCount(0);
    setParts([]);
    setError(null);
    setCancelled(false);
    setStopping(false);
    setRunning(false);
    setPhase("idle");
    setActiveTool(null);
    scrollResponseToTop();
    textareaRef.current?.focus();
  }, [running, scrollResponseToTop, closePromptPalette]);

  const handleSaveSettings = React.useCallback(
    async (next: Settings): Promise<string | null> => {
      const merged: Settings = {
        ...next,
        recentWorkspaces: settingsRef.current.recentWorkspaces,
      };
      try {
        await saveSettings(merged);
      } catch (err) {
        return `Не удалось сохранить настройки: ${describeError(err)}`;
      }
      settingsRef.current = merged;
      setSettings(merged);
      void refreshBinaryStatus(merged.opencodePath);

      if (!manualWorkspaceRef.current) {
        try {
          const ws = await invoke<string>("resolve_workspace", {
            path: merged.defaultWorkspace || "",
          });
          setWorkspace(ws);
          workspaceRef.current = ws;
        } catch (err) {
          return `Директория по умолчанию недоступна: ${describeError(err)}`;
        }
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
    [registerShortcuts],
  );

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const workspaceLabel = !hydrated
    ? "…"
    : workspace === homeDir
      ? "~"
      : basename(workspace) || "Папка";

  const ThemeIcon =
    settings.theme === "dark"
      ? Moon
      : settings.theme === "light"
        ? Sun
        : Monitor;

  const binaryMissing = binaryStatus !== null && !binaryStatus.ok;
  const phaseLabel = phase === "tools" ? "Выполняет команды…" : "Думает…";

  return (
    <div
      className="relative h-screen w-screen overflow-hidden p-3"
      style={{ paddingTop: 12 + menuLift }}
    >
      <div
        className={cn(
          "spotlight-card relative flex w-full flex-col overflow-hidden rounded-2xl p-2.5",
          cardFillsWindow ? "h-full" : "h-auto",
          dragging && "ring-2 ring-primary/80 ring-offset-0",
        )}
      >
        {/* Header */}
        <header className="flex h-6 shrink-0 items-center gap-1.5 pl-2.5 pr-3">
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
                className="-ml-1.5 h-6 min-w-0 max-w-[140px] shrink gap-1.5 rounded-md px-1.5 fs-ui font-medium text-foreground/90 hover:bg-muted/60"
                aria-label="Выбрать рабочую директорию"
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
                <CommandInput placeholder="Поиск по недавним директориям…" />
                <CommandList>
                  <CommandEmpty>Нет подходящих директорий</CommandEmpty>
                  {settings.recentWorkspaces.length > 0 && (
                    <CommandGroup heading="Недавние">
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
                  <CommandGroup heading="Действия">
                    <CommandItem
                      value="выбрать папку directory open"
                      onSelect={() => {
                        void handleMenuOpenChange("workspace", false);
                        void chooseWorkspace();
                      }}
                    >
                      <FolderOpen className="size-3.5" />
                      <span>Выбрать папку…</span>
                    </CommandItem>
                    <CommandItem
                      value="директория по умолчанию reset default"
                      onSelect={() => {
                        void handleMenuOpenChange("workspace", false);
                        void resetToDefaultWorkspace();
                      }}
                    >
                      <RotateCcw className="size-3.5" />
                      <span>Директория по умолчанию</span>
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
                    onClick={() => setSettingsOpen(true)}
                  >
                    <AlertTriangle className="size-3.5" />
                    opencode не найден
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[320px]">
                  {binaryStatus?.message ??
                    "Укажите путь к бинарнику opencode в настройках."}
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
                    className="size-6 rounded-md text-amber-600 hover:bg-amber-500/10 hover:text-amber-600 dark:text-amber-400"
                    aria-label="Ошибка горячих клавиш"
                    onClick={() => setSettingsOpen(true)}
                  >
                    <AlertTriangle className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[340px] whitespace-pre-line">
                  {shortcutError}
                </TooltipContent>
              </Tooltip>
            )}

            {running && (
              <>
                <Badge
                  variant="secondary"
                  className="h-6 gap-1.5 rounded-md px-2 fs-ui-sm font-medium"
                >
                  <Loader2 className="size-3 animate-spin" />
                  {phaseLabel}
                </Badge>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-6 gap-1 rounded-md border-destructive/30 px-2 fs-ui-sm text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => void stopTask()}
                  disabled={stopping}
                >
                  <Square className="size-2.5 fill-current" />
                  {stopping ? "Стоп…" : "Стоп"}
                </Button>
              </>
            )}

            <DropdownMenu
              open={themeMenuOpen}
              onOpenChange={(open) => void handleMenuOpenChange("theme", open)}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      aria-label="Тема"
                    >
                      <ThemeIcon className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">Тема</TooltipContent>
              </Tooltip>
              <DropdownMenuContent
                align="end"
                side={menuFlipUp ? "top" : "bottom"}
                sideOffset={menuFlipUp ? 16 : 6}
                className="w-40"
              >
                <DropdownMenuLabel className="fs-ui-sm text-muted-foreground">
                  Тема
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={settings.theme}
                  onValueChange={(value) =>
                    mutateSettings({ theme: value as ThemeMode })
                  }
                >
                  {THEME_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    return (
                      <DropdownMenuRadioItem
                        key={option.value}
                        value={option.value}
                        className="gap-2 fs-ui"
                      >
                        <Icon className="size-3.5 text-muted-foreground" />
                        {option.label}
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label="Новый чат"
                  onClick={clearChat}
                >
                  <Eraser className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Новый чат / Очистить</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label="Настройки"
                  onClick={() => setSettingsOpen(true)}
                >
                  <Settings2 className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Настройки</TooltipContent>
            </Tooltip>
          </div>
        </header>

        {/* Last user prompt (collapsed to at most two lines) */}
        {hasResponse && (
          <div className="mt-1.5 flex shrink-0 items-start gap-1.5 rounded-lg bg-muted/45 px-2.5 py-1.5">
            <span className="mt-0.5 shrink-0 fs-ui-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Вы
            </span>
            <span className="line-clamp-2 min-w-0 flex-1 break-words fs-ui leading-[1.45] text-foreground/85">
              {userPrompt}
            </span>
            {sentAttachmentCount > 0 && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 px-1 fs-ui-xs text-muted-foreground"
              >
                +{sentAttachmentCount} фото
              </Badge>
            )}
          </div>
        )}

        {/* Latest OpenCode response */}
        {hasResponse && (
          <div className="mt-1.5 flex min-h-0 flex-1 flex-col">
            <div className="mb-1 flex h-5 shrink-0 items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 fs-ui-sm font-medium text-muted-foreground">
                <Sparkles className="size-3 text-primary" />
                Ответ OpenCode
              </span>
              {responseText.length > 0 && (
                <CopyButton
                  text={responseText}
                  label="Скопировать ответ"
                  copiedLabel="Ответ скопирован"
                  className="-mr-1.5 h-5 px-1.5"
                />
              )}
            </div>
            <div className="relative min-h-0 flex-1">
              <ScrollArea className="h-full pr-1">
                <div className="space-y-2 pr-3 pb-1 pt-0.5">
                  {error && (
                    <div className="flex select-text items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-2.5 py-2 fs-ui leading-relaxed text-destructive">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span className="break-words whitespace-pre-wrap">
                        {error}
                      </span>
                    </div>
                  )}

                  {responseText.length > 0 && (
                    <Markdown>{responseText}</Markdown>
                  )}

                  {running && responseText.length === 0 && (
                    <div className="flex items-center gap-2 py-2 fs-ui-md text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin text-primary" />
                      <span>{phaseLabel}</span>
                    </div>
                  )}

                  {running && phase === "tools" && activeTool && (
                    <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 fs-ui-sm text-muted-foreground">
                      <Wrench className="size-3 shrink-0 text-primary" />
                      <span className="shrink-0">Выполняет команды:</span>
                      <span className="truncate font-mono fs-ui-sm text-foreground/75">
                        {activeTool}
                      </span>
                    </div>
                  )}

                  {!running &&
                    !responseText &&
                    !error &&
                    !cancelled &&
                    userPrompt.length > 0 && (
                      <p className="py-2 fs-ui-md text-muted-foreground">
                        OpenCode завершил задачу без текстового ответа.
                      </p>
                    )}

                  {!running &&
                    !responseText &&
                    !error &&
                    cancelled && (
                      <p className="py-2 fs-ui-md text-muted-foreground">
                        Задача остановлена.
                      </p>
                    )}

                  {!running && cancelled && responseText.length > 0 && (
                    <p className="fs-ui-sm text-muted-foreground">
                      Генерация остановлена пользователем.
                    </p>
                  )}
                </div>
              </ScrollArea>
            </div>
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
                running={running}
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

        {/* Drag & drop overlay */}
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-2xl bg-background/80 backdrop-blur-sm">
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-primary/60 bg-background/90 px-4 py-2.5 fs-ui-md font-medium text-foreground shadow-lg">
              <FolderOpen className="size-4 text-primary" />
              Отпустите изображение, чтобы прикрепить
            </div>
          </div>
        )}

        {/* Transient toast */}
        {toast && (
          <div className="pointer-events-none absolute bottom-14 left-1/2 z-50 max-w-[90%] -translate-x-1/2 rounded-lg bg-foreground px-3 py-1.5 fs-ui-sm font-medium text-background shadow-lg">
            {toast}
          </div>
        )}
      </div>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) {
            window.setTimeout(() => textareaRef.current?.focus(), 40);
          }
        }}
        settings={settings}
        onSave={handleSaveSettings}
        onCheckBinary={refreshBinaryStatus}
        onPickDirectory={pickDirectory}
        shortcutError={shortcutError}
        currentModel={currentModel}
      />
    </div>
  );
}
