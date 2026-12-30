import {
  translate,
  translations,
  type Language,
  type TranslationKey,
} from "@/lib/i18n";

export interface PermissionRequest {
  run_id: number;
  request_id: string;
  action: string;
  resources: string[];
  message: string | null;
  target: string;
}

export type PermissionDecision = "once" | "always" | "reject";

export type OpenCodeEvent =
  | { kind: "started"; run_id: number; pid: number }
  | { kind: "text"; run_id: number; part_id: string; text: string }
  | {
      kind: "tool";
      run_id: number;
      tool: string;
      status: string;
      title: string | null;
    }
  | { kind: "step_start"; run_id: number }
  | { kind: "step_finish"; run_id: number; reason: string | null }
  | { kind: "log"; run_id: number; line: string }
  | { kind: "stderr"; run_id: number; line: string }
  | { kind: "error"; run_id: number; message: string }
  | ({ kind: "permission_requested" } & PermissionRequest)
  | {
      kind: "done";
      run_id: number;
      exit_code: number | null;
      success: boolean;
      cancelled: boolean;
      error: string | null;
    };

export type EngineSource = "bundled" | "override" | "path";

export interface BinaryStatus {
  ok: boolean;
  path: string | null;
  source: EngineSource | null;
  version: string | null;
  message: string | null;
}

export interface ModelOption {
  id: string;
  provider: string;
  model: string;
}

export interface CommandOption {
  name: string;
  description: string;
}

export interface SkillOption {
  id: string;
  name: string;
  description: string;
}

export interface Palette {
  commands: CommandOption[];
  skills: SkillOption[];
}

export interface UpdateInfo {
  version: string;
  notes: string;
  date: string;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
  finished: boolean;
}

export interface ChatStateView {
  session_id: string;
  user_prompt: string;
  response: string;
  attachments: number;
  cancelled: boolean;
  error: string | null;
}

export interface ChatSyncView {
  state: ChatStateView | null;
  running: boolean;
}

export interface SessionTab {
  id: string;
  session_id: string;
  title: string;
  draft: boolean;
}

export interface SessionTabsView {
  tabs: SessionTab[];
  active_tab: string;
  state: ChatStateView | null;
}

export interface CloseSessionTabView {
  tabs: SessionTabsView;
  active_changed: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated: number;
  directory: string;
  active: boolean;
}

export interface SessionContentMatch {
  session_id: string;
  snippet: string;
  hits: number;
}

export interface ChatCard {
  id: string;
  user_prompt: string;
  response: string;
  attachments: number;
  created: number;
}

export interface UsageMeter {
  percent: number;
  limited: boolean;
  resets_at: number;
}

export interface GoUsage {
  rolling: UsageMeter;
  weekly: UsageMeter;
  monthly: UsageMeter | null;
  usage_url: string | null;
}

export interface SpendStats {
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  tokens_total: number;
  sessions: number;
}

export interface UsageInfo {
  go: GoUsage | null;
  session: SpendStats;
  total: SpendStats;
}

export interface Attachment {
  path: string;
  name: string;
  preview: string;
  /** Temporary file created by Snapcode (screenshot or pasted image). */
  temp: boolean;
}

export type RunPhase = "idle" | "thinking" | "tools";

export function toolLabel(tool: string, lang: Language): string {
  const key = `tool.${tool.toLowerCase()}` as TranslationKey;
  if (key in translations.en) {
    return translate(lang, key);
  }
  return tool;
}

export const IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "heic",
  "heif",
  "tif",
  "tiff",
];

export function isImagePath(path: string): boolean {
  const clean = path.split("?")[0].toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.includes(clean.slice(dot + 1));
}

/** Split a full part list into markdown blocks in arrival order. */
export function joinParts(parts: { id: string; text: string }[]): string {
  return parts
    .map((p) => p.text)
    .filter((t) => t.trim().length > 0)
    .join("\n\n");
}
