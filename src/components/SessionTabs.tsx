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
  const dragRef = React.useRef<{
    pointerId: number;
    startX: number;
    startScroll: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = React.useRef(false);
  const [dragging, setDragging] = React.useState(false);

  // Keep the active tab visible inside the strip without scrolling any outer
  // container or the window vertically. Minimal horizontal delta is the
  // equivalent of `nearest` alignment; reduced motion skips the animation.
  React.useEffect(() => {
    const container = listRef.current;
    if (!container || !activeTab) return;
    const active = container.querySelector<HTMLElement>(
      `[data-tab-id="${activeTab.replace(/["\\]/g, "\\$&")}"]`,
    );
    if (!active) return;
    const containerRect = container.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    let delta = 0;
    if (activeRect.left < containerRect.left) {
      delta = activeRect.left - containerRect.left;
    } else if (activeRect.right > containerRect.right) {
      delta = activeRect.right - containerRect.right;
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

  // Translate vertical wheel/trackpad movement into horizontal strip scroll
  // while the strip actually overflows; the listener is non-passive so the
  // page/window does not absorb the gesture.
  React.useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      if (container.scrollWidth <= container.clientWidth) return;
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY;
      if (delta === 0) return;
      event.preventDefault();
      container.scrollLeft += delta;
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, []);

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) suppressClickRef.current = true;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    suppressClickRef.current = false;
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    const container = event.currentTarget;
    if (container.scrollWidth <= container.clientWidth) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScroll: container.scrollLeft,
      moved: false,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(dx) < 4) return;
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    event.currentTarget.scrollLeft = drag.startScroll - dx;
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={t("tabs.listAria")}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onClickCapture={handleClickCapture}
      className={cn(
        "mt-1 flex h-7 w-full min-w-0 shrink-0 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        dragging && "cursor-grabbing select-none",
      )}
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
