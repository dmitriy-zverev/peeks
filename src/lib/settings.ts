import { Store } from "@tauri-apps/plugin-store";

export type ThemeMode = "system" | "dark" | "light";

export interface Settings {
  defaultWorkspace: string;
  model: string;
  extraArgs: string;
  hotkeyToggle: string;
  hotkeyScreenshot: string;
  theme: ThemeMode;
  opencodePath: string;
  recentWorkspaces: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  defaultWorkspace: "",
  model: "",
  extraArgs: "",
  hotkeyToggle: "CommandOrControl+Shift+Space",
  hotkeyScreenshot: "CommandOrControl+Shift+S",
  theme: "system",
  opencodePath: "",
  recentWorkspaces: [],
};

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
