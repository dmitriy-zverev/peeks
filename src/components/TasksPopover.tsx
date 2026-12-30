import * as React from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";

import { SchedulePopoverContent } from "@/components/SchedulePopover";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useI18n, useT } from "@/lib/i18n";
import {
  formatLocalDateTime,
  formatRelativeTime,
  formatScheduleSummary,
  translateTaskError,
  type ScheduledTask,
  type TaskSchedule,
} from "@/lib/tasks";

interface TasksPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "top" | "bottom";
  tasks: ScheduledTask[];
  onToggle: (task: ScheduledTask, enabled: boolean) => Promise<void>;
  onDelete: (task: ScheduledTask) => Promise<void>;
  onUpdate: (
    task: ScheduledTask,
    prompt: string,
    schedule: TaskSchedule,
  ) => Promise<string | null>;
}

export function TasksPopover({
  open,
  onOpenChange,
  side = "bottom",
  tasks,
  onToggle,
  onDelete,
  onUpdate,
}: TasksPopoverProps) {
  const t = useT();

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="icon-hit h-6 gap-1 rounded-md px-1.5 fs-ui-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-label={t("task.headerAria", { count: tasks.length })}
          title={t("task.headerTooltip")}
        >
          <Clock className="size-3.5" />
          <span className="min-w-3 text-center tabular-nums">
            {tasks.length}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side={side}
        sideOffset={side === "top" ? 16 : 6}
        className="w-[340px] max-w-[calc(100vw-24px)] gap-0 overflow-hidden p-0"
      >
        <TasksPopoverContent
          tasks={tasks}
          onToggle={onToggle}
          onDelete={onDelete}
          onUpdate={onUpdate}
        />
      </PopoverContent>
    </Popover>
  );
}

function canToggleTask(task: ScheduledTask): boolean {
  if (task.schedule.kind !== "once") return true;
  if (task.enabled) return true;
  return task.last_status !== "completed" && task.last_status !== "failed";
}

function statusLabelKey(task: ScheduledTask) {
  switch (task.last_status) {
    case "running":
      return "task.statusRunning" as const;
    case "completed":
      return "task.statusCompleted" as const;
    case "failed":
      return "task.statusFailed" as const;
    default:
      return "task.statusNever" as const;
  }
}

function TasksPopoverContent({
  tasks,
  onToggle,
  onDelete,
  onUpdate,
}: Pick<TasksPopoverProps, "tasks" | "onToggle" | "onDelete" | "onUpdate">) {
  const { lang, t } = useI18n();
  const [editing, setEditing] = React.useState<ScheduledTask | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const now = Date.now();

  if (editing) {
    return (
      <SchedulePopoverContent
        prompt={editing.prompt}
        initialSchedule={editing.schedule}
        editablePrompt
        editing
        onCancel={() => setEditing(null)}
        onConfirm={async (prompt, schedule) => {
          const error = await onUpdate(editing, prompt, schedule);
          if (!error) setEditing(null);
          return error;
        }}
      />
    );
  }

  const handleToggle = async (task: ScheduledTask) => {
    setBusyId(task.id);
    try {
      await onToggle(task, !task.enabled);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2.5">
        <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
          <Clock className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="fs-ui font-medium text-foreground">
            {t("task.manageTitle")}
          </div>
          <div className="fs-ui-xs text-muted-foreground">
            {t("task.manageCount", { count: tasks.length })}
          </div>
        </div>
      </div>

      <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto p-1.5">
        {tasks.map((task) => {
          const statusKey = statusLabelKey(task);
          const paused = !task.enabled && task.schedule.kind !== "once";
          const toggleAllowed = canToggleTask(task);
          const busy = busyId === task.id;
          const nextRun =
            task.enabled && task.next_run_at ? task.next_run_at : null;
          return (
            <div
              key={task.id}
              className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 p-2"
            >
              <div className="line-clamp-2 break-words fs-ui-sm font-medium text-foreground">
                {task.prompt}
              </div>

              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 fs-ui-xs text-muted-foreground">
                <span>{formatScheduleSummary(task.schedule, t)}</span>
                {paused && (
                  <span className="rounded bg-muted px-1 text-muted-foreground">
                    {t("task.pausedBadge")}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 fs-ui-xs">
                <span className="text-muted-foreground">
                  {t("task.nextRun")}:
                </span>
                {nextRun !== null ? (
                  <>
                    <span
                      className="text-foreground"
                      title={formatLocalDateTime(nextRun, lang)}
                    >
                      {formatRelativeTime(nextRun, now, lang)}
                    </span>
                    <span className="text-muted-foreground">
                      · {formatLocalDateTime(nextRun, lang)}
                    </span>
                  </>
                ) : (
                  <span className="text-muted-foreground">
                    {task.enabled
                      ? t("task.nextRunNone")
                      : task.schedule.kind === "once"
                        ? t("task.nextRunNone")
                        : t("task.paused")}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 fs-ui-xs">
                <span className="text-muted-foreground">
                  {t("task.lastRun")}:
                </span>
                <span
                  className={
                    task.last_status === "failed"
                      ? "flex items-center gap-1 text-destructive"
                      : task.last_status === "completed"
                        ? "flex items-center gap-1 text-foreground"
                        : "flex items-center gap-1 text-muted-foreground"
                  }
                >
                  {task.last_status === "running" && (
                    <Loader2 className="size-3 animate-spin" />
                  )}
                  {task.last_status === "completed" && (
                    <CheckCircle2 className="size-3 text-primary" />
                  )}
                  {task.last_status === "failed" && (
                    <AlertCircle className="size-3" />
                  )}
                  {t(statusKey)}
                </span>
                {task.last_run_at && (
                  <span
                    className="text-muted-foreground"
                    title={formatLocalDateTime(task.last_run_at, lang)}
                  >
                    · {formatRelativeTime(task.last_run_at, now, lang)}
                  </span>
                )}
                {task.last_status === "failed" && task.last_error && (
                  <span
                    className="w-full truncate text-destructive"
                    title={translateTaskError(task.last_error, t)}
                  >
                    {translateTaskError(task.last_error, t)}
                  </span>
                )}
              </div>

              <div className="flex items-center justify-end gap-0.5">
                {toggleAllowed && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    disabled={busy}
                    aria-label={
                      task.enabled
                        ? t("task.pauseAria")
                        : t("task.resumeAria")
                    }
                    title={
                      task.enabled
                        ? t("task.pauseAria")
                        : t("task.resumeAria")
                    }
                    onClick={() => void handleToggle(task)}
                  >
                    {busy ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : task.enabled ? (
                      <Pause className="size-3.5" />
                    ) : (
                      <Play className="size-3.5" />
                    )}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  aria-label={t("task.editAria")}
                  title={t("task.editAria")}
                  onClick={() => setEditing(task)}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  aria-label={t("task.deleteAria")}
                  title={t("task.deleteAria")}
                  onClick={() => void onDelete(task)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
