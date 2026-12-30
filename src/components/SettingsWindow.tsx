import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  I18nProvider,
  translate,
  type Language,
  type TranslationKey,
  type TranslationParams,
} from "@/lib/i18n";
import type { BinaryStatus } from "@/lib/opencode";
import {
  clampFontSize,
  DEFAULT_FONT_FAMILY,
  loadSettings,
  type Settings,
} from "@/lib/settings";

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function applyAppearance(settings: Settings) {
  const root = document.documentElement;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const dark =
    settings.theme === "dark" ||
    (settings.theme === "system" && media.matches);
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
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
}

function SettingsSkeleton() {
  return (
    <>
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/60 px-5 py-4">
        <div className="space-y-2">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-3 w-72 max-w-full" />
        </div>
        <Skeleton className="size-6 rounded-lg" />
      </div>
      <div className="min-h-0 flex-1 space-y-4 px-5 py-4">
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="space-y-1.5">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-5 py-3">
        <Skeleton className="h-3 w-24" />
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-24" />
        </div>
      </div>
    </>
  );
}

export default function SettingsWindow() {
  const [settings, setSettings] = React.useState<Settings | null>(null);
  const [skeletonFading, setSkeletonFading] = React.useState(false);
  const [currentModel, setCurrentModel] = React.useState<string | null>(null);
  const [reloadKey, setReloadKey] = React.useState(0);
  const hadSettingsRef = React.useRef(false);
  const skeletonTimerRef = React.useRef<number | null>(null);
  const language: Language = settings?.language ?? "ru";
  const tr = React.useCallback(
    (key: TranslationKey, params?: TranslationParams) =>
      translate(language, key, params),
    [language],
  );
  const pendingRef = React.useRef(new Map<number, (error: string | null) => void>());
  const requestIdRef = React.useRef(0);

  const closeWindow = React.useCallback(() => {
    void invoke("close_settings_window").catch(() => {});
  }, []);

  const openGuide = React.useCallback(() => {
    void emitTo("main", "open-setup-guide", {}).catch(() => {});
    closeWindow();
  }, [closeWindow]);

  const hydrate = React.useCallback(async () => {
    const loaded = await loadSettings();
    applyAppearance(loaded);
    setSettings(loaded);
    if (!hadSettingsRef.current) {
      hadSettingsRef.current = true;
      setSkeletonFading(true);
      if (skeletonTimerRef.current !== null) {
        window.clearTimeout(skeletonTimerRef.current);
      }
      skeletonTimerRef.current = window.setTimeout(() => {
        skeletonTimerRef.current = null;
        setSkeletonFading(false);
      }, 160);
    }
    try {
      const home = await invoke<string>("get_home_dir");
      const workspace = await invoke<string>("resolve_workspace", {
        path: loaded.defaultWorkspace || "",
      }).catch(() => invoke<string>("resolve_workspace", { path: home }));
      const model = await invoke<string | null>("get_current_model", {
        binary: loaded.opencodePath.trim() ? loaded.opencodePath.trim() : null,
        workspace,
      });
      setCurrentModel(model);
    } catch {
      setCurrentModel(null);
    }
  }, []);

  React.useEffect(() => {
    void hydrate();
    return () => {
      if (skeletonTimerRef.current !== null) {
        window.clearTimeout(skeletonTimerRef.current);
        skeletonTimerRef.current = null;
      }
    };
  }, [hydrate]);

  React.useEffect(() => {
    if (!settings) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => applyAppearance(settings);
    handler();
    if (settings.theme !== "system") return;
    media.addEventListener("change", handler);
    return () => media.removeEventListener("change", handler);
  }, [settings]);

  React.useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const add = (promise: Promise<UnlistenFn>) => {
      promise
        .then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        })
        .catch(() => {});
    };
    add(
      listen<{ id: number; error: string | null }>(
        "settings-save-result",
        (event) => {
          const resolve = pendingRef.current.get(event.payload.id);
          if (resolve) resolve(event.payload.error);
        },
      ),
    );
    add(
      listen("settings-shown", () => {
        void hydrate().then(() => setReloadKey((key) => key + 1));
      }),
    );

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const closeShortcut =
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.code === "KeyW" || event.key.toLowerCase() === "w");
      if (event.key !== "Escape" && !closeShortcut) return;
      event.preventDefault();
      closeWindow();
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      disposed = true;
      window.removeEventListener("keydown", onKeyDown);
      unlisteners.forEach((unlisten) => {
        try {
          void Promise.resolve(unlisten()).catch(() => {});
        } catch {
          // ignore
        }
      });
      pendingRef.current.forEach((resolve) => resolve(tr("settingsWindow.closedError")));
      pendingRef.current.clear();
    };
  }, [closeWindow, hydrate, tr]);

  const handleSave = React.useCallback(
    async (next: Settings): Promise<string | null> => {
      const id = ++requestIdRef.current;
      return await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (error: string | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          pendingRef.current.delete(id);
          resolve(error);
        };
        const timer = window.setTimeout(
          () => finish(tr("settingsWindow.timeoutError")),
          8000,
        );
        pendingRef.current.set(id, finish);
        void emitTo("main", "settings-save-request", {
          id,
          settings: next,
        }).catch((err) => finish(describeError(err)));
      });
    },
    [tr],
  );

  const checkBinary = React.useCallback(
    async (path: string): Promise<BinaryStatus | null> => {
      try {
        return await invoke<BinaryStatus>("check_opencode", {
          binary: path.trim() ? path.trim() : null,
        });
      } catch {
        return null;
      }
    },
    [],
  );

  const pickDirectory = React.useCallback(
    async (startPath?: string): Promise<string | null> => {
      try {
        const selected = await open({
          directory: true,
          multiple: false,
          title: tr("settingsWindow.pickTitle"),
          defaultPath: startPath || undefined,
        });
        if (typeof selected !== "string" || !selected) return null;
        return await invoke<string>("resolve_workspace", { path: selected });
      } catch {
        return null;
      }
    },
    [tr],
  );

  if (!settings) {
    return (
      <div className="h-screen w-screen overflow-hidden bg-transparent p-3">
        <div
          aria-busy="true"
          className="spotlight-card flex h-full w-full animate-in flex-col overflow-hidden rounded-2xl text-card-foreground fade-in-0 duration-150 motion-reduce:animate-none"
        >
          <SettingsSkeleton />
        </div>
      </div>
    );
  }

  return (
    <I18nProvider lang={language}>
      <div className="relative h-screen w-screen overflow-hidden bg-transparent p-3">
        <div className="spotlight-card flex h-full w-full animate-in flex-col overflow-hidden rounded-2xl text-card-foreground fade-in-0 duration-200 motion-reduce:animate-none">
          <SettingsDialog
            key={reloadKey}
            open={true}
            onOpenChange={(open) => {
              if (!open) closeWindow();
            }}
            settings={settings}
            onSave={handleSave}
            onCheckBinary={checkBinary}
            onPickDirectory={pickDirectory}
            onOpenGuide={openGuide}
            shortcutError={null}
            currentModel={currentModel}
          />
        </div>
        {skeletonFading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 p-3"
          >
            <div className="spotlight-card flex h-full w-full animate-out flex-col overflow-hidden rounded-2xl fade-out-0 duration-150 fill-mode-forwards motion-reduce:animate-none">
              <SettingsSkeleton />
            </div>
          </div>
        )}
      </div>
    </I18nProvider>
  );
}
