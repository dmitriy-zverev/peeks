import * as React from "react";
import { AlertCircle, Sparkles, Terminal } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/lib/i18n";
import type { CommandOption, SkillOption } from "@/lib/opencode";
import { cn } from "@/lib/utils";

export interface PaletteItem {
  kind: "command" | "skill";
  id: string;
  title: string;
  description: string;
}

export interface PaletteTrigger {
  kind: "command" | "skill";
  query: string;
  start: number;
  end: number;
}

/**
 * Detect the CLI-style palette trigger at the caret:
 *  - `/query` at the very start of the prompt → slash commands;
 *  - `@query` anywhere (start or after whitespace) → skills.
 */
export function detectPalette(value: string, caret: number): PaletteTrigger | null {
  const safeCaret = Math.max(0, Math.min(caret, value.length));
  if (caret === value.length && /^\/[^\s]*$/.test(value)) {
    return {
      kind: "command",
      query: value.slice(1),
      start: 0,
      end: safeCaret,
    };
  }
  const before = value.slice(0, safeCaret);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (match) {
    const atIndex = before.lastIndexOf("@");
    return {
      kind: "skill",
      query: match[1],
      start: atIndex,
      end: safeCaret,
    };
  }
  return null;
}

export function filterPaletteItems(
  kind: "command" | "skill",
  query: string,
  commands: CommandOption[],
  skills: SkillOption[],
): { items: PaletteItem[]; total: number } {
  const q = query.trim().toLowerCase();

  if (kind === "command") {
    const all: PaletteItem[] = commands.map((command) => ({
      kind: "command",
      id: command.name,
      title: `/${command.name}`,
      description: command.description || "",
    }));
    if (!q) return { items: all, total: all.length };
    const filtered = all
      .filter((item) => `${item.id} ${item.description}`.toLowerCase().includes(q))
      .sort(
        (a, b) =>
          Number(b.id.toLowerCase().startsWith(q)) -
          Number(a.id.toLowerCase().startsWith(q)),
      );
    return { items: filtered, total: filtered.length };
  }

  const all = skills.map((skill) => ({
    item: {
      kind: "skill" as const,
      id: skill.id,
      title: `@${skill.id}`,
      description: skill.description || skill.name || "",
    },
    haystack: `${skill.id} ${skill.name} ${skill.description}`.toLowerCase(),
  }));

  if (!q) {
    const limit = 60;
    return { items: all.slice(0, limit).map((entry) => entry.item), total: all.length };
  }
  const filtered = all.filter((entry) => entry.haystack.includes(q));
  const limit = 100;
  return {
    items: filtered.slice(0, limit).map((entry) => entry.item),
    total: filtered.length,
  };
}

interface PromptPaletteProps {
  kind: "command" | "skill";
  items: PaletteItem[];
  total: number;
  selectedIndex: number;
  loading: boolean;
  error: string | null;
  onHover: (index: number) => void;
  onSelect: (item: PaletteItem) => void;
  onRetry: () => void;
}

export function PromptPalette({
  kind,
  items,
  total,
  selectedIndex,
  loading,
  error,
  onHover,
  onSelect,
  onRetry,
}: PromptPaletteProps) {
  const t = useT();
  const truncated = items.length < total;
  const listRef = React.useRef<HTMLDivElement | null>(null);

  // Keep the keyboard-selected option visible as arrows move past the fold.
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>(
      '[role="option"][aria-selected="true"]',
    );
    active?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedIndex, items]);

  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <span className="flex items-center gap-1.5 fs-ui font-medium text-foreground/85">
          {kind === "command" ? (
            <Terminal className="size-3.5 text-primary" />
          ) : (
            <Sparkles className="size-3.5 text-primary" />
          )}
          {kind === "command"
            ? t("palette.commandsTitle")
            : t("palette.skillsTitle")}
        </span>
        <span className="fs-ui-xs text-muted-foreground">
          {t("palette.hint")}
        </span>
      </div>

      {loading && items.length === 0 ? (
        <div
          role="status"
          aria-label={t("palette.loading")}
          className="space-y-2.5 px-3 py-3"
        >
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="space-y-1.5">
              <Skeleton className="h-3.5 w-1/3" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          ))}
        </div>
      ) : error && items.length === 0 ? (
        <div className="space-y-2 px-3 py-4 fs-ui-sm text-destructive">
          <div className="flex items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            {t("common.retry")}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="px-3 py-5 text-center fs-ui text-muted-foreground">
          {kind === "command"
            ? t("palette.noCommand")
            : t("palette.noSkill")}
        </div>
      ) : (
        <div
          ref={listRef}
          className="max-h-[280px] overflow-y-auto py-1"
          role="listbox"
        >
          {items.map((item, index) => (
            <button
              key={`${item.kind}:${item.id}`}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => onHover(index)}
              onClick={() => onSelect(item)}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-1.5 text-left outline-none",
                index === selectedIndex ? "bg-muted" : "hover:bg-muted/50",
              )}
            >
              {item.kind === "command" ? (
                <Terminal className="size-3.5 shrink-0 self-center text-primary" />
              ) : (
                <Sparkles className="size-3.5 shrink-0 self-center text-primary" />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono fs-ui-md text-foreground">
                  {item.title}
                </span>
                {item.description && (
                  <span className="truncate fs-ui-sm text-muted-foreground">
                    {item.description}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 border-t border-border/60 px-3 py-1.5 fs-ui-xs text-muted-foreground">
        <span className="shrink-0">
          {t("palette.footer")}
        </span>
        {truncated && (
          <span className="truncate">
            {t("palette.more", { shown: items.length, total })}
          </span>
        )}
      </div>
    </div>
  );
}
