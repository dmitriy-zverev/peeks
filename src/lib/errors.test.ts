import { describe, expect, it, vi } from "vitest";

import {
  friendlyErrorMessage,
  isTechnicalErrorMessage,
  rawErrorMessage,
  sanitizeUserMessage,
} from "@/lib/errors";
import { translate, type Translate } from "@/lib/i18n";

const t: Translate = (key, params) => translate("ru", key, params);

describe("error sanitization", () => {
  it("detects stack traces and internal API errors", () => {
    expect(
      isTechnicalErrorMessage(
        'ClientError: UnexpectedStatus: 500 at <anonymous> (/$bunfs/root/chunk-brfcqj3a.js:2:1215) at cli.models',
      ),
    ).toBe(true);
    expect(isTechnicalErrorMessage("opencode не найден в PATH")).toBe(false);
  });

  it("replaces technical errors with a localized fallback", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      friendlyErrorMessage(
        new Error("TypeError: bun:ffi requires the JIT\n at dlopen"),
        t,
        "model.loadError",
      ),
    ).toBe("Не удалось загрузить модели. Попробуйте ещё раз.");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("keeps short human-readable messages", () => {
    expect(friendlyErrorMessage("opencode не найден в PATH", t)).toBe(
      "opencode не найден в PATH",
    );
    expect(sanitizeUserMessage('{"status":500}', t, "app.chatError")).toBe(
      "Не удалось выполнить запрос. Попробуйте ещё раз.",
    );
    expect(rawErrorMessage(new Error("boom"))).toBe("boom");
  });
});
