import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Settings as SettingsIcon,
  X,
} from "lucide-react";

import { CopyButton } from "@/components/CopyButton";
import { Button } from "@/components/ui/button";

interface SetupGuideProps {
  binaryOk: boolean | null;
  binaryMessage: string | null;
  binaryPath: string | null;
  authOk: boolean | null;
  currentModel: string | null;
  checking: boolean;
  onRecheck: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

function CommandRow({ command }: { command: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-code-background px-2.5 py-1.5 text-code-foreground">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono fs-code">
        {command}
      </code>
      <CopyButton
        text={command}
        label="Скопировать команду"
        copiedLabel="Скопировано"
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
        <span className="text-muted-foreground"> — {detail}</span>
      </div>
    </div>
  );
}

export function SetupGuide({
  binaryOk,
  binaryMessage,
  binaryPath,
  authOk,
  currentModel,
  checking,
  onRecheck,
  onOpenSettings,
  onClose,
}: SetupGuideProps) {
  const stepClass =
    "flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5";

  return (
    <div className="mt-1.5 flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start justify-between gap-2 px-2.5">
        <div className="min-w-0">
          <h2 className="fs-ui-lg font-semibold">Настройка OpenCode</h2>
          <p className="mt-0.5 fs-ui-sm leading-relaxed text-muted-foreground">
            Snapcode работает поверх локального OpenCode. Это разовая настройка
            в терминале — потом всё будет работать из окна по хоткею.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-mr-1 size-6 shrink-0 rounded-md text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-label="Закрыть гайд"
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
              <p className="fs-ui font-medium">Установите OpenCode CLI</p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                Через Homebrew:
              </p>
              <CommandRow command="brew install opencode" />
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                или установочным скриптом:
              </p>
              <CommandRow command="curl -fsSL https://opencode.ai/install | bash" />
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                Проверить установку: <code>opencode --version</code>. Если
                бинарник лежит не в PATH, укажите путь к нему в настройках.
              </p>
            </div>
          </section>

          <section className={stepClass}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background fs-ui-xs font-semibold">
              2
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="fs-ui font-medium">
                Подключите провайдера и модель
              </p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                Авторизуйтесь в OpenCode — токен сохранится локально:
              </p>
              <CommandRow command="opencode auth login" />
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                Выберите провайдера или подписку OpenCode и следуйте
                подсказкам. Проверить, что доступ есть:{" "}
                <code>opencode auth list</code>. Локальные модели и
                нестандартные провайдеры настраиваются в{" "}
                <code>~/.config/opencode/opencode.json</code>.
              </p>
            </div>
          </section>

          <section className={stepClass}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-border bg-background fs-ui-xs font-semibold">
              3
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="fs-ui font-medium">Проверьте в Snapcode</p>
              <p className="fs-ui-sm leading-relaxed text-muted-foreground">
                Нажмите «Проверить снова». Если всё готово, гайд закроется и
                можно отправлять первый запрос. Команды <code>/</code> и
                скиллы <code>@</code> подхватятся автоматически.
              </p>
              <div className="space-y-1 rounded-md border border-border/60 bg-background/60 px-2.5 py-2">
                <StatusRow
                  ok={binaryOk}
                  label="Бинарник opencode"
                  detail={
                    binaryOk === null
                      ? "проверяем…"
                      : binaryOk
                        ? (binaryPath ?? "найден")
                        : (binaryMessage ?? "не найден")
                  }
                />
                <StatusRow
                  ok={authOk}
                  label="Авторизация"
                  detail={
                    authOk === null
                      ? "проверяем…"
                      : authOk
                        ? "подключена"
                        : "не найдена — выполните opencode auth login"
                  }
                />
                <StatusRow
                  ok={currentModel !== null ? true : null}
                  label="Текущая модель"
                  detail={currentModel ?? "используется модель OpenCode по умолчанию"}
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
          Продолжить без настройки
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
            Настройки
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 px-2.5 fs-ui"
            onClick={onRecheck}
            disabled={checking}
          >
            {checking && <Loader2 className="size-3.5 animate-spin" />}
            Проверить снова
          </Button>
        </div>
      </div>
    </div>
  );
}
