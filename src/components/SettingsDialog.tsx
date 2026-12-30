import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { unregisterAll } from "@tauri-apps/plugin-global-shortcut";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  CircleHelp,
  Download,
  FolderOpen,
  Loader2,
  Minus,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Sun,
  X,
} from "lucide-react";

import { FontSelect } from "@/components/FontSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { describeBinaryStatus } from "@/lib/engine";
import { useT, type Language } from "@/lib/i18n";
import type {
  BinaryStatus,
  UpdateInfo,
  UpdateProgress,
} from "@/lib/opencode";
import {
  clampFontSize,
  DEFAULT_FONT_FAMILY,
  DEFAULT_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  type Settings,
  type ThemeMode,
  type UpdateChannel,
} from "@/lib/settings";
import { cn, prettyShortcut } from "@/lib/utils";

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

type HotkeyField = "toggle" | "screenshot";

const MODIFIER_CODES = new Set([
  "MetaLeft",
  "MetaRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "CapsLock",
  "Fn",
]);

const KEY_CODE_MAP: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "NumpadEnter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "Minus",
  Equal: "Equal",
  BracketLeft: "BracketLeft",
  BracketRight: "BracketRight",
  Backslash: "Backslash",
  Semicolon: "Semicolon",
  Quote: "Quote",
  Comma: "Comma",
  Period: "Period",
  Slash: "Slash",
  Backquote: "Backquote",
  NumpadAdd: "NumpadAdd",
  NumpadSubtract: "NumpadSubtract",
  NumpadMultiply: "NumpadMultiply",
  NumpadDivide: "NumpadDivide",
  NumpadDecimal: "NumpadDecimal",
  NumpadEqual: "NumpadEqual",
};

/** Convert a keydown event into a Tauri accelerator string, or null when the
 * key is only a modifier / unsupported. */
function hotkeyFromKeyboardEvent(event: KeyboardEvent): string | null {
  const code = event.code;
  if (!code || MODIFIER_CODES.has(code)) return null;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) {
    key = code.slice(3);
  } else if (/^Digit[0-9]$/.test(code)) {
    key = code.slice(5);
  } else if (/^Numpad[0-9]$/.test(code)) {
    key = `Numpad${code.slice(6)}`;
  } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
    key = code;
  } else if (KEY_CODE_MAP[code]) {
    key = KEY_CODE_MAP[code];
  }
  if (!key) return null;

  const parts: string[] = [];
  if (event.metaKey) parts.push("CommandOrControl");
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (parts.length === 0 && !/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) {
    return null;
  }
  parts.push(key);
  return parts.join("+");
}

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "uptodate" }
  | {
      kind: "downloading";
      version: string;
      downloaded: number;
      total: number | null;
    }
  | { kind: "ready"; version: string }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string };

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settings: Settings;
  onSave: (next: Settings) => Promise<string | null>;
  onCheckBinary: (path: string) => Promise<BinaryStatus | null>;
  onPickDirectory: (startPath?: string) => Promise<string | null>;
  onOpenGuide: () => void;
  shortcutError: string | null;
  currentModel?: string | null;
}

const THEMES: {
  value: ThemeMode;
  labelKey: "settings.themeSystem" | "settings.themeDark" | "settings.themeLight";
  icon: React.ElementType;
}[] = [
  { value: "system", labelKey: "settings.themeSystem", icon: Monitor },
  { value: "dark", labelKey: "settings.themeDark", icon: Moon },
  { value: "light", labelKey: "settings.themeLight", icon: Sun },
];

const CHANNELS: {
  value: UpdateChannel;
  labelKey: "settings.channelStable" | "settings.channelBeta";
}[] = [
  { value: "stable", labelKey: "settings.channelStable" },
  { value: "beta", labelKey: "settings.channelBeta" },
];

const LANGUAGES: { value: Language; label: string }[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];

