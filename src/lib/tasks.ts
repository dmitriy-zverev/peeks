import { sanitizeUserMessage } from "@/lib/errors";
import type { Language, Translate, TranslationKey } from "@/lib/i18n";

export type TaskSchedule =
  | { kind: "once"; run_at: number }
  | { kind: "interval"; minutes: number; anchor: number }
  | { kind: "daily"; hour: number; minute: number }
  /** `days` uses ISO weekday numbers: 1 = Monday … 7 = Sunday. */
  | { kind: "weekdays"; days: number[]; hour: number; minute: number };

export type ScheduledTask = {
  id: string;
  prompt: string;
  workspace: string;
  schedule: TaskSchedule;
  enabled: boolean;
  created_at: number;
  last_run_at: number | null;
  next_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
};

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Value for `<input type="date">` in local time. */
export function toDateInputValue(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Value for `<input type="time">` in local time. */
export function toTimeInputValue(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Convert local date and time input values to a timestamp. */
export function localDateTimeToMs(date: string, time: string): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(time);
  if (!dateMatch || !timeMatch) return null;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hours > 23 ||
    minutes > 59
  ) {
    return null;
  }
  const result = new Date(year, month - 1, day, hours, minutes, 0, 0);
  if (
    result.getFullYear() !== year ||
    result.getMonth() !== month - 1 ||
    result.getDate() !== day ||
    result.getHours() !== hours ||
    result.getMinutes() !== minutes
  ) {
    return null;
  }
  return result.getTime();
}

export function formatLocalDateTime(ms: number, lang: Language): string {
  try {
    return new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(ms));
  } catch {
    return `${toDateInputValue(ms)} ${toTimeInputValue(ms)}`;
  }
}

/** Human relative time, e.g. "in 5 minutes" / "через 5 минут". */
export function formatRelativeTime(
  ms: number,
  now: number,
  lang: Language,
): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const sign = diff < 0 ? -1 : 1;
  try {
    const format = new Intl.RelativeTimeFormat(
      lang === "ru" ? "ru-RU" : "en-US",
      { numeric: "always" },
    );
    if (abs < 60_000) {
      return format.format(sign * Math.max(1, Math.round(abs / 1000)), "second");
    }
    if (abs < 3_600_000) {
      return format.format(sign * Math.round(abs / 60_000), "minute");
    }
    if (abs < 86_400_000) {
      return format.format(sign * Math.round(abs / 3_600_000), "hour");
    }
    return format.format(sign * Math.round(abs / 86_400_000), "day");
  } catch {
    return formatLocalDateTime(ms, lang);
  }
}

const WEEKDAY_KEYS: TranslationKey[] = [
  "task.weekdayMon",
  "task.weekdayTue",
  "task.weekdayWed",
  "task.weekdayThu",
  "task.weekdayFri",
  "task.weekdaySat",
  "task.weekdaySun",
];

export function formatScheduleSummary(
  schedule: TaskSchedule,
  t: Translate,
): string {
  switch (schedule.kind) {
    case "once":
      return t("task.recurOnce");
    case "interval": {
      if (schedule.minutes % 60 === 0 && schedule.minutes >= 60) {
        return t("task.recurEveryHours", { count: schedule.minutes / 60 });
      }
      return t("task.recurEveryMinutes", { count: schedule.minutes });
    }
    case "daily": {
      const time = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
      return t("task.recurDaily", { time });
    }
    case "weekdays": {
      const days = [...new Set(schedule.days)]
        .filter((day) => day >= 1 && day <= 7)
        .sort((a, b) => a - b);
      const time = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
      if (days.join(",") === "1,2,3,4,5") {
        return t("task.recurWeekdaysStandard", { time });
      }
      const labels = days.map((day) => t(WEEKDAY_KEYS[day - 1])).join(", ");
      return t("task.recurWeekdaysList", { days: labels, time });
    }
  }
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function tomorrowAtNine(now: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

/** Parse a positive whole number, rejecting signs, decimals and empty input. */
export function parsePositiveInt(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export function parseTimeParts(
  time: string,
): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(time.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function isValidTime(hour: number, minute: number): boolean {
  return (
    Number.isInteger(hour) &&
    Number.isInteger(minute) &&
    hour >= 0 &&
    hour < 24 &&
    minute >= 0 &&
    minute < 60
  );
}

function localDateCandidate(
  now: number,
  dayOffset: number,
  hour: number,
  minute: number,
): number {
  const date = new Date(now);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  ).getTime();
}

/**
 * Next occurrence strictly after `now` in local time, mirroring the Rust
 * schedule math. Used for the live next-run preview.
 */
export function nextRunForSchedule(
  schedule: TaskSchedule,
  now: number,
): number | null {
  switch (schedule.kind) {
    case "once":
      return schedule.run_at > now ? schedule.run_at : null;
    case "interval": {
      if (!Number.isInteger(schedule.minutes) || schedule.minutes <= 0) {
        return null;
      }
      const step = schedule.minutes * 60_000;
      if (!Number.isFinite(step) || step <= 0) return null;
      if (now < schedule.anchor) return schedule.anchor;
      const slots = Math.floor((now - schedule.anchor) / step) + 1;
      return schedule.anchor + slots * step;
    }
    case "daily": {
      if (!isValidTime(schedule.hour, schedule.minute)) return null;
      for (let offset = 0; offset <= 2; offset++) {
        const candidate = localDateCandidate(
          now,
          offset,
          schedule.hour,
          schedule.minute,
        );
        if (candidate > now) return candidate;
      }
      return null;
    }
    case "weekdays": {
      if (!isValidTime(schedule.hour, schedule.minute)) return null;
      if (schedule.days.length === 0) return null;
      for (let offset = 0; offset <= 8; offset++) {
        const date = new Date(now);
        const candidateDate = new Date(
          date.getFullYear(),
          date.getMonth(),
          date.getDate() + offset,
        );
        const isoWeekday = ((candidateDate.getDay() + 6) % 7) + 1;
        if (!schedule.days.includes(isoWeekday)) continue;
        const candidate = new Date(
          candidateDate.getFullYear(),
          candidateDate.getMonth(),
          candidateDate.getDate(),
          schedule.hour,
          schedule.minute,
          0,
          0,
        ).getTime();
        if (candidate > now) return candidate;
      }
      return null;
    }
  }
}

const TASK_ERROR_KEYS: Record<string, TranslationKey> = {
  task_limit_reached: "task.errorLimit",
  task_schedule_past: "task.errorPast",
  task_schedule_invalid: "task.errorScheduleInvalid",
  task_prompt_empty: "task.errorPrompt",
  task_workspace_unavailable: "task.errorWorkspace",
  task_not_found: "task.errorNotFound",
};

export function translateTaskError(message: string, tr: Translate): string {
  for (const [code, key] of Object.entries(TASK_ERROR_KEYS)) {
    if (message.includes(code)) return tr(key);
  }
  return (
    sanitizeUserMessage(message, tr, "task.errorGeneric") ??
    tr("task.errorGeneric")
  );
}
