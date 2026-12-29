export { cn } from "cn";

/** Copy text with a legacy fallback for webviews without Clipboard API. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("read error"));
    reader.readAsDataURL(file);
  });
}

/** UI surfaces that own their keyboard shortcuts while they are open. */
export const SHORTCUT_OVERLAY_SELECTOR =
  '[data-slot="dialog-content"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="tooltip-content"]';

export function hasOpenShortcutOverlay(): boolean {
  return document.querySelector(SHORTCUT_OVERLAY_SELECTOR) !== null;
}

/** Editable elements receive their own keys unless a handler already used them. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return (
    target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
    ) !== null
  );
}

/** Pretty label for macOS shortcuts: CommandOrControl -> ⌘. */
export function prettyShortcut(shortcut: string): string {
  return shortcut
    .replace(/CommandOrControl|Command|Cmd/gi, "⌘")
    .replace(/Shift/gi, "⇧")
    .replace(/Alt|Option/gi, "⌥")
    .replace(/Control|Ctrl/gi, "⌃")
    .replace(/Space/gi, "Space")
    .replace(/\+/g, "");
}