function HelpHint({ text }: { text: string }) {
  const t = useT();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={t("settings.helpAria")}
          className="relative inline-grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors after:absolute after:-inset-1.5 after:content-[''] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CircleHelp className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent
        side="top"
        className="max-w-[280px] leading-relaxed whitespace-normal"
      >
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

function Field({
  label,
  help,
  children,
}: {
  label: string;
  help: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <span className="fs-ui font-medium">{label}</span>
        <HelpHint text={help} />
      </div>
      {children}
    </section>
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  settings,
  onSave,
  onCheckBinary,
  onPickDirectory,
  onOpenGuide,
  shortcutError,
  currentModel,
}: SettingsDialogProps) {
  const t = useT();
  const [draft, setDraft] = React.useState<Settings>(settings);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [binaryStatus, setBinaryStatus] = React.useState<BinaryStatus | null>(
    null,
  );
  const [updateState, setUpdateState] = React.useState<UpdateState>({
    kind: "idle",
  });
  const updateBusyRef = React.useRef(false);
  const [recordingHotkey, setRecordingHotkey] =
    React.useState<HotkeyField | null>(null);

  // Capture the next key combination while a hotkey field is recording.
  React.useEffect(() => {
    if (!recordingHotkey) return;
    const handler = (event: KeyboardEvent) => {
      if (event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "Escape") {
        setRecordingHotkey(null);
        return;
      }
      const combo = hotkeyFromKeyboardEvent(event);
      if (!combo) return;
      setDraft((prev) => ({
        ...prev,
        [recordingHotkey === "toggle" ? "hotkeyToggle" : "hotkeyScreenshot"]:
          combo,
      }));
      setRecordingHotkey(null);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [recordingHotkey]);

  const recording = recordingHotkey !== null;
  React.useEffect(() => {
    if (!recording) return;
    void emitTo("main", "hotkeys-recording", { recording: true }).catch(
      () => {},
    );
    return () => {
      void emitTo("main", "hotkeys-recording", { recording: false }).catch(
        () => {},
      );
    };
  }, [recording]);

  React.useEffect(() => {
    if (!open) setRecordingHotkey(null);
  }, [open]);

  const checkAndDownload = React.useCallback(async () => {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdateState({ kind: "checking" });
    try {
      const info = await invoke<UpdateInfo | null>("check_update", {
        channel: draft.updateChannel,
      });
      if (!info) {
        setUpdateState({ kind: "uptodate" });
        updateBusyRef.current = false;
        return;
      }
      setUpdateState({
        kind: "downloading",
        version: info.version,
        downloaded: 0,
        total: null,
      });
      const version = await invoke<string>("download_update", {
        channel: draft.updateChannel,
      });
      setUpdateState({ kind: "ready", version });
    } catch (err) {
      setUpdateState({ kind: "error", message: describeError(err) });
    } finally {
      updateBusyRef.current = false;
    }
  }, [draft.updateChannel]);

  const installUpdate = React.useCallback(
    async (version: string) => {
      if (updateBusyRef.current) return;
      updateBusyRef.current = true;
      setUpdateState({ kind: "installing", version });
      try {
        await invoke("install_update", { channel: draft.updateChannel });
        setUpdateState({ kind: "idle" });
      } catch (err) {
        setUpdateState({ kind: "error", message: describeError(err) });
      } finally {
        updateBusyRef.current = false;
      }
    },
    [draft.updateChannel],
  );

  React.useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<UpdateProgress>("update-progress", (event) => {
      const payload = event.payload;
      setUpdateState((prev) => {
        if (prev.kind !== "downloading" || payload.finished) return prev;
        return {
          ...prev,
          downloaded: payload.downloaded,
          total: payload.total,
        };
      });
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
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    setUpdateState({ kind: "idle" });
    setDraft(settings);
    setSaveError(null);
    let cancelled = false;
    setChecking(true);
    onCheckBinary(settings.opencodePath)
      .then((status) => {
        if (!cancelled) setBinaryStatus(status);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    void invoke<boolean>("get_autostart")
      .then((enabled) => {
        if (!cancelled) {
          setDraft((prev) => ({ ...prev, launchAtLogin: enabled }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // Re-sync the draft only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const handleCheck = async () => {
    setChecking(true);
    try {
      setBinaryStatus(await onCheckBinary(draft.opencodePath));
    } finally {
      setChecking(false);
    }
  };

  const handleResetToBundled = async () => {
    update("opencodePath", "");
    setChecking(true);
    try {
      setBinaryStatus(await onCheckBinary(""));
    } finally {
      setChecking(false);
    }
  };

  const handlePickDefault = async () => {
    const picked = await onPickDirectory(draft.defaultWorkspace || undefined);
    if (picked) update("defaultWorkspace", picked);
  };

  const handleSave = async () => {
    if (!draft.hotkeyToggle.trim() || !draft.hotkeyScreenshot.trim()) {
      setSaveError(t("settings.hotkeyRequired"));
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const error = await onSave({
        ...draft,
        defaultWorkspace: draft.defaultWorkspace.trim(),
        model: draft.model.trim(),
        extraArgs: draft.extraArgs.trim(),
        hotkeyToggle: draft.hotkeyToggle.trim(),
        hotkeyScreenshot: draft.hotkeyScreenshot.trim(),
        opencodePath: draft.opencodePath.trim(),
        fontSize: clampFontSize(draft.fontSize),
        fontFamily: draft.fontFamily.trim() || DEFAULT_FONT_FAMILY,
      });
      if (error) {
        setSaveError(error);
      } else {
        onOpenChange(false);
      }
    } catch (error) {
      setSaveError(String(error));
    } finally {
      setSaving(false);
    }
  };

  const visibleError = saveError ?? shortcutError;
  const modelHelp = `${t("settings.modelHint")}${
    currentModel ? t("settings.modelNow", { model: currentModel }) : ""
  }.`;
  const progressPercent =
    updateState.kind === "downloading" && updateState.total
      ? Math.min(
          100,
          Math.round((updateState.downloaded / updateState.total) * 100),
        )
      : 0;
  const isDownloading = updateState.kind === "downloading";
  const updateControlButtonClass =
    "h-7 w-full gap-1.5 px-2.5 fs-ui-sm";

  return (
    <div className="flex h-full w-full flex-col overflow-hidden text-card-foreground">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-5 py-3">
        <h2 className="fs-ui-lg font-semibold">{t("settings.title")}</h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="icon-hit -mr-1.5 size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-label={t("settings.closeAria")}
          onClick={() => onOpenChange(false)}
          disabled={saving}
        >
          <X className="size-4" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <Field
          label={t("settings.defaultWorkspace")}
          help={t("settings.defaultWorkspaceHint")}
        >
          <div className="flex gap-1.5">
            <Input
              id="settings-workspace"
              aria-label={t("settings.defaultWorkspace")}
              value={draft.defaultWorkspace}
              onChange={(event) =>
                update("defaultWorkspace", event.target.value)
              }
              placeholder="~/Projects"
              className="h-8 fs-ui-md"
              spellCheck={false}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-1.5"
              onClick={handlePickDefault}
            >
              <FolderOpen className="size-3.5" />
              {t("settings.choose")}
            </Button>
          </div>
        </Field>

        <Field label={t("settings.model")} help={modelHelp}>
          <Input
            id="settings-model"
            aria-label={t("settings.model")}
            value={draft.model}
            onChange={(event) => update("model", event.target.value)}
            placeholder="provider/model#variant"
            className="h-8 font-mono fs-ui"
            spellCheck={false}
          />
        </Field>

        <Field label={t("settings.flags")} help={t("settings.flagsHint")}>
          <Input
            id="settings-flags"
            aria-label={t("settings.flags")}
            value={draft.extraArgs}
            onChange={(event) => update("extraArgs", event.target.value)}
            placeholder="--auto --agent build"
            className="h-8 font-mono fs-ui"
            spellCheck={false}
          />
        </Field>

        <Field label={t("settings.binary")} help={t("settings.binaryHint")}>
          <div className="flex gap-1.5">
            <Input
              id="settings-binary"
              aria-label={t("settings.binary")}
              value={draft.opencodePath}
              onChange={(event) => update("opencodePath", event.target.value)}
              placeholder={t("settings.binaryPlaceholder")}
              className="h-8 font-mono fs-ui"
              spellCheck={false}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 shrink-0 gap-1.5"
              onClick={handleCheck}
              disabled={checking}
            >
              {checking ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="size-3.5" />
              )}
              {t("settings.check")}
            </Button>
          </div>
          {draft.opencodePath.trim().length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 gap-1.5 px-0 fs-ui-sm text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={handleResetToBundled}
              disabled={checking}
            >
              <RotateCcw className="size-3.5" />
              {t("settings.resetToBundled")}
            </Button>
          )}
          {binaryStatus && (
            <p
              className={cn(
                "flex items-start gap-1.5 fs-ui-sm leading-relaxed",
                binaryStatus.ok ? "text-muted-foreground" : "text-destructive",
              )}
            >
              {binaryStatus.ok ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              )}
              <span className="break-all">
                {describeBinaryStatus(binaryStatus, t)}
              </span>
            </p>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 gap-1.5 px-0 fs-ui-sm text-muted-foreground hover:bg-transparent hover:text-foreground"
            onClick={onOpenGuide}
          >
            <BookOpen className="size-3.5" />
            {t("settings.setupGuideLink")}
          </Button>
        </Field>

        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="fs-ui font-medium">
              {t("settings.launchAtLogin")}
            </span>
            <HelpHint text={t("settings.launchAtLoginHelp")} />
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={draft.launchAtLogin}
            aria-label={t("settings.launchAtLogin")}
            onClick={() => update("launchAtLogin", !draft.launchAtLogin)}
            className={cn(
              "relative h-5 w-9 shrink-0 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              draft.launchAtLogin
                ? "border-primary bg-primary"
                : "border-input bg-muted",
            )}
          >
            <span
              className={cn(
                "absolute left-0 top-0.5 size-3.5 rounded-full bg-background transition-transform",
                draft.launchAtLogin
                  ? "translate-x-[18px]"
                  : "translate-x-0.5",
              )}
            />
          </button>
        </div>

        <Field label={t("settings.hotkeys")} help={t("settings.hotkeyHint")}>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                {
                  field: "toggle" as const,
                  label: t("settings.hotkeyToggle"),
                  value: draft.hotkeyToggle,
                },
                {
                  field: "screenshot" as const,
                  label: t("settings.hotkeyScreenshot"),
                  value: draft.hotkeyScreenshot,
                },
              ]
            ).map(({ field, label, value }) => {
              const recording = recordingHotkey === field;
              return (
                <div key={field} className="space-y-1">
                  <span className="fs-ui-sm text-muted-foreground">
                    {label}
                  </span>
                  <button
                    type="button"
                    aria-label={
                      recording
                        ? t("settings.hotkeyCancelAria", { label })
                        : t("settings.hotkeyAssignAria", { label })
                    }
                    onClick={async (event) => {
                      event.currentTarget.blur();
                      if (recording) {
                        setRecordingHotkey(null);
                        return;
                      }
                      try {
                        await unregisterAll();
                      } catch {
                        // Still enter capture mode if there was nothing to unregister.
                      }
                      setRecordingHotkey(field);
                    }}
                    className={cn(
                      "group flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 text-left font-mono fs-ui transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      recording
                        ? "border-ring bg-muted/40 text-muted-foreground"
                        : "border-input bg-background text-foreground hover:bg-muted/40",
                    )}
                  >
                    <span aria-live="polite" className="truncate">
                      {recording
                        ? t("settings.hotkeyRecording")
                        : prettyShortcut(value)}
                    </span>
                    {recording ? (
                      <X className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <Pencil className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </Field>

        <Field label={t("settings.theme")} help={t("settings.themeHelp")}>
          <div
            className="flex gap-1.5"
            role="group"
            aria-label={t("settings.theme")}
          >
            {THEMES.map((theme) => {
              const Icon = theme.icon;
              const active = draft.theme === theme.value;
              return (
                <Button
                  key={theme.value}
                  type="button"
                  variant={active ? "default" : "outline"}
                  size="sm"
                  aria-pressed={active}
                  className="h-8 flex-1 gap-1.5"
                  onClick={() => update("theme", theme.value)}
                >
                  <Icon className="size-3.5" />
                  {t(theme.labelKey)}
                </Button>
              );
            })}
          </div>
        </Field>

        <Field
          label={t("settings.language")}
          help={t("settings.languageHelp")}
        >
          <div
            className="flex gap-1.5"
            role="group"
            aria-label={t("settings.language")}
          >
            {LANGUAGES.map((language) => {
              const active = draft.language === language.value;
              return (
                <Button
                  key={language.value}
                  type="button"
                  variant={active ? "default" : "outline"}
                  size="sm"
                  aria-pressed={active}
                  className="h-8 flex-1"
                  onClick={() => update("language", language.value)}
                >
                  {language.label}
                </Button>
              );
            })}
          </div>
        </Field>

        <Field
          label={t("settings.updateChannel")}
          help={t("settings.updateChannelHelp")}
        >
          <div
            className="flex gap-1.5"
            role="radiogroup"
            aria-label={t("settings.updateChannel")}
          >
            {CHANNELS.map((channel) => {
              const active = draft.updateChannel === channel.value;
              return (
                <Button
                  key={channel.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  variant={active ? "default" : "outline"}
                  size="sm"
                  className="h-8 flex-1"
                  onClick={() => {
                    update("updateChannel", channel.value);
                    setUpdateState({ kind: "idle" });
                  }}
                >
                  {t(channel.labelKey)}
                </Button>
              );
            })}
          </div>
          <p className="fs-ui-sm leading-relaxed text-muted-foreground">
            {t("settings.updateChannelNote")}
          </p>
        </Field>

        <Field
          label={t("settings.font")}
          help={t("settings.fontFamilyHint")}
        >
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              className="size-8 shrink-0"
              aria-label={t("settings.decreaseAria")}
              onClick={() =>
                update("fontSize", clampFontSize(draft.fontSize - 1))
              }
            >
              <Minus className="size-3.5" />
            </Button>
            <div className="relative">
              <Input
                id="settings-font-size"
                aria-label={t("settings.fontSize")}
                type="number"
                min={MIN_FONT_SIZE}
                max={MAX_FONT_SIZE}
                step={1}
                value={draft.fontSize}
                onChange={(event) => {
                  const value = event.target.valueAsNumber;
                  if (Number.isNaN(value)) return;
                  update("fontSize", clampFontSize(value));
                }}
                className="h-8 w-[78px] pr-7 text-center fs-ui-md"
              />
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 fs-ui-sm text-muted-foreground">
                px
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              className="size-8 shrink-0"
              aria-label={t("settings.increaseAria")}
              onClick={() =>
                update("fontSize", clampFontSize(draft.fontSize + 1))
              }
            >
              <Plus className="size-3.5" />
            </Button>
            <span className="ml-1 flex items-center gap-1 fs-ui-sm text-muted-foreground">
              {t("settings.fontSizeDefault", { size: DEFAULT_FONT_SIZE })}
              <HelpHint
                text={t("settings.fontSizeHint", {
                  min: MIN_FONT_SIZE,
                  max: MAX_FONT_SIZE,
                })}
              />
            </span>
          </div>
          <FontSelect
            value={draft.fontFamily}
            onChange={(font) => update("fontFamily", font)}
          />
        </Field>

        {visibleError && (
          <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-2 fs-ui-sm leading-relaxed text-destructive">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="break-words">{visibleError}</span>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3 border-t border-border/60 px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex min-w-0 shrink-0 flex-col leading-tight fs-ui-sm text-muted-foreground">
            <span className="truncate">
              {t("settings.version", { version: __APP_VERSION__ })}
            </span>
            <span className="truncate">
              {t("settings.engineVersion", {
                version: binaryStatus?.version ?? t("engine.versionUnknown"),
              })}
            </span>
          </div>
          <div className="flex h-7 w-[240px] max-w-full items-center">
            <div className="relative flex h-7 w-full items-center overflow-hidden rounded-md">
              {isDownloading ? (
                <div
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPercent}
                  className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-md border border-border bg-muted/40 fs-ui-sm"
                >
                  <div
                    className="absolute inset-y-0 left-0 w-full origin-left bg-primary/15 transition-transform duration-200 ease-linear motion-reduce:transition-none"
                    style={{ transform: `scaleX(${progressPercent / 100})` }}
                  />
                  <span className="relative z-10 flex items-center gap-1.5 text-foreground">
                    {updateState.total === null && (
                      <Loader2 className="size-3 animate-spin" />
                    )}
                    {t("settings.updateDownloading", {
                      percent:
                        updateState.total === null
                          ? "…"
                          : progressPercent,
                    })}
                  </span>
                </div>
              ) : updateState.kind === "checking" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                  className={updateControlButtonClass}
                >
                  <Loader2 className="size-3.5 animate-spin" />
                  <span className="truncate">
                    {t("settings.updateChecking")}
                  </span>
                </Button>
              ) : updateState.kind === "ready" ? (
                <Button
                  type="button"
                  size="sm"
                  className={updateControlButtonClass}
                  onClick={() => void installUpdate(updateState.version)}
                >
                  <Download className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {t("settings.updateReady", {
                      version: updateState.version,
                    })}
                  </span>
                </Button>
              ) : updateState.kind === "installing" ? (
                <Button
                  type="button"
                  size="sm"
                  disabled
                  className={updateControlButtonClass}
                >
                  <Loader2 className="size-3.5 animate-spin" />
                  <span className="truncate">
                    {t("settings.updateInstalling")}
                  </span>
                </Button>
              ) : updateState.kind === "uptodate" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={updateControlButtonClass}
                  onClick={() => void checkAndDownload()}
                >
                  <CheckCircle2 className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {t("settings.updateLatest")}
                  </span>
                </Button>
              ) : updateState.kind === "error" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={updateControlButtonClass}
                  title={updateState.message}
                  onClick={() => void checkAndDownload()}
                >
                  <AlertCircle className="size-3.5 shrink-0 text-destructive" />
                  <span className="truncate">
                    {t("settings.updateFailed")}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={updateControlButtonClass}
                  onClick={() => void checkAndDownload()}
                >
                  <RefreshCw className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {t("settings.updateCheck")}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenChange(false)}
          disabled={saving}
        >
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={handleSave}
          disabled={saving}
          className="gap-1.5"
        >
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {t("common.save")}
        </Button>
      </div>
    </div>
  );
}
