import * as React from "react";
import { Loader2, Pencil, X } from "lucide-react";

import { useT } from "@/lib/i18n";
import type { SessionTab } from "@/lib/opencode";
import { cn } from "@/lib/utils";

interface SessionTabsProps {
  tabs: SessionTab[];
  activeTab: string;
  running: boolean;
  onSelect: (tab: SessionTab) => void;
  onClose: (tab: SessionTab) => void;
}

export function SessionTabs({
  tabs,
  activeTab,
  running,
  onSelect,
  onClose,
}: SessionTabsProps) {
  const t = useT();
  const listRef = React.useRef<HTMLDivElement | null>(null);

  // Keep the active tab visible inside the strip without scrolling any outer
  // container or the window vertically.
  React.useEffect(() => {
    const container = listRef.current;
    if (!container || !activeTab) return;
    const active = container.querySelector<HTMLElement>(
      `[data-tab-id="${activeTab.replace(/["\\]/g, "\\$&")}"]`,
    );
    if (!active) return;
    const containerRect = container.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const margin = 4;
    let delta = 0;
    if (activeRect.left < containerRect.left + margin) {
      delta = activeRect.left - containerRect.left - margin;
    } else if (activeRect.right > containerRect.right - margin) {
      delta = activeRect.right - containerRect.right + margin;
    }
    if (delta === 0) return;
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    container.scrollTo({
      left: Math.max(0, container.scrollLeft + delta),
      behavior: reduced ? "auto" : "smooth",
    });
  }, [activeTab, tabs]);

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={t("tabs.listAria")}
      className="mt-1 flex h-7 w-full min-w-0 shrink-0 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {tabs.map((tab) => {
        const active = tab.id === activeTab;
        const title = tab.title.trim();
        const label =
          title ||
          (tab.draft || !tab.session_id
            ? t("tabs.newChat")
            : t("app.chatUntitled"));
        const showRunning = active && running;
        return (
          <div
            key={tab.id}
            role="presentation"
            data-tab-id={tab.id}
            className={cn(
              "group/tab flex h-6 max-w-52 min-w-0 shrink-0 items-center gap-0.5 rounded-md border pl-2 pr-0.5 transition-colors",
              active
                ? "border-border bg-muted text-foreground"
                : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              tab.draft && "border-dashed",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={label}
              onClick={() => onSelect(tab)}
              className="flex h-full min-w-0 flex-1 items-center gap-1.5 truncate rounded-sm bg-transparent text-left fs-ui-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {showRunning ? (
                <Loader2
                  role="status"
                  aria-label={t("tabs.runningAria")}
                  className="size-3 shrink-0 animate-spin text-primary"
                />
              ) : tab.draft ? (
                <Pencil className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : null}
              <span className={cn("truncate", tab.draft && "italic")}>
                {label}
              </span>
            </button>
            <button
              type="button"
              aria-label={t("tabs.closeAria", { title: label })}
              title={t("common.close")}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab);
              }}
              className="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-background/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
