import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SetupGuide } from "@/components/SetupGuide";
import { I18nProvider } from "@/lib/i18n";

describe("SetupGuide", () => {
  it("shows the bundled engine without install or PATH instructions", () => {
    const { container } = render(
      <I18nProvider lang="ru">
        <SetupGuide
          binaryOk={true}
          binaryMessage={null}
          binaryPath="/Applications/Snapcode.app/Contents/MacOS/opencode"
          binarySource="bundled"
          binaryVersion="2.7.0"
          authOk={false}
          currentModel={null}
          checking={false}
          onRecheck={vi.fn()}
          onOpenSettings={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByText(/Встроенный движок OpenCode 2\.7\.0/),
    ).toBeInTheDocument();
    expect(screen.getByText("Источник")).toBeInTheDocument();
    expect(screen.getByText(": встроенный")).toBeInTheDocument();
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/brew install/i);
    expect(text).not.toMatch(/opencode\.ai\/install/i);
    expect(text).not.toMatch(/Homebrew/i);
  });
});
