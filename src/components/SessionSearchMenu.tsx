import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, History, Loader2, Search } from "lucide-react";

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
import type {
  SessionContentMatch,
  SessionSummary,
} from "@/lib/opencode";
import {
  buildSessionSearchIndex,
  searchSessions,
  type SessionSearchResult,
} from "@/lib/sessionSearch";
import { basename } from "@/lib/settings";

interface SearchRow extends SessionSearchResult {
  snippet?: string;
}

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
  const titleResults = React.useMemo(
    () => searchSessions(index, query),
    [index, query],
  );

  const [contentMatches, setContentMatches] = React.useState<
    Map<string, { snippet: string; hits: number }>
  >(new Map());
  const [contentLoading, setContentLoading] = React.useState(false);
  const contentSeqRef = React.useRef(0);

  React.useEffect(() => {
    if (!open || !query.trim()) {
      contentSeqRef.current += 1;
      setContentMatches(new Map());
      setContentLoading(false);
      return;
    }
    const seq = ++contentSeqRef.current;
    setContentMatches(new Map());
    setContentLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const matches = await invoke<SessionContentMatch[]>(
          "search_session_content",
          { query },
        );
        if (seq !== contentSeqRef.current) return;
        const map = new Map<string, { snippet: string; hits: number }>();
        for (const match of matches ?? []) {
          map.set(match.session_id, {
            snippet: match.snippet,
            hits: match.hits,
          });
        }
        setContentMatches(map);
      } catch {
        if (seq === contentSeqRef.current) setContentMatches(new Map());
      } finally {
        if (seq === contentSeqRef.current) setContentLoading(false);
      }
    }, 140);
    return () => window.clearTimeout(timer);
  }, [open, query]);

  const results = React.useMemo<SearchRow[]>(() => {
    if (!query.trim()) return titleResults;
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const seen = new Set<string>();
    const merged: SearchRow[] = [];
    for (const result of titleResults) {
      seen.add(result.id);
      const content = contentMatches.get(result.id);
      merged.push(content ? { ...result, snippet: content.snippet } : result);
    }
    const extra: SearchRow[] = [];
    for (const [id, match] of contentMatches) {
      if (seen.has(id)) continue;
      const session = byId.get(id);
      if (!session) continue;
      extra.push({
        ...session,
        score: 10 + match.hits,
        snippet: match.snippet,
      });
    }
    extra.sort((a, b) => b.score - a.score || b.updated - a.updated);
    return [...merged, ...extra];
  }, [query, sessions, titleResults, contentMatches]);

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
            ) : results.length === 0 && contentLoading ? (
              <div
                role="status"
                className="flex items-center gap-2 px-3 py-4 fs-ui-sm text-muted-foreground"
              >
                <Loader2 className="size-3.5 animate-spin text-primary" />
                {t("app.searchingContent")}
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
                        {session.snippet && (
                          <span className="line-clamp-2 break-words fs-ui-xs leading-snug text-muted-foreground">
                            {session.snippet}
                          </span>
                        )}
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
