import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import { useDelayedFlag } from "@/lib/useDelayedFlag";
import type {
  GoUsage,
  SpendStats,
  UsageInfo,
  UsageMeter,
} from "@/lib/opencode";
import { cn } from "@/lib/utils";

interface UsageIndicatorProps {
  usage: UsageInfo | null;
  loading?: boolean;
  cardPosition?: { current: number; total: number } | null;
  /** Provider of the effective model; empty when the model is unknown. */
  provider?: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function localeFor(lang: "ru" | "en"): string {
  return lang === "ru" ? "ru-RU" : "en-US";
}

function formatTokens(value: number, locale: string): string {
  const tokens = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (tokens < 1000) {
    return new Intl.NumberFormat(locale).format(Math.round(tokens));
  }
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(tokens);
}

function formatCost(value: number, locale: string): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 0.01) {
    return locale.startsWith("ru") ? "<$0,01" : "<$0.01";
  }
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatResetTime(
  timestamp: number,
  locale: string,
  todayLabel: string,
): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `${time} ${todayLabel}`;
  const day = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
  }).format(date);
  return `${day}, ${time}`;
}

function hasSpend(stats: SpendStats | null | undefined): boolean {
  if (!stats) return false;
  return stats.cost > 0 || stats.tokens_total > 0;
}

function spendValue(
  stats: SpendStats,
  locale: string,
  tokensShort: string,
): string {
  const cost = formatCost(stats.cost, locale);
  const tokens =
    stats.tokens_total > 0
      ? `${formatTokens(stats.tokens_total, locale)} ${tokensShort}`
      : "";
  if (cost && tokens) return `${cost} · ${tokens}`;
  if (cost) return cost;
  if (tokens) return tokens;
  return `0 ${tokensShort}`;
}

function CardsCounter({
  cardPosition,
}: {
  cardPosition: { current: number; total: number };
}) {
  const { t } = useI18n();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={t("input.cardPositionAria", {
            current: cardPosition.current,
            total: cardPosition.total,
          })}
          className="flex h-10 w-[58px] shrink-0 items-center justify-center fs-ui-sm tabular-nums text-muted-foreground"
        >
          {cardPosition.current}/{cardPosition.total}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="whitespace-pre-line">
        {t("input.cardPositionTooltip", {
          current: cardPosition.current,
          total: cardPosition.total,
        })}
      </TooltipContent>
    </Tooltip>
  );
}

function MeterArc({
  top,
  percent,
  width,
}: {
  top: boolean;
  percent: number;
  width: number;
}) {
  const radius = 17;
  const right = width - 3;
  const straight = Math.max(0, width - 6 - radius * 2);
  const length = Math.PI * radius + straight;
  const remaining = 1 - clampPercent(percent) / 100;
  const dash = length * remaining;
  const path = top
    ? `M 3 20 A 17 17 0 0 1 20 3 L ${20 + straight} 3 A 17 17 0 0 1 ${right} 20`
    : `M 3 20 A 17 17 0 0 0 20 37 L ${20 + straight} 37 A 17 17 0 0 0 ${right} 20`;
  return (
    <>
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        className="text-border"
      />
      {remaining > 0.001 && (
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          style={{
            strokeDasharray: `${dash} ${length}`,
            transition: "stroke-dasharray 450ms ease",
          }}
          className="text-foreground"
        />
      )}
    </>
  );
}

function MeterLine({
  label,
  meter,
  locale,
  todayLabel,
}: {
  label: string;
  meter: UsageMeter;
  locale: string;
  todayLabel: string;
}) {
  const { t } = useI18n();
  const percent = Math.round(clampPercent(meter.percent));
  const reset = formatResetTime(meter.resets_at, locale, todayLabel);
  return (
    <div className="w-full">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-background/75">{label}</span>
        <span className="shrink-0 font-medium tabular-nums">
          {meter.limited
            ? t("usage.limited")
            : t("usage.used", { percent })}
        </span>
      </div>
      {reset && (
        <div className="text-[11px] text-background/60">
          {t("usage.resets", { time: reset })}
        </div>
      )}
    </div>
  );
}

function GoUsageTooltip({
  go,
  showCardsHint,
}: {
  go: GoUsage;
  showCardsHint: boolean;
}) {
  const { lang, t } = useI18n();
  const locale = localeFor(lang);
  const todayLabel = t("usage.today");
  return (
    <div className="w-full space-y-1.5">
      <div className="font-medium">OpenCode Go</div>
      <MeterLine
        label={t("usage.fiveHour")}
        meter={go.rolling}
        locale={locale}
        todayLabel={todayLabel}
      />
      <MeterLine
        label={t("usage.sevenDay")}
        meter={go.weekly}
        locale={locale}
        todayLabel={todayLabel}
      />
      {showCardsHint && (
        <div className="pt-0.5 text-[11px] text-background/60">
          {t("usage.cardsHint")}
        </div>
      )}
    </div>
  );
}

