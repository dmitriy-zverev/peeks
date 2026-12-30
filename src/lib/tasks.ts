import type { Language, Translate, TranslationKey } from "@/lib/i18n";

export type TaskSchedule = {
  kind: "once";
  run_at: number;
};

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

const TASK_ERROR_KEYS: Record<string, TranslationKey> = {
  task_limit_reached: "task.errorLimit",
  task_schedule_past: "task.errorPast",
  task_prompt_empty: "task.errorPrompt",
  task_workspace_unavailable: "task.errorWorkspace",
};

export function translateTaskError(message: string, tr: Translate): string {
  for (const [code, key] of Object.entries(TASK_ERROR_KEYS)) {
    if (message.includes(code)) return tr(key);
  }
  return message;
}
