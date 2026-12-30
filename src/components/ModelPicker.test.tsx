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
});
