import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  FolderOpen,
  Loader2,
  Minus,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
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
  | { kind: "available"; info: UpdateInfo }
  | {
      kind: "downloading";
      version: string;
      downloaded: number;
      total: number | null;
    }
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

const LANGUAGES: { value: Language; label: string }[] = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
];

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

  // Capture the next key combination while a hotkey field is in recording mode.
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

  // Cancel recording when the dialog closes.
  React.useEffect(() => {
    if (!open) setRecordingHotkey(null);
  }, [open]);

  const checkUpdates = React.useCallback(async () => {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdateState({ kind: "checking" });
    try {
      const info = await invoke<UpdateInfo | null>("check_update");
      setUpdateState(info ? { kind: "available", info } : { kind: "uptodate" });
    } catch (err) {
      setUpdateState({ kind: "error", message: describeError(err) });
    } finally {
      updateBusyRef.current = false;
    }
  }, []);

  const installUpdate = React.useCallback(async (version: string) => {
    if (updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdateState({
      kind: "downloading",
      version,
      downloaded: 0,
      total: null,
    });
    try {
      await invoke("install_update");
      setUpdateState({ kind: "idle" });
    } catch (err) {
      setUpdateState({ kind: "error", message: describeError(err) });
    } finally {
      updateBusyRef.current = false;
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<UpdateProgress>("update-progress", (event) => {
      const payload = event.payload;
      setUpdateState((prev) => {
        if (prev.kind !== "downloading") return prev;
        if (payload.finished) return { kind: "installing", version: prev.version };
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
    void checkUpdates();
  }, [open, checkUpdates]);

  React.useEffect(() => {
    if (!open) return;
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

  return (
    <div className="spotlight-card flex h-full w-full flex-col overflow-hidden rounded-2xl">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/60 px-5 py-4">
        <div className="flex flex-col gap-1.5">
          <h2 className="fs-ui-lg font-semibold">{t("settings.title")}</h2>
          <p className="fs-ui text-muted-foreground">
            {t("settings.subtitle")}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-mr-1 -mt-1 size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-label={t("settings.closeAria")}
          onClick={() => onOpenChange(false)}
          disabled={saving}
        >
          <X className="size-4" />
        </Button>
      </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <section className="space-y-1.5">
            <label
              htmlFor="settings-workspace"
              className="fs-ui font-medium"
            >
              {t("settings.defaultWorkspace")}
            </label>
            <div className="flex gap-1.5">
              <Input
                id="settings-workspace"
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
            <p className="fs-ui-sm leading-relaxed text-muted-foreground">
              {t("settings.defaultWorkspaceHint")}
            </p>
          </section>

          <section className="space-y-1.5">
            <label
              htmlFor="settings-model"
              className="fs-ui font-medium"
            >
              {t("settings.model")}
            </label>
            <Input
              id="settings-model"
              value={draft.model}
              onChange={(event) => update("model", event.target.value)}
              placeholder="provider/model#variant"
              className="h-8 font-mono fs-ui"
              spellCheck={false}
            />
            <p className="fs-ui-sm leading-relaxed text-muted-foreground">
              {t("settings.modelHint")}
              {currentModel
                ? t("settings.modelNow", { model: currentModel })
                : ""}
              .
            </p>
          </section>

          <section className="space-y-1.5">
            <label
              htmlFor="settings-flags"
              className="fs-ui font-medium"
            >
              {t("settings.flags")}
            </label>
            <Input
              id="settings-flags"
              value={draft.extraArgs}
              onChange={(event) => update("extraArgs", event.target.value)}
              placeholder="--auto --agent build"
              className="h-8 font-mono fs-ui"
              spellCheck={false}
            />
            <p className="fs-ui-sm leading-relaxed text-muted-foreground">
              {t("settings.flagsHint")}
            </p>
          </section>

          <Separator />

          <section className="space-y-1.5">
            <label
              htmlFor="settings-binary"
              className="fs-ui font-medium"
            >
              {t("settings.binary")}
            </label>
            <div className="flex gap-1.5">
              <Input
                id="settings-binary"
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
            {binaryStatus && (
              <div
                className={cn(
                  "flex items-start gap-1.5 rounded-md px-2 py-1.5 fs-ui-sm leading-relaxed",
                  binaryStatus.ok
                    ? "bg-muted/70 text-foreground"
                    : "bg-destructive/10 text-destructive",
                )}
              >
                {binaryStatus.ok ? (
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                )}
                <span className="break-all">
                  {binaryStatus.ok
                    ? t("settings.found", { path: binaryStatus.path ?? "" })
                    : binaryStatus.message}
                </span>
              </div>
            )}
            <p className="fs-ui-sm leading-relaxed text-muted-foreground">
              {t("settings.binaryHint")}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 gap-1.5 px-1.5 fs-ui-sm text-muted-foreground hover:text-foreground"
              onClick={onOpenGuide}
            >
              <BookOpen className="size-3.5" />
              {t("settings.setupGuideLink")}
            </Button>
          </section>

          <Separator />

          <section className="space-y-2.5">
            <h3 className="fs-ui font-medium">{t("settings.hotkeys")}</h3>
            <div className="grid grid-cols-2 gap-3">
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
                    <div className="flex items-stretch gap-1.5">
                      <div
                        aria-live="polite"
                        className={cn(
                          "flex h-8 min-w-0 flex-1 items-center rounded-md border px-2.5 font-mono fs-ui",
                          recording
                            ? "border-ring bg-muted/40 text-muted-foreground"
                            : "border-input bg-transparent text-foreground",
                        )}
                      >
                        <span className="truncate">
                          {recording
                            ? t("settings.hotkeyRecording")
                            : prettyShortcut(value)}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant={recording ? "secondary" : "outline"}
                        size="sm"
                        className="h-8 shrink-0 px-2.5 fs-ui"
                        aria-label={
                          recording
                            ? t("settings.hotkeyCancelAria", { label })
                            : t("settings.hotkeyAssignAria", { label })
                        }
                        onClick={(event) => {
                          event.currentTarget.blur();
                          setRecordingHotkey(recording ? null : field);
                        }}
                      >
                        {recording
                          ? t("common.cancel")
                          : t("settings.hotkeyAssign")}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="fs-ui-sm leading-relaxed text-muted-foreground">
              {t("settings.hotkeyHint")}
            </p>
          </section>

          <Separator />

          <section className="space-y-2">
            <h3 className="fs-ui font-medium">{t("settings.theme")}</h3>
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
          </section>

          <Separator />

          <section className="space-y-2">
            <h3 className="fs-ui font-medium">{t("settings.language")}</h3>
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
          </section>

          <Separator />

          <section className="space-y-2.5">
            <h3 className="fs-ui font-medium">{t("settings.font")}</h3>
            <div className="space-y-1.5">
              <label
                htmlFor="settings-font-size"
                className="fs-ui-sm text-muted-foreground"
              >
                {t("settings.fontSize")}
              </label>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="size-8"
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
                  className="size-8"
                  aria-label={t("settings.increaseAria")}
                  onClick={() =>
                    update("fontSize", clampFontSize(draft.fontSize + 1))
                  }
                >
                  <Plus className="size-3.5" />
                </Button>
                <span className="fs-ui-sm text-muted-foreground">
                  {t("settings.fontSizeDefault", { size: DEFAULT_FONT_SIZE })}
                </span>
              </div>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("settings.fontSizeHint", {
                  min: MIN_FONT_SIZE,
                  max: MAX_FONT_SIZE,
                })}
              </p>
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor="settings-font-family"
                className="fs-ui-sm text-muted-foreground"
              >
                {t("settings.fontFamily")}
              </label>
              <Input
                id="settings-font-family"
                value={draft.fontFamily}
                onChange={(event) => update("fontFamily", event.target.value)}
                placeholder={DEFAULT_FONT_FAMILY}
                className="h-8 fs-ui-md"
                spellCheck={false}
              />
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("settings.fontFamilyHint")}
              </p>
            </div>
          </section>

          {visibleError && (
            <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-2 fs-ui-sm leading-relaxed text-destructive">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="break-words">{visibleError}</span>
            </div>
          )}
        </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 bg-muted/35 px-5 py-3">
        <div className="mr-auto flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="fs-ui-sm text-muted-foreground">
              {t("settings.version", { version: __APP_VERSION__ })}
            </span>
            {updateState.kind === "checking" && (
              <span className="flex items-center gap-1 fs-ui-sm text-muted-foreground">
                <Loader2 className="size-3 animate-spin" />
                {t("settings.updateChecking")}
              </span>
            )}
            {updateState.kind === "uptodate" && (
              <span className="fs-ui-sm text-muted-foreground">
                {t("settings.updateLatest")}
              </span>
            )}
            {updateState.kind === "available" && (
              <>
                <span
                  className="fs-ui-sm font-medium text-foreground"
                  title={updateState.info.notes || undefined}
                >
                  {t("settings.updateAvailable", {
                    version: updateState.info.version,
                  })}
                </span>
                <Button
                  type="button"
                  size="xs"
                  className="h-5 gap-1 px-1.5 fs-ui-sm"
                  onClick={() => void installUpdate(updateState.info.version)}
                >
                  {t("settings.updateInstall")}
                </Button>
              </>
            )}
            {updateState.kind === "downloading" && (
              <span className="fs-ui-sm text-muted-foreground">
                {t("settings.updateDownloading")}{" "}
                {updateState.total
                  ? `${Math.min(100, Math.round((updateState.downloaded / updateState.total) * 100))}%`
                  : "…"}
              </span>
            )}
            {updateState.kind === "installing" && (
              <span className="fs-ui-sm text-muted-foreground">
                {t("settings.updateInstalling")}
              </span>
            )}
            {updateState.kind === "error" && (
              <>
                <span
                  className="max-w-[220px] truncate fs-ui-sm text-destructive"
                  title={updateState.message}
                >
                  {t("settings.updateFailed")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-5 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label={t("settings.updateRetryAria")}
                  onClick={() => void checkUpdates()}
                >
                  <RefreshCw className="size-3" />
                </Button>
              </>
            )}
            {(updateState.kind === "idle" ||
              updateState.kind === "uptodate") && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-5 gap-1 px-1.5 fs-ui-sm text-muted-foreground hover:text-foreground"
                onClick={() => void checkUpdates()}
              >
                <RefreshCw className="size-3" />
                {t("settings.updateCheck")}
              </Button>
            )}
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
