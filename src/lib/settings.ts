import { Store } from "@tauri-apps/plugin-store";

import type { Language } from "@/lib/i18n";

export type ThemeMode = "system" | "dark" | "light";
export type UpdateChannel = "stable" | "beta";

export const MIN_FONT_SIZE = 11;
export const MAX_FONT_SIZE = 20;
export const DEFAULT_FONT_SIZE = 14;
export const DEFAULT_FONT_FAMILY = "JetBrainsMono Nerd Font";

export interface Settings {
  defaultWorkspace: string;
  /** Last workspace the user worked in; restored on startup. */
  lastWorkspace: string;
  model: string;
  extraArgs: string;
  hotkeyToggle: string;
  hotkeyScreenshot: string;
  theme: ThemeMode;
  opencodePath: string;
  recentWorkspaces: string[];
  fontSize: number;
  fontFamily: string;
  language: Language;
  launchAtLogin: boolean;
  updateChannel: UpdateChannel;
}

export const DEFAULT_SETTINGS: Settings = {
  defaultWorkspace: "",
  lastWorkspace: "",
  model: "",
  extraArgs: "",
  hotkeyToggle: "CommandOrControl+Shift+Space",
  hotkeyScreenshot: "CommandOrControl+Shift+S",
  theme: "system",
  opencodePath: "",
  recentWorkspaces: [],
  fontSize: DEFAULT_FONT_SIZE,
  fontFamily: DEFAULT_FONT_FAMILY,
  language: "ru",
  launchAtLogin: false,
  updateChannel: "stable",
};

export function clampFontSize(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FONT_SIZE;
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(parsed)));
}

const STORE_FILE = "settings.json";
const STORE_KEY = "settings";
const MAX_RECENT = 5;

let storePromise: Promise<Store> | null = null;

function getStore(): Promise<Store> {
  if (!storePromise) {
    storePromise = Store.load(STORE_FILE, { autoSave: false });
  }
  return storePromise;
}

function isTheme(value: unknown): value is ThemeMode {
  return value === "system" || value === "dark" || value === "light";
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function sanitizeSettings(raw: unknown): Settings {
  const source =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const recent = Array.isArray(source.recentWorkspaces)
    ? source.recentWorkspaces
        .filter((p): p is string => typeof p === "string" && p.length > 0)
        .slice(0, MAX_RECENT)
    : [];
  return {
    defaultWorkspace: asString(
      source.defaultWorkspace,
      DEFAULT_SETTINGS.defaultWorkspace,
    ),
    lastWorkspace: asString(
      source.lastWorkspace,
      DEFAULT_SETTINGS.lastWorkspace,
    ),
    model: asString(source.model, DEFAULT_SETTINGS.model),
    extraArgs: asString(source.extraArgs, DEFAULT_SETTINGS.extraArgs),
    hotkeyToggle: asString(
      source.hotkeyToggle,
      DEFAULT_SETTINGS.hotkeyToggle,
    ),
    hotkeyScreenshot: asString(
      source.hotkeyScreenshot,
      DEFAULT_SETTINGS.hotkeyScreenshot,
    ),
    theme: isTheme(source.theme) ? source.theme : DEFAULT_SETTINGS.theme,
    opencodePath: asString(
      source.opencodePath,
      DEFAULT_SETTINGS.opencodePath,
    ),
    recentWorkspaces: Array.from(new Set(recent)),
    fontSize: clampFontSize(source.fontSize ?? DEFAULT_FONT_SIZE),
    fontFamily:
      asString(source.fontFamily, DEFAULT_FONT_FAMILY).trim() ||
      DEFAULT_FONT_FAMILY,
    language: source.language === "en" ? "en" : "ru",
    launchAtLogin: source.launchAtLogin === true,
    updateChannel: source.updateChannel === "beta" ? "beta" : "stable",
  };
}

export async function loadSettings(): Promise<Settings> {
  try {
    const store = await getStore();
    const saved = await store.get<unknown>(STORE_KEY);
    return sanitizeSettings(saved);
  } catch (error) {
    console.error("Failed to load settings", error);
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(settings: Settings): Promise<void> {
  const store = await getStore();
  await store.set(STORE_KEY, settings);
  await store.save();
}

export function addRecentWorkspace(
  recent: string[],
  path: string,
): string[] {
  return [path, ...recent.filter((p) => p !== path)].slice(0, MAX_RECENT);
}

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || "/";
}
