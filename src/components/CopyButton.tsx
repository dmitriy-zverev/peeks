import * as React from "react";
import { Check, Copy } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { cn, copyText } from "@/lib/utils";

export function CopyButton({
  text,
  label,
  copiedLabel,
  className,
  iconOnly = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  iconOnly?: boolean;
}) {
  const t = useT();
  const labelText = label ?? t("common.copy");
  const copiedText = copiedLabel ?? t("common.copied");
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, []);

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      onClick={handleCopy}
      aria-label={labelText}
      title={labelText}
      className={cn(
        "h-6 gap-1 px-1.5 fs-ui-sm text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      {copied ? (
        <Check className="size-3 text-foreground" />
      ) : (
        <Copy className="size-3" />
      )}
      {!iconOnly && <span>{copied ? copiedText : labelText}</span>}
    </Button>
  );
}
