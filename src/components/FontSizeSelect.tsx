import * as React from "react";
import { Check, ChevronsUpDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useT } from "@/lib/i18n";
import {
  clampFontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
} from "@/lib/settings";
import { cn } from "@/lib/utils";

const FONT_SIZES = Array.from(
  { length: MAX_FONT_SIZE - MIN_FONT_SIZE + 1 },
  (_, index) => MIN_FONT_SIZE + index,
);

interface FontSizeSelectProps {
  value: number;
  onChange: (size: number) => void;
}

export function FontSizeSelect({ value, onChange }: FontSizeSelectProps) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState(String(value));

  React.useEffect(() => {
    if (open) setDraft(String(value));
  }, [open, value]);

  const apply = React.useCallback(
    (next: number) => {
      const clamped = clampFontSize(next);
      setDraft(String(clamped));
      onChange(clamped);
    },
    [onChange],
  );

  const commitDraft = React.useCallback(() => {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed) || draft.trim() === "") {
      setDraft(String(value));
      return;
    }
    apply(parsed);
  }, [apply, draft, value]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={t("settings.fontSize")}
          className="h-8 w-[92px] shrink-0 justify-between gap-1.5 px-2.5 fs-ui-md font-normal"
        >
          <span className="tabular-nums">
            {value}
            <span className="ml-0.5 fs-ui-sm text-muted-foreground">px</span>
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={4}
        className="w-[152px] gap-2 p-2"
      >
        <Input
          type="number"
          inputMode="numeric"
          aria-label={t("settings.fontSizeInput")}
          min={MIN_FONT_SIZE}
          max={MAX_FONT_SIZE}
          step={1}
          value={draft}
          onChange={(event) => {
            const next = event.target.value;
            setDraft(next);
            const parsed = Number(next);
            if (
              next.trim() !== "" &&
              Number.isFinite(parsed) &&
              parsed >= MIN_FONT_SIZE &&
              parsed <= MAX_FONT_SIZE
            ) {
              onChange(Math.round(parsed));
            }
          }}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitDraft();
              setOpen(false);
            } else if (event.key === "Escape") {
              event.preventDefault();
              setOpen(false);
            }
          }}
          className="h-8 text-center fs-ui-md"
        />
        <div
          role="listbox"
          aria-label={t("settings.fontSize")}
          className="max-h-[200px] space-y-0.5 overflow-y-auto"
        >
          {FONT_SIZES.map((size) => {
            const active = size === value;
            return (
              <button
                key={size}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  apply(size);
                  setOpen(false);
                }}
                className={cn(
                  "flex w-full items-center justify-between rounded-md px-2 py-1 text-left fs-ui outline-none",
                  active
                    ? "bg-muted text-foreground"
                    : "text-foreground/85 hover:bg-muted/60",
                )}
              >
                <span className="tabular-nums">{size} px</span>
                {active && <Check className="size-3.5 shrink-0 text-primary" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
