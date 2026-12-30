import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelPicker } from "@/components/ModelPicker";
import { I18nProvider } from "@/lib/i18n";

const models = [
  { id: "opencode/big-pickle", provider: "opencode", model: "big-pickle" },
  {
    id: "opencode/deepseek-v4.1-flash-free",
    provider: "opencode",
    model: "deepseek-v4.1-flash-free",
  },
  {
    id: "deepseek/deepseek-flash",
    provider: "deepseek",
    model: "deepseek-flash",
  },
  {
    id: "openrouter/google/gemma-4-31b-it:free",
    provider: "openrouter",
    model: "google/gemma-4-31b-it:free",
  },
];

describe("ModelPicker free badges", () => {
  it("shows a free badge only on free models", () => {
    render(
      <I18nProvider lang="ru">
        <ModelPicker
          open={true}
          onOpenChange={vi.fn()}
          value=""
          currentModel={null}
          models={models}
          connectedProviders={["opencode"]}
          loading={false}
          error={null}
          onSelect={vi.fn()}
          onRetry={vi.fn()}
        />
      </I18nProvider>,
    );

    const badges = screen.getAllByText("Бесплатно");
    expect(badges).toHaveLength(2);
  });

  it("marks connected provider groups", () => {
    render(
      <I18nProvider lang="ru">
        <ModelPicker
          open={true}
          onOpenChange={vi.fn()}
          value=""
          currentModel={null}
          models={models}
          connectedProviders={["opencode"]}
          loading={false}
          error={null}
          onSelect={vi.fn()}
          onRetry={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.getAllByText("Подключено")).toHaveLength(1);
    expect(screen.getByText("DeepSeek")).toBeInTheDocument();
  });

  it("hides technical errors behind a friendly message", () => {
    render(
      <I18nProvider lang="ru">
        <ModelPicker
          open={true}
          onOpenChange={vi.fn()}
          value=""
          currentModel={null}
          models={[]}
          connectedProviders={[]}
          loading={false}
          error={
            'ClientError: UnexpectedStatus: 500 at <anonymous> (/$bunfs/root/chunk-brfcqj3a.js:2:1215) at cli.models'
          }
          onSelect={vi.fn()}
          onRetry={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByText("Не удалось загрузить модели. Попробуйте ещё раз."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/ClientError|UnexpectedStatus|bunfs/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Повторить" })).toBeInTheDocument();
  });
});
