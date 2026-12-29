import * as React from "react";
import { Check, History, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Command,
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
import { formatSessionTime } from "@/components/ChatHistoryMenu";
import { useI18n } from "@/lib/i18n";
import type { SessionSummary } from "@/lib/opencode";
import {
  buildSessionSearchIndex,
  searchSessions,
} from "@/lib/sessionSearch";
import { basename } from "@/lib/settings";

interface SessionSearchMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "top" | "bottom";
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
  onSelect: (session: SessionSummary) => void;
  onRetry: () => void;
}

export function SessionSearchMenu({
  open,
  onOpenChange,
  side = "bottom",
  sessions,
  loading,
  error,
  onSelect,
  onRetry,
}: SessionSearchMenuProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const index = React.useMemo(
    () => buildSessionSearchIndex(sessions),
    [sessions],
  );
  const results = React.useMemo(
    () => searchSessions(index, query),
    [index, query],
  );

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
              aria-label={t("app.searchSessionsAria")}
            >
              <Search className="size-3.5" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("app.searchSessionsTooltip")}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        side={side}
        sideOffset={side === "top" ? 16 : 6}
        className="w-[380px] gap-0 overflow-hidden p-0"
      >
        <Command shouldFilter={false}>
          <CommandInput
            placeholder={t("app.searchSessionsPlaceholder")}
            value={query}
            onValueChange={setQuery}
          />
          <CommandList className="max-h-[330px]">
            {loading && sessions.length === 0 ? (
              <div
                role="status"
                aria-label={t("app.sessionsLoading")}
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
            ) : results.length === 0 ? (
              <div className="px-3 py-6 text-center fs-ui text-muted-foreground">
                {t("app.noSessionsFound")}
              </div>
            ) : (
              <CommandGroup heading={t("app.groupChats")}>
                {results.map((session) => {
                  const folder = basename(session.directory);
                  const when = formatSessionTime(session.updated, lang);
                  return (
                    <CommandItem
                      key={session.id}
                      value={`${session.title || t("app.chatUntitled")} ${session.id}`}
                      onSelect={() => onSelect(session)}
                    >
                      <History className="size-3.5 shrink-0 text-muted-foreground" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate fs-ui">
                          {session.title || t("app.chatUntitled")}
                        </span>
                        <span className="flex min-w-0 items-center gap-1.5 fs-ui-xs text-muted-foreground">
                          {folder && (
                            <span className="truncate">{folder}</span>
                          )}
                          {when && <span className="shrink-0">{when}</span>}
                        </span>
                      </div>
                      {session.active && (
                        <Check className="size-3.5 shrink-0 text-primary" />
                      )}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
