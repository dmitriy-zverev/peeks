import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

vi.mock("@tauri-apps/plugin-global-shortcut", () => ({
  unregisterAll: vi.fn().mockResolvedValue(undefined),
}));

import { SettingsDialog } from "@/components/SettingsDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/lib/i18n";
import type { BinaryStatus } from "@/lib/opencode";
import { DEFAULT_SETTINGS, type Settings } from "@/lib/settings";

const bundledStatus: BinaryStatus = {
  ok: true,
  path: "/Applications/Snapcode.app/Contents/MacOS/opencode",
  source: "bundled",
  version: "2.7.0",
  message: null,
};

const overrideStatus: BinaryStatus = {
  ok: true,
  path: "/custom/opencode",
  source: "override",
  version: "2.7.0",
  message: null,
};

function renderDialog(
  overrides: Partial<Settings>,
  onCheckBinary: (path: string) => Promise<BinaryStatus | null>,
  onSave = vi.fn().mockResolvedValue(null),
) {
  const settings: Settings = { ...DEFAULT_SETTINGS, language: "ru", ...overrides };
  render(
    <I18nProvider lang="ru">
      <TooltipProvider delayDuration={0}>
        <SettingsDialog
          open={true}
          onOpenChange={vi.fn()}
          settings={settings}
          onSave={onSave}
          onCheckBinary={onCheckBinary}
          onPickDirectory={vi.fn().mockResolvedValue(null)}
          onOpenGuide={vi.fn()}
          shortcutError={null}
          currentModel={null}
        />
      </TooltipProvider>
    </I18nProvider>,
  );
  return { onSave };
}

describe("SettingsDialog engine status", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_autostart") return false;
      if (command === "list_font_families") return [];
      return null;
    });
  });

  it("shows the bundled engine version and source", async () => {
    renderDialog({}, vi.fn().mockResolvedValue(bundledStatus));

    expect(await screen.findByText("Встроенный движок OpenCode 2.7.0")).toBeInTheDocument();
  });

  it("shows a custom binary override source and path", async () => {
    renderDialog(
      { opencodePath: "/custom/opencode" },
      vi.fn().mockResolvedValue(overrideStatus),
    );

    expect(
      await screen.findByText("Свой бинарник: /custom/opencode · версия 2.7.0"),
    ).toBeInTheDocument();
  });

  it("resets a custom binary override back to the bundled engine", async () => {
    const onCheckBinary = vi.fn().mockResolvedValue(overrideStatus);
    const { onSave } = renderDialog({ opencodePath: "/custom/opencode" }, onCheckBinary);

    const input = (await screen.findByLabelText("Движок OpenCode")) as HTMLInputElement;
    expect(input.value).toBe("/custom/opencode");

    fireEvent.click(screen.getByRole("button", { name: "Сбросить на встроенный" }));

    expect(input.value).toBe("");
    await waitFor(() => expect(onCheckBinary).toHaveBeenLastCalledWith(""));

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ opencodePath: "" }),
      ),
    );
  });
});

describe("SettingsDialog update channel", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_autostart") return false;
      if (command === "list_font_families") return [];
      return null;
    });
  });

  it("defaults to stable, switches to beta and saves the channel", async () => {
    const { onSave } = renderDialog({}, vi.fn().mockResolvedValue(bundledStatus));

    const group = await screen.findByRole("radiogroup", {
      name: "Канал обновлений",
    });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Стабильный" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    const beta = screen.getByRole("radio", { name: "Бета" });
    fireEvent.click(beta);
    expect(beta).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ updateChannel: "beta" }),
      ),
    );
  });

  it("checks for updates on the selected beta channel", async () => {
    renderDialog({}, vi.fn().mockResolvedValue(bundledStatus));

    fireEvent.click(await screen.findByRole("radio", { name: "Бета" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Проверить обновления" }),
    );

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("check_update", {
        channel: "beta",
      }),
    );
  });

  it("shows app version and bundled engine version", async () => {
    renderDialog({}, vi.fn().mockResolvedValue(bundledStatus));

    expect(
      await screen.findByText(`Версия ${__APP_VERSION__}`),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Движок 2.7.0" }),
    ).toBeInTheDocument();
  });

  it("keeps font controls on one row without +/- and changes size via selector", async () => {
    const { onSave } = renderDialog({}, vi.fn().mockResolvedValue(bundledStatus));

    const sizeButton = await screen.findByRole("combobox", {
      name: "Размер шрифта",
    });
    expect(sizeButton).toHaveTextContent("14");
    expect(
      screen.queryByRole("button", { name: "Увеличить размер шрифта" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Уменьшить размер шрифта" }),
    ).not.toBeInTheDocument();

    fireEvent.click(sizeButton);
    fireEvent.click(await screen.findByRole("option", { name: "16 px" }));
    expect(sizeButton).toHaveTextContent("16");

    fireEvent.click(sizeButton);
    const input = await screen.findByRole("spinbutton", {
      name: "Размер шрифта в пикселях",
    });
    fireEvent.change(input, { target: { value: "18" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sizeButton).toHaveTextContent("18");

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ fontSize: 18 }),
      ),
    );
  });
});
