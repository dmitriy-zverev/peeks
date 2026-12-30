import * as React from "react";
import {
  ArrowUp,
  Camera,
  Clock,
  Loader2,
  Paperclip,
  Square,
  X,
} from "lucide-react";

import { SchedulePopoverContent } from "@/components/SchedulePopover";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UsageIndicator } from "@/components/UsageIndicator";
import { useT } from "@/lib/i18n";
import type { Attachment, UsageInfo } from "@/lib/opencode";
import type { TaskSchedule } from "@/lib/tasks";
import {
  cn,
  hasOpenShortcutOverlay,
  prettyShortcut,
} from "@/lib/utils";

const BASE_TEXTAREA_HEIGHT = 40;
const MAX_TEXTAREA_HEIGHT = 140;

interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  running: boolean;
  stopping: boolean;
  attachments: Attachment[];
  onRemoveAttachment: (path: string) => void;
  onScreenshot: () => void;
  onPickImages: () => void;
  onPasteImages: (files: File[]) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onExtraHeight: (extra: number) => void;
  binaryMissing: boolean;
  screenshotShortcut: string;
  paletteActive: boolean;
  onPaletteKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  onHistoryNavigate?: (direction: "older" | "newer") => boolean;
  onCardNavigate?: (direction: "older" | "newer") => void;
  onTabNavigate?: (direction: "previous" | "next") => void;
  cardPosition?: { current: number; total: number } | null;
  usage: UsageInfo | null;
  usageLoading?: boolean;
  modelProvider?: string;
  taskMode: boolean;
  scheduleOpen: boolean;
  scheduleFlipUp?: boolean;
  onScheduleOpenChange: (open: boolean) => void;
  onCancelTaskMode: () => void;
  onConfirmSchedule: (
    prompt: string,
    schedule: TaskSchedule,
  ) => Promise<string | null>;
}

