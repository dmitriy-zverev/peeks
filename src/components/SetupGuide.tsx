import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Settings as SettingsIcon,
  X,
} from "lucide-react";

import { CopyButton } from "@/components/CopyButton";
import { Button } from "@/components/ui/button";
import { describeBinaryStatus, engineSourceLabel } from "@/lib/engine";
import { sanitizeUserMessage } from "@/lib/errors";
import { useT } from "@/lib/i18n";
import type { BinaryStatus, EngineSource } from "@/lib/opencode";

interface SetupGuideProps {
  binaryOk: boolean | null;
  binaryMessage: string | null;
  binaryPath: string | null;
  binarySource: EngineSource | null;
  binaryVersion: string | null;
  authOk: boolean | null;
  currentModel: string | null;
  checking: boolean;
  onRecheck: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

function CommandRow({ command }: { command: string }) {
  const t = useT();
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-code-background px-2.5 py-1.5 text-code-foreground">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono fs-code">
        {command}
      </code>
      <CopyButton
        text={command}
        label={t("setup.copyCommand")}
        copiedLabel={t("common.copied")}
        iconOnly
        className="h-5 shrink-0 px-1.5"
      />
    </div>
  );
}

function StatusRow({
  ok,
  label,
  detail,
}: {
  ok: boolean | null;
  label: string;
  detail: string;
}) {
  return (
    <div className="flex items-start gap-2 fs-ui-sm leading-relaxed">
      {ok === null ? (
        <span className="mt-1 size-3 shrink-0 rounded-full border border-border" />
      ) : ok ? (
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-foreground" />
      ) : (
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      )}
      <div className="min-w-0">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground">: {detail}</span>
      </div>
    </div>
  );
}

function shellQuotePath(path: string): string {
  return `"${path.replace(/(["\\])/g, "\\$1")}"`;
}

export function SetupGuide({
  binaryOk,
  binaryMessage,
  binaryPath,
  binarySource,
  binaryVersion,
  authOk,
  currentModel,
  checking,
  onRecheck,
  onOpenSettings,
  onClose,
}: SetupGuideProps) {
  const t = useT();
  const stepClass =
    "flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5";
  const status: BinaryStatus = {
    ok: binaryOk === true,
    path: binaryPath,
    source: binarySource,
    version: binaryVersion,
    message: binaryMessage,
  };
  const engineDetail =
    binaryOk === null
      ? t("setup.checking")
      : binaryOk
        ? describeBinaryStatus(status, t)
        : (sanitizeUserMessage(binaryMessage, t, "engine.notFound") ??
          t("setup.notFoundShort"));
  const authCommand = `${binaryPath ? shellQuotePath(binaryPath) : "opencode"} auth login`;

  return (
    <div className="mt-1.5 flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 px-2.5">
        <div className="min-w-0">
          <h2 className="fs-ui-lg font-semibold">{t("setup.title")}</h2>
          <p className="mt-0.5 fs-ui-sm leading-relaxed text-muted-foreground">
            {t("setup.intro")}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="icon-hit -mr-1 size-6 shrink-0 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-label={t("setup.closeAria")}
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="mt-1.5 min-h-0 flex-1 overflow-y-auto px-2.5 pb-1">
        <div className="space-y-2">
          <section className={stepClass}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background fs-ui-xs font-semibold">
              1
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="fs-ui font-medium">{t("setup.step1Title")}</p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("setup.engineHint")}
              </p>
              <div className="space-y-1 rounded-md border border-border/60 bg-background/60 px-2.5 py-2">
                <StatusRow
                  ok={binaryOk}
                  label={t("setup.engineLabel")}
                  detail={engineDetail}
                />
                {binaryOk && (
                  <StatusRow
                    ok={true}
                    label={t("setup.engineSourceLabel")}
                    detail={engineSourceLabel(binarySource, t)}
                  />
                )}
              </div>
            </div>
          </section>

          <section className={stepClass}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background fs-ui-xs font-semibold">
              2
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="fs-ui font-medium">{t("setup.step2Title")}</p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("setup.authIntro")}
              </p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("setup.authCommandLabel")}
              </p>
              <CommandRow command={authCommand} />
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("setup.authHint")}
              </p>
            </div>
          </section>

          <section className={stepClass}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background fs-ui-xs font-semibold">
              3
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="fs-ui font-medium">{t("setup.step3Title")}</p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                {t("setup.step3Hint")}
              </p>
              <div className="space-y-1 rounded-md border border-border/60 bg-background/60 px-2.5 py-2">
                <StatusRow
                  ok={authOk}
                  label={t("setup.authLabel")}
                  detail={
                    authOk === null
                      ? t("setup.checking")
                      : authOk
                        ? t("setup.authConnected")
                        : t("setup.authMissing")
                  }
                />
                <StatusRow
                  ok={currentModel !== null ? true : null}
                  label={t("setup.modelLabel")}
                  detail={currentModel ?? t("setup.modelDefault")}
                />
              </div>
            </div>
          </section>
        </div>
      </div>

      <div className="mt-1.5 flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-2.5 pt-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-6 px-1.5 fs-ui-sm text-muted-foreground hover:text-foreground"
          onClick={onClose}
        >
          {t("setup.continueWithout")}
        </Button>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 px-2 fs-ui"
            onClick={onOpenSettings}
          >
            <SettingsIcon className="size-3.5" />
            {t("common.settings")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 px-2.5 fs-ui"
            onClick={onRecheck}
            disabled={checking}
          >
            {checking && <Loader2 className="size-3.5 animate-spin" />}
            {t("setup.recheck")}
          </Button>
        </div>
      </div>
    </div>
  );
}
