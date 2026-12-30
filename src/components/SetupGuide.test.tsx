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

  it("shows a quoted resolved binary path for auth login and no global config hint", () => {
    const { container } = render(
      <I18nProvider lang="ru">
        <SetupGuide
          binaryOk={true}
          binaryMessage={null}
          binaryPath="/Applications/My App/opencode"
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
      screen.getByText('"/Applications/My App/opencode" auth login'),
    ).toBeInTheDocument();
    const text = container.textContent ?? "";
    expect(text).not.toContain("настраиваются в ~/.config/opencode");
    expect(text).toContain("Snapcode управляет профилем движка");
  });

  it("falls back to plain opencode auth login when no binary path is resolved", () => {
    render(
      <I18nProvider lang="en">
        <SetupGuide
          binaryOk={false}
          binaryMessage="not found"
          binaryPath={null}
          binarySource={null}
          binaryVersion={null}
          authOk={false}
          currentModel={null}
          checking={false}
          onRecheck={vi.fn()}
          onOpenSettings={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("opencode auth login")).toBeInTheDocument();
  });
});
