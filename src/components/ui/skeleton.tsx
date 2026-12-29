import * as React from "react";

import { cn } from "@/lib/utils";

/** Monochrome loading placeholder; pulse pauses with prefers-reduced-motion. */
export function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "animate-pulse rounded-md bg-muted/80 motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}
