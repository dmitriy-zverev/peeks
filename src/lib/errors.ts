import type { TranslationKey, Translate } from "@/lib/i18n";

/** Extract a plain string from an error-ish value for diagnostics. */
export function rawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

const TECHNICAL_ERROR_PATTERNS: RegExp[] = [
  /ClientError/i,
  /UnexpectedStatus/i,
  /\b(?:Type|Reference|Syntax|Range|Eval|URI)Error\b/,
  /\bError:\s/,
  /\bat\s+(?:<anonymous>|cli\.|ServerProcess|[A-Za-z_$][\w$.]*\s*\()/,
  /\bat\s+[^\n]*(?:\/[\w.-]+|\.m?js|\.ts):\d+(?::\d+)?/,
  /\/\$bunfs\//,
  /\bbun:ffi\b/,
  /\[cause\]/i,
  /\{\s*"status"\s*:\s*[45]\d\d/,
  /"status"\s*:\s*[45]\d\d/,
  /\bHTTP\s*[45]\d\d\b/,
  /\b(?:Internal Server Error|Bad Gateway|Service Unavailable|Failed to fetch)\b/i,
  /\b(?:ECONNREFUSED|ECONNRESET|ENOENT|ETIMEDOUT|EACCES)\b/,
  /\bpanicked\b|\bpanic:\s|\bstack trace\b/i,
  /\b(?:invalid type|missing field|expected value|parse error)\b/i,
];

/** True when a message looks like an internal/runtime/API error rather than human text. */
export function isTechnicalErrorMessage(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  if (text.length > 240) return true;
  if (/[\r\n]/.test(text)) return true;
  if (/^[\[{]/.test(text)) return true;
  if (/^Ошибка\s+[^:]+:\s/.test(text)) return true;
  return TECHNICAL_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Convert any caught error into text that is safe to show in the UI.
 * Technical details are logged to the console for diagnostics, while the user
 * sees a short localized fallback instead of stack traces or raw API errors.
 */
export function friendlyErrorMessage(
  error: unknown,
  t: Translate,
  fallbackKey: TranslationKey = "error.generic",
): string {
  const raw = rawErrorMessage(error).trim();
  if (!raw) return t(fallbackKey);
  if (isTechnicalErrorMessage(raw)) {
    console.error("[peeks] hidden technical error:", raw);
    return t(fallbackKey);
  }
  return raw;
}

/** Sanitize an already-string error/message before placing it in the UI. */
export function sanitizeUserMessage(
  message: string | null | undefined,
  t: Translate,
  fallbackKey: TranslationKey = "error.generic",
): string | null {
  if (message == null) return null;
  const raw = message.trim();
  if (!raw) return null;
  if (isTechnicalErrorMessage(raw)) {
    console.error("[peeks] hidden technical error:", raw);
    return t(fallbackKey);
  }
  return raw;
}
