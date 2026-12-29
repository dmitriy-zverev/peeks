import * as React from "react";
import { Check, ChevronDown, Cpu, Loader2, Sparkles } from "lucide-react";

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
import type { ModelOption } from "@/lib/opencode";
import { cn } from "@/lib/utils";

const PROVIDER_LABELS: Record<string, string> = {
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  deepseek: "DeepSeek",
  xai: "xAI",
  groq: "Groq",
  mistral: "Mistral",
};

export function providerLabel(provider: string): string {
  const known = PROVIDER_LABELS[provider];
  if (known) return known;
  return provider
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function shortModelName(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

function groupModels(models: ModelOption[]): [string, ModelOption[]][] {
  const groups = new Map<string, ModelOption[]>();
  for (const model of models) {
    const list = groups.get(model.provider);
    if (list) list.push(model);
    else groups.set(model.provider, [model]);
  }
  return Array.from(groups.entries());
}

interface ModelPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "top" | "bottom";
  /** Explicit override stored in app settings; empty means "follow OpenCode". */
  value: string;
  /** Model resolved from the user's current OpenCode configuration. */
  currentModel: string | null;
  models: ModelOption[];
  loading: boolean;
  error: string | null;
  onSelect: (model: string) => void;
  onRetry: () => void;
}

export function ModelPicker({
  open,
  onOpenChange,
  side = "bottom",
  value,
  currentModel,
  models,
  loading,
  error,
  onSelect,
  onRetry,
}: ModelPickerProps) {
  const groups = React.useMemo(() => groupModels(models), [models]);
  const selectedId = value.trim();
  const effective = selectedId || currentModel || "";
  const triggerLabel = effective ? shortModelName(effective) : "Модель OpenCode";
  const title = selectedId
    ? `Модель: ${selectedId}`
    : currentModel
      ? `Как в OpenCode: ${currentModel}`
      : "Модель OpenCode по умолчанию";

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={title}
          aria-label={`Модель: ${effective || "по умолчанию"}`}
          className={cn(
            "h-6 min-w-0 max-w-[210px] shrink gap-1 rounded-md px-1.5 fs-ui font-medium text-foreground/85 hover:bg-muted/60",
            !selectedId && "text-foreground/70",
          )}
        >
          <Cpu className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{triggerLabel}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side={side}
        sideOffset={side === "top" ? 16 : 6}
        className="w-[380px] gap-0 overflow-hidden p-0"
      >
        <Command>
          <CommandInput placeholder="Поиск модели…" />
          <CommandList className="max-h-[330px]">
            <CommandGroup heading="По умолчанию">
              <CommandItem
                value={`по умолчанию opencode ${currentModel ?? ""}`}
                onSelect={() => onSelect("")}
              >
                <Sparkles className="size-3.5 shrink-0 text-primary" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="fs-ui">Как в OpenCode</span>
                  <span className="truncate fs-ui-xs text-muted-foreground">
                    {currentModel
                      ? `Сейчас: ${currentModel}`
                      : "Текущие настройки OpenCode"}
                  </span>
                </div>
                {selectedId === "" && (
                  <Check className="size-3.5 shrink-0 text-primary" />
                )}
              </CommandItem>
            </CommandGroup>

            {loading && models.length === 0 ? (
              <div className="flex items-center gap-2 px-2.5 py-5 fs-ui text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin text-primary" />
                Загружаем модели…
              </div>
            ) : error && models.length === 0 ? (
              <div className="space-y-2 px-2.5 py-4 fs-ui-sm leading-relaxed text-destructive">
                <div className="break-words">{error}</div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={onRetry}
                >
                  Повторить
                </Button>
              </div>
            ) : (
              <>
                {groups.map(([provider, items]) => (
                  <CommandGroup key={provider} heading={providerLabel(provider)}>
                    {items.map((item) => (
                      <CommandItem
                        key={item.id}
                        value={`${item.id} ${providerLabel(item.provider)}`}
                        onSelect={() => onSelect(item.id)}
                      >
                        <Cpu className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate font-mono fs-ui-sm">
                          {item.model}
                        </span>
                        {selectedId === item.id && (
                          <Check className="size-3.5 shrink-0 text-primary" />
                        )}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))}
                <CommandEmpty>Модель не найдена</CommandEmpty>
                {loading && (
                  <div className="flex items-center gap-2 px-2.5 py-2 fs-ui-sm text-muted-foreground">
                    <Loader2 className="size-3 animate-spin text-primary" />
                    Обновляем список…
                  </div>
                )}
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
