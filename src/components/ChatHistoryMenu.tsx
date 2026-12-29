import { Check, History, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n, type Language } from "@/lib/i18n";
import type { SessionSummary } from "@/lib/opencode";

export function formatSessionTime(ms: number, lang: Language): string {
  if (!ms) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const locale = lang === "ru" ? "ru-RU" : "en-US";
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

interface ChatHistoryMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "top" | "bottom";
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
  switchingId: string | null;
  onSelect: (session: SessionSummary) => void;
  onRetry: () => void;
}

export function ChatHistoryMenu({
  open,
  onOpenChange,
  side = "bottom",
  sessions,
  loading,
  error,
  switchingId,
  onSelect,
  onRetry,
}: ChatHistoryMenuProps) {
  const { lang, t } = useI18n();
  const switching = switchingId !== null;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="icon-hit size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              aria-label={t("app.chatHistoryAria")}
            >
              <History className="size-3.5" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("app.chatHistoryTooltip")}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        side={side}
        sideOffset={side === "top" ? 16 : 6}
        className="w-[360px] gap-0 overflow-hidden p-0"
      >
        <Command>
          <CommandInput placeholder={t("app.searchChats")} />
          <CommandList className="max-h-[330px]">
            {loading && sessions.length === 0 ? (
              <div
                role="status"
                aria-label={t("app.chatsLoading")}
                className="space-y-2.5 px-3 py-3.5"
              >
                {[0, 1, 2, 3, 4].map((row) => (
                  <div key={row} className="space-y-1.5">
                    <Skeleton
                      className={
                        row % 2 === 0 ? "h-3.5 w-3/4" : "h-3.5 w-1/2"
                      }
                    />
                    <Skeleton className="h-3 w-1/4" />
                  </div>
                ))}
              </div>
            ) : error && sessions.length === 0 ? (
              <div className="space-y-2 px-3 py-4 fs-ui-sm leading-relaxed text-destructive">
                <div className="break-words">{error}</div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={onRetry}
                >
                  {t("common.retry")}
                </Button>
              </div>
            ) : sessions.length === 0 ? (
              <div className="px-3 py-6 text-center fs-ui text-muted-foreground">
                {t("app.noChats")}
              </div>
            ) : (
              <>
                <CommandGroup heading={t("app.groupChats")}>
                  {sessions.map((session) => (
                    <CommandItem
                      key={session.id}
                      value={`${session.title || t("app.chatUntitled")} ${session.id}`}
                      disabled={switching}
                      onSelect={() => onSelect(session)}
                    >
                      <History className="size-3.5 shrink-0 text-muted-foreground" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate fs-ui">
                          {session.title || t("app.chatUntitled")}
                        </span>
                        <span className="fs-ui-xs text-muted-foreground">
                          {formatSessionTime(session.updated, lang)}
                        </span>
                      </div>
                      {switchingId === session.id ? (
                        <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
                      ) : session.active ? (
                        <Check className="size-3.5 shrink-0 text-primary" />
                      ) : null}
                    </CommandItem>
                  ))}
                </CommandGroup>
                <CommandEmpty>{t("app.noChats")}</CommandEmpty>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
