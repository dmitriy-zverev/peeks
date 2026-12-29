import * as React from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ChevronsUpDown } from "lucide-react";

import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface FontSelectProps {
  value: string;
  onChange: (font: string) => void;
}

export function FontSelect({ value, onChange }: FontSelectProps) {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const [fonts, setFonts] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    let disposed = false;
    invoke<string[]>("list_font_families")
      .then((list) => {
        if (disposed) return;
        setFonts(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!disposed) setFonts([]);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const options = React.useMemo(() => {
    const selected = value.trim();
    if (selected && !fonts.includes(selected)) return [selected, ...fonts];
    return fonts;
  }, [fonts, value]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={t("settings.fontFamily")}
          className="mt-1.5 h-8 w-full justify-between gap-1.5 px-2.5 fs-ui-md font-normal"
        >
          <span className={cn("truncate", !value && "text-muted-foreground")}>
            {value || t("settings.fontFamily")}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-[var(--radix-popover-trigger-width)] gap-0 overflow-hidden p-0"
      >
        <Command>
          <CommandInput placeholder={t("settings.fontFamilySearch")} />
          <CommandList className="max-h-[260px]">
            {loading && options.length === 0 ? (
              <div
                role="status"
                aria-label={t("settings.fontFamilyLoading")}
                className="space-y-2 px-3 py-3"
              >
                {[0, 1, 2, 3].map((row) => (
                  <Skeleton
                    key={row}
                    className={row % 2 === 0 ? "h-3.5 w-2/3" : "h-3.5 w-1/2"}
                  />
                ))}
              </div>
            ) : (
              <>
                <CommandEmpty>{t("settings.fontFamilyEmpty")}</CommandEmpty>
                <CommandGroup>
                  {options.map((font) => (
                    <CommandItem
                      key={font}
                      value={font}
                      onSelect={() => {
                        onChange(font);
                        setOpen(false);
                      }}
                    >
                      <Check
                        className={cn(
                          "size-3.5 shrink-0 text-primary",
                          font === value ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="truncate fs-ui">{font}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
