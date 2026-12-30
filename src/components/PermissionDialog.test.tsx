import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PermissionDialog,
  PERMISSION_TIMEOUT_MS,
} from "@/components/PermissionDialog";
import { I18nProvider } from "@/lib/i18n";
import type { PermissionRequest } from "@/lib/opencode";

const baseRequest: PermissionRequest = {
  run_id: 1,
  request_id: "per_1",
  action: "shell",
  resources: ["rm -rf build"],
  message: null,
  target: "rm -rf build",
};

function renderDialog(
  request: PermissionRequest,
  onDecision = vi.fn(),
  lang: "ru" | "en" = "ru",
) {
  render(
    <I18nProvider lang={lang}>
      <PermissionDialog request={request} onDecision={onDecision} />
    </I18nProvider>,
  );
  return { onDecision };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PermissionDialog", () => {
  it("is an accessible modal alertdialog with labelled title, description and focused first button", () => {
    renderDialog(baseRequest);

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const titleId = dialog.getAttribute("aria-labelledby");
    const descriptionId = dialog.getAttribute("aria-describedby");
    expect(titleId).toBeTruthy();
    expect(descriptionId).toBeTruthy();
    expect(document.getElementById(titleId!)).toHaveTextContent(
      "Требуется подтверждение",
    );
    expect(document.getElementById(descriptionId!)).toHaveTextContent(
      "OpenCode хочет выполнить действие",
    );

    expect(screen.getByText("Выполнение команды")).toBeInTheDocument();
    expect(screen.getByText("rm -rf build")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Разрешить один раз" }),
    ).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Разрешить на сессию" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Запретить" }),
    ).toBeInTheDocument();
  });

  it("renders all resources and the reason message", () => {
    renderDialog({
      ...baseRequest,
      request_id: "per_2",
      action: "edit",
      resources: ["/tmp/a.txt", "/tmp/b.txt"],
      target: "/tmp/a.txt, /tmp/b.txt",
      message: "Изменить два файла",
    });

    expect(screen.getByText("Изменение файлов")).toBeInTheDocument();
    expect(screen.getByText("/tmp/a.txt")).toBeInTheDocument();
    expect(screen.getByText("/tmp/b.txt")).toBeInTheDocument();
    expect(screen.getByText("Изменить два файла")).toBeInTheDocument();
  });

  it("falls back to the target when resources are empty", () => {
    renderDialog({
      ...baseRequest,
      request_id: "per_3",
      resources: [],
      target: "/etc/hosts",
    });

    expect(screen.getByText("/etc/hosts")).toBeInTheDocument();
  });

  it.each([
    ["Разрешить один раз", "once"],
    ["Разрешить на сессию", "always"],
    ["Запретить", "reject"],
  ] as const)("reports decision for %s", (label, decision) => {
    const { onDecision } = renderDialog(baseRequest);

    fireEvent.click(screen.getByRole("button", { name: label }));

    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith(decision);
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(onDecision).toHaveBeenCalledTimes(1);
  });

  it("auto-denies with reject after the timeout", () => {
    vi.useFakeTimers();
    const { onDecision } = renderDialog(baseRequest);

    act(() => {
      vi.advanceTimersByTime(PERMISSION_TIMEOUT_MS - 1);
    });
    expect(onDecision).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith("reject");
    expect(screen.getByRole("button", { name: "Запретить" })).toBeDisabled();
  });

  it("clears the timeout on unmount and after a decision", () => {
    vi.useFakeTimers();
    const { onDecision } = renderDialog(baseRequest);
    fireEvent.click(screen.getByRole("button", { name: "Разрешить один раз" }));
    expect(onDecision).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(PERMISSION_TIMEOUT_MS + 1000);
    });
    expect(onDecision).toHaveBeenCalledTimes(1);
  });

  it("does not fire the timeout after unmount", () => {
    vi.useFakeTimers();
    const onDecision = vi.fn();
    const { unmount } = render(
      <I18nProvider lang="ru">
        <PermissionDialog request={baseRequest} onDecision={onDecision} />
      </I18nProvider>,
    );
    unmount();

    act(() => {
      vi.advanceTimersByTime(PERMISSION_TIMEOUT_MS + 1000);
    });
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("Escape denies the request", () => {
    const { onDecision } = renderDialog(baseRequest);

    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });

    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith("reject");
  });

  it("renders English copy", () => {
    renderDialog(baseRequest, vi.fn(), "en");
    expect(screen.getByText("Confirmation required")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Allow for session" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
  });
});