function SpendRow({
  label,
  stats,
  locale,
  tokensShort,
}: {
  label: string;
  stats: SpendStats;
  locale: string;
  tokensShort: string;
}) {
  const { t } = useI18n();
  const parts: string[] = [];
  if (stats.tokens_input > 0) {
    parts.push(
      `${t("usage.input")} ${formatTokens(stats.tokens_input, locale)}`,
    );
  }
  if (stats.tokens_output > 0) {
    parts.push(
      `${t("usage.output")} ${formatTokens(stats.tokens_output, locale)}`,
    );
  }
  const cache = stats.tokens_cache_read + stats.tokens_cache_write;
  if (cache > 0) {
    parts.push(`${t("usage.cache")} ${formatTokens(cache, locale)}`);
  }
  return (
    <div className="w-full">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-background/75">{label}</span>
        <span className="shrink-0 font-medium tabular-nums">
          {spendValue(stats, locale, tokensShort)}
        </span>
      </div>
      {parts.length > 0 && (
        <div className="text-[11px] leading-snug text-background/60">
          {parts.join(" · ")}
        </div>
      )}
    </div>
  );
}

function SpendTooltip({
  session,
  total,
}: {
  session: SpendStats;
  total: SpendStats;
}) {
  const { lang, t } = useI18n();
  const locale = localeFor(lang);
  const tokensShort = t("usage.tokensShort");
  const showSession = hasSpend(session);
  return (
    <div className="w-full space-y-1.5">
      <div className="font-medium">{t("usage.spendTitle")}</div>
      {showSession && (
        <SpendRow
          label={t("usage.currentSession")}
          stats={session}
          locale={locale}
          tokensShort={tokensShort}
        />
      )}
      <SpendRow
        label={t("usage.allTime")}
        stats={total}
        locale={locale}
        tokensShort={tokensShort}
      />
    </div>
  );
}

export function UsageIndicator({
  usage,
  loading = false,
  cardPosition,
  provider = "",
}: UsageIndicatorProps) {
  const { lang, t } = useI18n();
  const locale = localeFor(lang);
  const tokensShort = t("usage.tokensShort");
  const hasCounter = !!cardPosition && cardPosition.total > 1;
  const go = usage?.go ?? null;
  const showGo = !!go && (!provider || provider === "opencode-go");
  const counterLabel = hasCounter
    ? `${cardPosition.current}/${cardPosition.total}`
    : "";
  const counterTextClass =
    counterLabel.length >= 7
      ? "text-[9px]"
      : counterLabel.length === 6
        ? "text-[10px]"
        : "text-[11px]";
  const ringWidth = 58;
  const showSkeleton = useDelayedFlag(!usage && loading, 350);

  if (!usage && loading) {
    if (showSkeleton) {
      return (
        <span
          role="img"
          aria-label={t("usage.loadingAria")}
          className="relative inline-flex h-10 shrink-0 items-center justify-center text-muted-foreground"
          style={{ width: ringWidth }}
        >
          <span className="absolute inset-[3px] animate-pulse rounded-full bg-muted/70 motion-reduce:animate-none" />
          {hasCounter && (
            <span
              className={cn(
                "relative select-none tabular-nums leading-none",
                counterTextClass,
              )}
            >
              {counterLabel}
            </span>
          )}
        </span>
      );
    }
    if (hasCounter && cardPosition) {
      return <CardsCounter cardPosition={cardPosition} />;
    }
    return (
      <span
        aria-hidden="true"
        className="inline-flex h-10 shrink-0"
        style={{ width: ringWidth }}
      />
    );
  }

  if (!usage) {
    return hasCounter && cardPosition ? (
      <CardsCounter cardPosition={cardPosition} />
    ) : null;
  }

  if (showGo && go) {
    const rollingPercent = Math.round(clampPercent(go.rolling.percent));
    const weeklyPercent = Math.round(clampPercent(go.weekly.percent));
    const rollingRemaining = Math.max(0, 100 - rollingPercent);
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            aria-label={t("usage.ringAria", {
              rolling: rollingPercent,
              weekly: weeklyPercent,
            })}
            className="relative inline-flex h-10 shrink-0 items-center justify-center text-muted-foreground"
            style={{ width: ringWidth }}
          >
            <svg
              viewBox={`0 0 ${ringWidth} 40`}
              aria-hidden="true"
              className="absolute inset-0 size-full animate-in fade-in-0 duration-200 motion-reduce:animate-none"
            >
              <MeterArc top percent={go.rolling.percent} width={ringWidth} />
              <MeterArc
                top={false}
                percent={go.weekly.percent}
                width={ringWidth}
              />
            </svg>
            <span
              className={cn(
                "relative select-none tabular-nums leading-none",
                hasCounter ? counterTextClass : "text-[11px]",
              )}
            >
              {hasCounter ? counterLabel : `${rollingRemaining}%`}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="end"
          className="flex max-w-[260px] flex-col items-start px-2.5 py-2 text-left"
        >
          <GoUsageTooltip go={go} showCardsHint={hasCounter} />
        </TooltipContent>
      </Tooltip>
    );
  }

  const session = usage.session;
  const total = usage.total;
  const primary = hasSpend(session) ? session : total;
  const primaryValue = spendValue(primary, locale, tokensShort);
  return (
    <>
      {hasCounter && cardPosition && (
        <CardsCounter cardPosition={cardPosition} />
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            aria-label={t("usage.spendAria", { value: primaryValue })}
            className="flex h-10 max-w-[190px] shrink-0 items-center rounded-xl border border-border/70 px-2.5 fs-ui-sm tabular-nums text-muted-foreground"
          >
            <span className="truncate">{primaryValue}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="end"
          className="flex max-w-[260px] flex-col items-start px-2.5 py-2 text-left"
        >
          <SpendTooltip session={session} total={total} />
        </TooltipContent>
      </Tooltip>
    </>
  );
}
