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
  | {
      kind: "done";
      run_id: number;
      exit_code: number | null;
      success: boolean;
      cancelled: boolean;
      error: string | null;
    };

export interface BinaryStatus {
  ok: boolean;
  path: string | null;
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
  user_prompt: string;
  response: string;
  attachments: number;
  cancelled: boolean;
  error: string | null;
}

export interface Attachment {
  path: string;
  name: string;
  preview: string;
  /** Temporary file created by Snapcode (screenshot or pasted image). */
  temp: boolean;
}

export type RunPhase = "idle" | "thinking" | "tools";

const TOOL_LABELS: Record<string, string> = {
  bash: "Выполняет команду",
  glob: "Ищет файлы",
  grep: "Ищет по коду",
  read: "Читает файл",
  write: "Записывает файл",
  edit: "Редактирует файл",
  apply_patch: "Редактирует файл",
  webfetch: "Загружает страницу",
  websearch: "Ищет в интернете",
  task: "Запускает подзадачу",
  todowrite: "Обновляет план",
  todoread: "Читает план",
  question: "Задаёт вопрос",
};

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool.toLowerCase()] ?? tool;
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
