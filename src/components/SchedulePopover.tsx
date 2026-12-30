import * as React from "react";
import { AlertCircle, Clock, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n";
import {
  formatLocalDateTime,
  localDateTimeToMs,
  localTimeZone,
  toDateInputValue,
  toTimeInputValue,
  tomorrowAtNine,
} from "@/lib/tasks";

export interface SchedulePopoverProps {
  prompt: string;
  /** Returns an error message to display, or null when the task was created. */
  onConfirm: (runAt: number) => Promise<string | null>;
}

export function SchedulePopoverContent({
  prompt,
  onConfirm,
}: SchedulePopoverProps) {
  const { lang, t } = useI18n();
  const [date, setDate] = React.useState(() =>
    toDateInputValue(Date.now() + 60 * 60 * 1000),
  );
  const [time, setTime] = React.useState(() =>
    toTimeInputValue(Date.now() + 60 * 60 * 1000),
  );
  const [touched, setTouched] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const timeZone = React.useMemo(() => localTimeZone(), []);

  const runAt = React.useMemo(() => localDateTimeToMs(date, time), [date, time]);
  const missing = !date || !time || runAt === null;
  const past = !missing && runAt !== null && runAt <= Date.now();
  const liveError = missing
    ? touched
      ? t("task.errorEmpty")
      : null
    : past
      ? t("task.errorPast")
      : null;
  const shownError = error ?? liveError;
  const preview =
    runAt !== null && runAt > Date.now()
      ? formatLocalDateTime(runAt, lang)
      : t("task.previewEmpty");

  const applyPreset = (timestamp: number) => {
    setDate(toDateInputValue(timestamp));
    setTime(toTimeInputValue(timestamp));
    setTouched(true);
    setError(null);
  };

  const handleConfirm = async () => {
    if (busy) return;
    const now = Date.now();
    const timestamp = localDateTimeToMs(date, time);
    if (!prompt.trim()) {
      setTouched(true);
      setError(t("task.errorPrompt"));
      return;
    }
    if (!date || !time || timestamp === null) {
      setTouched(true);
      setError(t("task.errorEmpty"));
      return;
    }
    if (timestamp <= now) {
      setTouched(true);
      setError(t("task.errorPast"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await onConfirm(timestamp);
      if (result) setError(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5 p-3">
      <div className="flex items-start gap-2">
        <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
          <Clock className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="fs-ui font-medium text-foreground">
            {t("task.popoverTitle")}
          </div>
          <div className="fs-ui-xs text-muted-foreground">
            {t("task.popoverDescription")}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyPreset(Date.now() + 10 * 60 * 1000)}
        >
          {t("task.presetIn10Minutes")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyPreset(Date.now() + 60 * 60 * 1000)}
        >
          {t("task.presetIn1Hour")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyPreset(tomorrowAtNine(Date.now()))}
        >
          {t("task.presetTomorrow9")}
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="fs-ui-xs text-muted-foreground">
            {t("task.dateAria")}
          </span>
          <Input
            type="date"
            value={date}
            onChange={(event) => {
              setDate(event.target.value);
              setTouched(true);
              setError(null);
            }}
            aria-label={t("task.dateAria")}
            aria-invalid={Boolean(shownError && missing)}
            className="fs-ui-sm"
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="fs-ui-xs text-muted-foreground">
            {t("task.timeAria")}
          </span>
          <Input
            type="time"
            value={time}
            onChange={(event) => {
              setTime(event.target.value);
              setTouched(true);
              setError(null);
            }}
            aria-label={t("task.timeAria")}
            aria-invalid={Boolean(shownError && missing)}
            className="fs-ui-sm"
          />
        </label>
      </div>

      <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
        <div className="fs-ui-xs text-muted-foreground">
          {t("task.previewLabel")}
        </div>
        <div className="fs-ui-sm text-foreground">{preview}</div>
      </div>

      {shownError && (
        <div
          role="alert"
          className="flex items-start gap-1.5 fs-ui-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="break-words">{shownError}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate fs-ui-xs text-muted-foreground">
          {t("task.timezoneNote", { zone: timeZone })}
        </span>
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          disabled={busy}
          onClick={() => void handleConfirm()}
        >
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Clock className="size-3.5" />
          )}
          {busy ? t("task.confirming") : t("task.confirm")}
        </Button>
      </div>
    </div>
  );
}
