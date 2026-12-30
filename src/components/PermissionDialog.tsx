import * as React from "react";

import { Button } from "@/components/ui/button";
import { useT, type Translate, type TranslationKey } from "@/lib/i18n";
import type { PermissionDecision, PermissionRequest } from "@/lib/opencode";

export const PERMISSION_TIMEOUT_MS = 120_000;

const ACTION_KEYS: Record<string, TranslationKey> = {
  edit: "permission.action.edit",
  shell: "permission.action.shell",
  external_directory: "permission.action.external_directory",
  execute: "permission.action.execute",
  subagent: "permission.action.subagent",
};

export function permissionActionLabel(action: string, t: Translate): string {
  const key = ACTION_KEYS[action];
  if (key) return t(key);
  const trimmed = action.trim();
  return trimmed.length > 0 ? trimmed : t("permission.action.unknown");
}

interface PermissionDialogProps {
  request: PermissionRequest;
  onDecision: (decision: PermissionDecision) => void;
}

export function PermissionDialog({
  request,
  onDecision,
}: PermissionDialogProps) {
  const t = useT();
  const [decided, setDecided] = React.useState(false);
  const decidedRef = React.useRef(false);
  const timerRef = React.useRef<number | null>(null);
  const firstButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const onDecisionRef = React.useRef(onDecision);
  onDecisionRef.current = onDecision;

  const clearTimer = React.useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Auto-deny if the user does not answer while the dialog stays open.
  React.useEffect(() => {
    decidedRef.current = false;
    setDecided(false);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (decidedRef.current) return;
      decidedRef.current = true;
      setDecided(true);
      onDecisionRef.current("reject");
    }, PERMISSION_TIMEOUT_MS);
    return clearTimer;
  }, [request.request_id, clearTimer]);

  React.useEffect(() => {
    if (!decided) firstButtonRef.current?.focus();
  }, [request.request_id, decided]);

  const decide = React.useCallback(
    (decision: PermissionDecision) => {
      if (decidedRef.current) return;
      decidedRef.current = true;
      clearTimer();
      setDecided(true);
      onDecisionRef.current(decision);
    },
    [clearTimer],
  );

  const resources = request.resources
    .map((resource) => resource.trim())
    .filter((resource) => resource.length > 0);
  const targetText = (request.target ?? "").trim();
  const joinedResources = resources.join(", ");
  const showTarget = targetText.length > 0 && targetText !== joinedResources;
  const message = (request.message ?? "").trim();
  const titleId = `permission-title-${request.request_id}`;
  const descriptionId = `permission-description-${request.request_id}`;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-foreground/20 p-4"
      data-slot="permission-dialog"
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            decide("reject");
          }
        }}
        className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg"
      >
        <div className="space-y-1">
          <h2 id={titleId} className="fs-ui-lg font-semibold">
            {t("permission.title")}
          </h2>
          <p
            id={descriptionId}
            className="fs-ui-sm leading-relaxed text-muted-foreground"
          >
            {t("permission.description")}
          </p>
        </div>

        <div className="space-y-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2">
          <div className="space-y-0.5">
            <span className="fs-ui-xs uppercase tracking-wide text-muted-foreground">
              {t("permission.actionLabel")}
            </span>
            <p className="fs-ui font-medium">
              {permissionActionLabel(request.action, t)}
            </p>
          </div>

          {(resources.length > 0 || showTarget) && (
            <div className="space-y-0.5">
              <span className="fs-ui-xs uppercase tracking-wide text-muted-foreground">
                {t("permission.targetLabel")}
              </span>
              {resources.length > 0 ? (
                <div className="space-y-1">
                  {resources.map((resource, index) => (
                    <code
                      key={`${resource}-${index}`}
                      className="block break-all rounded bg-code-background px-2 py-1 font-mono fs-code text-code-foreground"
                    >
                      {resource}
                    </code>
                  ))}
                </div>
              ) : (
                <code className="block break-all rounded bg-code-background px-2 py-1 font-mono fs-code text-code-foreground">
                  {targetText}
                </code>
              )}
            </div>
          )}

          {message.length > 0 && (
            <div className="space-y-0.5">
              <span className="fs-ui-xs uppercase tracking-wide text-muted-foreground">
                {t("permission.reasonLabel")}
              </span>
              <p className="break-words fs-ui-sm leading-relaxed text-foreground">
                {message}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button
            ref={firstButtonRef}
            type="button"
            size="sm"
            className="fs-ui"
            disabled={decided}
            onClick={() => decide("once")}
          >
            {t("permission.allowOnce")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="fs-ui"
            disabled={decided}
            onClick={() => decide("always")}
          >
            {t("permission.allowSession")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            className="fs-ui"
            disabled={decided}
            onClick={() => decide("reject")}
          >
            {t("permission.deny")}
          </Button>
        </div>
      </div>
    </div>
  );
}