export function PromptInput({
  value,
  onChange,
  onSend,
  onStop,
  running,
  stopping,
  attachments,
  onRemoveAttachment,
  onScreenshot,
  onPickImages,
  onPasteImages,
  textareaRef,
  onExtraHeight,
  binaryMissing,
  screenshotShortcut,
  paletteActive,
  onPaletteKeyDown,
  onHistoryNavigate,
  onCardNavigate,
  onTabNavigate,
  cardPosition,
  usage,
  usageLoading,
  modelProvider,
  taskMode,
  scheduleOpen,
  scheduleFlipUp,
  onScheduleOpenChange,
  onCancelTaskMode,
  onConfirmSchedule,
}: PromptInputProps) {
  const t = useT();
  const resize = React.useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    const next = Math.min(
      Math.max(el.scrollHeight, BASE_TEXTAREA_HEIGHT),
      MAX_TEXTAREA_HEIGHT,
    );
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
    onExtraHeight(next - BASE_TEXTAREA_HEIGHT);
  }, [textareaRef, onExtraHeight]);

  React.useEffect(() => {
    resize();
  }, [value, resize]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.defaultPrevented) return;
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    const plainShift =
      event.shiftKey &&
      !modified &&
      !event.nativeEvent.isComposing &&
      !hasOpenShortcutOverlay();
    // Shift+Left/Right switch session tabs before selecting text in the input.
    if (
      plainShift &&
      !event.repeat &&
      onTabNavigate &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      onTabNavigate(event.key === "ArrowLeft" ? "previous" : "next");
      return;
    }
    if (
      plainShift &&
      onCardNavigate &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      event.preventDefault();
      onCardNavigate(event.key === "ArrowUp" ? "older" : "newer");
      return;
    }
    if (paletteActive && onPaletteKeyDown?.(event)) return;
    const historyKey =
      !event.shiftKey &&
      !modified &&
      !event.nativeEvent.isComposing &&
      (event.key === "ArrowUp" || event.key === "ArrowDown");
    if (historyKey) {
      const handled = onHistoryNavigate?.(
        event.key === "ArrowUp" ? "older" : "newer",
      );
      if (handled) {
        event.preventDefault();
        return;
      }
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      if (!running) {
        if (taskMode) onScheduleOpenChange(true);
        else onSend();
      }
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      onPasteImages(files);
    }
  };

  const canSend = !running && value.trim().length > 0 && !binaryMissing;
  const canSchedule = value.trim().length > 0 && !binaryMissing;

  return (
    <div className="shrink-0">
      {attachments.length > 0 && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1">
          {attachments.map((attachment) => (
            <div
              key={attachment.path}
              className="group/att relative size-14 overflow-hidden rounded-lg border border-border/70 bg-muted/40 shadow-sm"
              title={attachment.name}
            >
              {attachment.preview ? (
                <img
                  src={attachment.preview}
                  alt={attachment.name}
                  className="size-full object-cover"
                  draggable={false}
                />
              ) : (
                <div className="grid size-full place-items-center fs-ui-xs text-muted-foreground">
                  {attachment.name.split(".").pop()?.toUpperCase() ?? "IMG"}
                </div>
              )}
              <button
                type="button"
                aria-label={t("input.removeAria", { name: attachment.name })}
                title={t("input.removeTitle")}
                onClick={() => onRemoveAttachment(attachment.path)}
                className="absolute right-0.5 top-0.5 grid size-4 place-items-center rounded-full bg-foreground text-background transition hover:scale-110 hover:bg-foreground/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-background/70"
              >
                <X className="size-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="prompt-input flex items-start gap-1 rounded-xl border border-input bg-background p-1 transition-colors focus-within:border-ring focus-within:bg-background focus-within:ring-2 focus-within:ring-ring">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="prompt-tool-btn icon-hit shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
              onClick={onScreenshot}
              aria-label={t("input.screenshotAria")}
            >
              <Camera className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("input.screenshotTooltip", {
              shortcut: prettyShortcut(screenshotShortcut),
            })}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="prompt-tool-btn icon-hit shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
              onClick={onPickImages}
              aria-label={t("input.attachAria")}
            >
              <Paperclip className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t("input.attachTooltip")}
          </TooltipContent>
        </Tooltip>

        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          rows={1}
          placeholder={
            binaryMissing
              ? t("input.placeholderMissing")
              : taskMode
                ? t("task.placeholder")
                : t("input.placeholder")
          }
          aria-label={t("input.textareaAria")}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          className="max-h-[140px] min-h-10 w-full flex-1 resize-none border-0 bg-transparent px-1.5 py-2 fs-app leading-[1.45] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-0"
        />

        <UsageIndicator
          usage={usage}
          loading={usageLoading}
          cardPosition={cardPosition}
          provider={modelProvider}
        />

        {taskMode && !running && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="icon-hit size-8 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                onClick={onCancelTaskMode}
                aria-label={t("task.cancelAria")}
              >
                <X className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t("task.cancelTooltip")}
            </TooltipContent>
          </Tooltip>
        )}

        {taskMode && !running ? (
          <Popover open={scheduleOpen} onOpenChange={onScheduleOpenChange}>
            <PopoverAnchor asChild>
              <Button
                type="button"
                variant={canSchedule ? "default" : "ghost"}
                size="icon-sm"
                className={cn(
                  "icon-hit size-10 shrink-0 rounded-xl",
                  !canSchedule && "text-muted-foreground/50",
                )}
                onClick={() => onScheduleOpenChange(!scheduleOpen)}
                aria-label={t("task.scheduleAria")}
                title={t("task.scheduleTooltip")}
                aria-haspopup="dialog"
                aria-expanded={scheduleOpen}
              >
                <Clock className="size-5" />
              </Button>
            </PopoverAnchor>
            <PopoverContent
              align="end"
              side={scheduleFlipUp ? "top" : "bottom"}
              sideOffset={scheduleFlipUp ? 16 : 6}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              className="w-[340px] max-w-[calc(100vw-32px)] gap-0 overflow-hidden p-0"
            >
              <SchedulePopoverContent
                prompt={value}
                onConfirm={onConfirmSchedule}
              />
            </PopoverContent>
          </Popover>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={running ? "outline" : canSend ? "default" : "ghost"}
                size="icon-sm"
                className={cn(
                  "icon-hit size-10 shrink-0 rounded-xl",
                  running &&
                    "border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive",
                  !running && !canSend && "text-muted-foreground/50",
                )}
                disabled={running ? stopping : !canSend}
                onClick={running ? onStop : onSend}
                aria-label={
                  running
                    ? stopping
                      ? t("app.stopping")
                      : t("app.stop")
                    : t("input.sendAria")
                }
              >
                {running ? (
                  stopping ? (
                    <Loader2 className="size-5 animate-spin" />
                  ) : (
                    <Square className="size-4 fill-current" />
                  )
                ) : (
                  <ArrowUp className="size-5" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="whitespace-pre-line">
              {running
                ? stopping
                  ? t("app.stopping")
                  : t("app.stop")
                : t("input.sendTooltip")}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
      {stopping && (
        <p className="mt-1 px-1 fs-ui-sm text-muted-foreground">
          {t("input.stopping")}
        </p>
      )}
    </div>
  );
}
