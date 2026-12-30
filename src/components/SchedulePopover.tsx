import * as React from "react";
import { AlertCircle, Check, Clock, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { friendlyErrorMessage } from "@/lib/errors";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import {
  formatLocalDateTime,
  localDateTimeToMs,
  localTimeZone,
  nextRunForSchedule,
  pad2,
  parsePositiveInt,
  parseTimeParts,
  toDateInputValue,
  toTimeInputValue,
  tomorrowAtNine,
  type TaskSchedule,
} from "@/lib/tasks";
import { cn } from "@/lib/utils";

type ScheduleMode = "once" | "repeat";
type RepeatKind = "interval" | "daily" | "weekdays";
type IntervalUnit = "minutes" | "hours";

const WEEKDAYS: { day: number; key: TranslationKey }[] = [
  { day: 1, key: "task.weekdayMon" },
  { day: 2, key: "task.weekdayTue" },
  { day: 3, key: "task.weekdayWed" },
  { day: 4, key: "task.weekdayThu" },
  { day: 5, key: "task.weekdayFri" },
  { day: 6, key: "task.weekdaySat" },
  { day: 7, key: "task.weekdaySun" },
];

export interface SchedulePopoverProps {
  prompt: string;
  /** Prefill the schedule when editing an existing task. */
  initialSchedule?: TaskSchedule;
  /** Show the prompt as an editable field (edit mode). */
  editablePrompt?: boolean;
  editing?: boolean;
  onCancel?: () => void;
  /** Returns an error message to display, or null when the task was saved. */
  onConfirm: (prompt: string, schedule: TaskSchedule) => Promise<string | null>;
}

function initialOnceMs(initial?: TaskSchedule): number {
  if (initial?.kind === "once") return initial.run_at;
  return Date.now() + 60 * 60 * 1000;
}

function initialRepeatTime(initial?: TaskSchedule): string {
  if (initial && (initial.kind === "daily" || initial.kind === "weekdays")) {
    return `${pad2(initial.hour)}:${pad2(initial.minute)}`;
  }
  return "09:00";
}

function intervalToInput(initial?: TaskSchedule): {
  value: string;
  unit: IntervalUnit;
} {
  if (initial?.kind === "interval") {
    const minutes = initial.minutes;
    if (minutes >= 60 && minutes % 60 === 0) {
      return { value: String(minutes / 60), unit: "hours" };
    }
    return { value: String(minutes), unit: "minutes" };
  }
  return { value: "15", unit: "minutes" };
}

export function SchedulePopoverContent({
  prompt,
  initialSchedule,
  editablePrompt = false,
  editing = false,
  onCancel,
  onConfirm,
}: SchedulePopoverProps) {
  const { lang, t } = useI18n();
  const onceMs = initialOnceMs(initialSchedule);
  const initialInterval = intervalToInput(initialSchedule);
  const [promptText, setPromptText] = React.useState(prompt);
  const [mode, setMode] = React.useState<ScheduleMode>(() =>
    initialSchedule && initialSchedule.kind !== "once" ? "repeat" : "once",
  );
  const [date, setDate] = React.useState(() => toDateInputValue(onceMs));
  const [time, setTime] = React.useState(() => toTimeInputValue(onceMs));
  const [repeatKind, setRepeatKind] = React.useState<RepeatKind>(() => {
    if (initialSchedule?.kind === "daily") return "daily";
    if (initialSchedule?.kind === "weekdays") return "weekdays";
    return "interval";
  });
  const [intervalValue, setIntervalValue] = React.useState(
    initialInterval.value,
  );
  const [intervalUnit, setIntervalUnit] = React.useState<IntervalUnit>(
    initialInterval.unit,
  );
  const [intervalAnchor, setIntervalAnchor] = React.useState(() =>
    initialSchedule?.kind === "interval" ? initialSchedule.anchor : Date.now(),
  );
  const [repeatTime, setRepeatTime] = React.useState(() =>
    initialRepeatTime(initialSchedule),
  );
  const [weekdays, setWeekdays] = React.useState<number[]>(() =>
    initialSchedule?.kind === "weekdays"
      ? [...initialSchedule.days]
      : [1, 2, 3, 4, 5],
  );
  const [touched, setTouched] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const timeZone = React.useMemo(() => localTimeZone(), []);

  const draft = React.useMemo((): {
    schedule: TaskSchedule | null;
    error: string | null;
    now: number;
  } => {
    const now = Date.now();
    if (mode === "once") {
      if (!date || !time) {
        return { schedule: null, error: t("task.errorEmpty"), now };
      }
      const runAt = localDateTimeToMs(date, time);
      if (runAt === null) {
        return { schedule: null, error: t("task.errorEmpty"), now };
      }
      if (runAt <= now) {
        return { schedule: null, error: t("task.errorPast"), now };
      }
      return { schedule: { kind: "once", run_at: runAt }, error: null, now };
    }
    if (repeatKind === "interval") {
      const value = parsePositiveInt(intervalValue);
      if (value === null) {
        return { schedule: null, error: t("task.errorInterval"), now };
      }
      const minutes = intervalUnit === "hours" ? value * 60 : value;
      if (!Number.isSafeInteger(minutes) || minutes > 4_294_967_295) {
        return { schedule: null, error: t("task.errorInterval"), now };
      }
      const schedule: TaskSchedule = {
        kind: "interval",
        minutes,
        anchor: intervalAnchor,
      };
      return { schedule, error: null, now };
    }
    const parts = parseTimeParts(repeatTime);
    if (!parts) {
      return { schedule: null, error: t("task.errorTime"), now };
    }
    if (repeatKind === "daily") {
      return {
        schedule: { kind: "daily", hour: parts.hour, minute: parts.minute },
        error: null,
        now,
      };
    }
    if (weekdays.length === 0) {
      return { schedule: null, error: t("task.errorWeekdays"), now };
    }
    const days = [...weekdays].sort((a, b) => a - b);
    return {
      schedule: {
        kind: "weekdays",
        days,
        hour: parts.hour,
        minute: parts.minute,
      },
      error: null,
      now,
    };
  }, [
    mode,
    date,
    time,
    repeatKind,
    intervalValue,
    intervalUnit,
    intervalAnchor,
    repeatTime,
    weekdays,
    t,
  ]);

  const liveError = touched ? draft.error : null;
  const shownError = error ?? liveError;
  const nextRun = draft.schedule
    ? nextRunForSchedule(draft.schedule, draft.now)
    : null;
  const preview =
    nextRun !== null
      ? formatLocalDateTime(nextRun, lang)
      : t(mode === "repeat" ? "task.previewEmptyRepeat" : "task.previewEmpty");

  const clearError = () => {
    setError(null);
    setTouched(true);
  };

  const applyOncePreset = (timestamp: number) => {
    setMode("once");
    setDate(toDateInputValue(timestamp));
    setTime(toTimeInputValue(timestamp));
    clearError();
  };

  const applyRepeatPreset = (kind: RepeatKind) => {
    setMode("repeat");
    setRepeatKind(kind);
    setRepeatTime("09:00");
    if (kind === "weekdays") {
      setWeekdays([1, 2, 3, 4, 5]);
    }
    clearError();
  };

  const toggleWeekday = (day: number) => {
    setWeekdays((current) =>
      current.includes(day)
        ? current.filter((value) => value !== day)
        : [...current, day],
    );
    clearError();
  };

  const handleConfirm = async () => {
    if (busy) return;
    setTouched(true);
    const effectivePrompt = (editablePrompt ? promptText : prompt).trim();
    if (!effectivePrompt) {
      setError(t("task.errorPrompt"));
      return;
    }
    const now = Date.now();
    let schedule: TaskSchedule | null = null;
    if (mode === "once") {
      const timestamp = date && time ? localDateTimeToMs(date, time) : null;
      if (timestamp === null) {
        setError(t("task.errorEmpty"));
        return;
      }
      if (timestamp <= now) {
        setError(t("task.errorPast"));
        return;
      }
      schedule = { kind: "once", run_at: timestamp };
    } else if (repeatKind === "interval") {
      const value = parsePositiveInt(intervalValue);
      if (value === null) {
        setError(t("task.errorInterval"));
        return;
      }
      const minutes = intervalUnit === "hours" ? value * 60 : value;
      if (!Number.isSafeInteger(minutes) || minutes > 4_294_967_295) {
        setError(t("task.errorInterval"));
        return;
      }
      schedule = { kind: "interval", minutes, anchor: intervalAnchor };
    } else {
      const parts = parseTimeParts(repeatTime);
      if (!parts) {
        setError(t("task.errorTime"));
        return;
      }
      if (repeatKind === "daily") {
        schedule = { kind: "daily", hour: parts.hour, minute: parts.minute };
      } else {
        if (weekdays.length === 0) {
          setError(t("task.errorWeekdays"));
          return;
        }
        schedule = {
          kind: "weekdays",
          days: [...weekdays].sort((a, b) => a - b),
          hour: parts.hour,
          minute: parts.minute,
        };
      }
    }
    setBusy(true);
    setError(null);
    try {
      const result = await onConfirm(effectivePrompt, schedule);
      if (result) setError(result);
    } catch (err) {
      setError(friendlyErrorMessage(err, t, "task.errorGeneric"));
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
            {t(editing ? "task.editTitle" : "task.popoverTitle")}
          </div>
          <div className="fs-ui-xs text-muted-foreground">
            {t(editing ? "task.editDescription" : "task.popoverDescription")}
          </div>
        </div>
      </div>

      {editablePrompt && (
        <label className="flex min-w-0 flex-col gap-1">
          <span className="fs-ui-xs text-muted-foreground">
            {t("task.promptLabel")}
          </span>
          <Textarea
            value={promptText}
            onChange={(event) => {
              setPromptText(event.target.value);
              clearError();
            }}
            rows={2}
            aria-label={t("task.promptLabel")}
            aria-invalid={Boolean(shownError && !promptText.trim())}
            className="min-h-12 resize-none fs-ui-sm"
          />
        </label>
      )}

      <div className="flex gap-0.5 rounded-lg bg-muted p-0.5">
        <Button
          type="button"
          variant={mode === "once" ? "default" : "ghost"}
          size="xs"
          className="flex-1"
          aria-pressed={mode === "once"}
          onClick={() => {
            setMode("once");
            clearError();
          }}
        >
          {t("task.modeOnce")}
        </Button>
        <Button
          type="button"
          variant={mode === "repeat" ? "default" : "ghost"}
          size="xs"
          className="flex-1"
          aria-pressed={mode === "repeat"}
          onClick={() => {
            setMode("repeat");
            clearError();
          }}
        >
          {t("task.modeRepeat")}
        </Button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyOncePreset(Date.now() + 10 * 60 * 1000)}
        >
          {t("task.presetIn10Minutes")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyOncePreset(Date.now() + 60 * 60 * 1000)}
        >
          {t("task.presetIn1Hour")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyOncePreset(tomorrowAtNine(Date.now()))}
        >
          {t("task.presetTomorrow9")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyRepeatPreset("daily")}
        >
          {t("task.presetEveryDay9")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => applyRepeatPreset("weekdays")}
        >
          {t("task.presetWeekdays9")}
        </Button>
      </div>

      {mode === "once" ? (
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
                clearError();
              }}
              aria-label={t("task.dateAria")}
              aria-invalid={Boolean(shownError && !date)}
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
                clearError();
              }}
              aria-label={t("task.timeAria")}
              aria-invalid={Boolean(shownError && !time)}
              className="fs-ui-sm"
            />
          </label>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div
            role="group"
            aria-label={t("task.repeatTypeAria")}
            className="flex gap-0.5 rounded-lg bg-muted p-0.5"
          >
            {(
              [
                ["interval", "task.repeatInterval"],
                ["daily", "task.repeatDaily"],
                ["weekdays", "task.repeatWeekdays"],
              ] as const
            ).map(([kind, key]) => (
              <Button
                key={kind}
                type="button"
                variant={repeatKind === kind ? "default" : "ghost"}
                size="xs"
                className="min-w-0 flex-1 px-1.5"
                aria-pressed={repeatKind === kind}
                onClick={() => {
                  if (kind === "interval" && repeatKind !== "interval") {
                    setIntervalAnchor(Date.now());
                  }
                  setRepeatKind(kind);
                  clearError();
                }}
              >
                <span className="truncate">{t(key)}</span>
              </Button>
            ))}
          </div>

          {repeatKind === "interval" ? (
            <div className="flex gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="fs-ui-xs text-muted-foreground">
                  {t("task.intervalAria")}
                </span>
                <Input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={intervalValue}
                  placeholder={t("task.intervalPlaceholder")}
                  onChange={(event) => {
                    setIntervalValue(event.target.value);
                    setIntervalAnchor(Date.now());
                    clearError();
                  }}
                  aria-label={t("task.intervalAria")}
                  aria-invalid={Boolean(shownError && !draft.schedule)}
                  className="fs-ui-sm"
                />
              </label>
              <div className="flex flex-col gap-1">
                <span className="fs-ui-xs text-muted-foreground">
                  {t("task.unitLabel")}
                </span>
                <div
                  role="group"
                  aria-label={t("task.repeatInterval")}
                  className="flex gap-0.5 rounded-lg bg-muted p-0.5"
                >
                  <Button
                    type="button"
                    variant={
                      intervalUnit === "minutes" ? "default" : "ghost"
                    }
                    size="xs"
                    aria-pressed={intervalUnit === "minutes"}
                    aria-label={t("task.unitMinutesAria")}
                    onClick={() => {
                      setIntervalUnit("minutes");
                      setIntervalAnchor(Date.now());
                      clearError();
                    }}
                  >
                    {t("task.unitMinutes")}
                  </Button>
                  <Button
                    type="button"
                    variant={intervalUnit === "hours" ? "default" : "ghost"}
                    size="xs"
                    aria-pressed={intervalUnit === "hours"}
                    aria-label={t("task.unitHoursAria")}
                    onClick={() => {
                      setIntervalUnit("hours");
                      setIntervalAnchor(Date.now());
                      clearError();
                    }}
                  >
                    {t("task.unitHours")}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {repeatKind === "weekdays" ? (
                <div
                  role="group"
                  aria-label={t("task.weekdaysAria")}
                  className="col-span-2 grid grid-cols-7 gap-1"
                >
                  {WEEKDAYS.map(({ day, key }) => {
                    const selected = weekdays.includes(day);
                    return (
                      <Button
                        key={day}
                        type="button"
                        variant={selected ? "default" : "outline"}
                        size="xs"
                        className="w-full px-0"
                        aria-pressed={selected}
                        onClick={() => toggleWeekday(day)}
                      >
                        {t(key)}
                      </Button>
                    );
                  })}
                </div>
              ) : null}
              <label
                className={cn(
                  "flex min-w-0 flex-col gap-1",
                  repeatKind === "daily" && "col-span-2",
                )}
              >
                <span className="fs-ui-xs text-muted-foreground">
                  {t("task.timeAria")}
                </span>
                <Input
                  type="time"
                  value={repeatTime}
                  onChange={(event) => {
                    setRepeatTime(event.target.value);
                    clearError();
                  }}
                  aria-label={t("task.timeAria")}
                  aria-invalid={Boolean(shownError && !draft.schedule)}
                  className="fs-ui-sm"
                />
              </label>
            </div>
          )}
        </div>
      )}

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
        <div className="flex shrink-0 items-center gap-1.5">
          {onCancel && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onCancel}
            >
              {t("common.cancel")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="shrink-0"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : editing ? (
              <Check className="size-3.5" />
            ) : (
              <Clock className="size-3.5" />
            )}
            {busy
              ? t(editing ? "task.saving" : "task.confirming")
              : t(editing ? "common.save" : "task.confirm")}
          </Button>
        </div>
      </div>
    </div>
  );
}
