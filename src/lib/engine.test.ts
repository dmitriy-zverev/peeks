import { describe, expect, it } from "vitest";

import { describeBinaryStatus, engineSourceLabel } from "@/lib/engine";
import { translate } from "@/lib/i18n";

const ru = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  translate("ru", key, params);

describe("describeBinaryStatus", () => {
  it("names the bundled engine and its version", () => {
    expect(
      describeBinaryStatus(
        {
          ok: true,
          path: "/Applications/Snapcode.app/Contents/MacOS/opencode",
          source: "bundled",
          version: "2.7.0",
          message: null,
        },
        ru,
      ),
    ).toBe("Встроенный движок OpenCode 2.7.0");
  });

  it("distinguishes a custom binary override", () => {
    expect(
      describeBinaryStatus(
        {
          ok: true,
          path: "/custom/opencode",
          source: "override",
          version: "2.7.0",
          message: null,
        },
        ru,
      ),
    ).toBe("Свой бинарник: /custom/opencode · версия 2.7.0");
  });

  it("distinguishes a binary found in PATH", () => {
    expect(
      describeBinaryStatus(
        {
          ok: true,
          path: "/usr/local/bin/opencode",
          source: "path",
          version: "2.6.0",
          message: null,
        },
        ru,
      ),
    ).toBe("Найден в PATH: /usr/local/bin/opencode · версия 2.6.0");
  });

  it("falls back to the error message when the engine is missing", () => {
    expect(
      describeBinaryStatus(
        {
          ok: false,
          path: null,
          source: null,
          version: null,
          message: "opencode не найден в PATH",
        },
        ru,
      ),
    ).toBe("opencode не найден в PATH");
  });
});

describe("engineSourceLabel", () => {
  it("localizes each engine source", () => {
    expect(engineSourceLabel("bundled", ru)).toBe("встроенный");
    expect(engineSourceLabel("override", ru)).toBe("свой бинарник");
    expect(engineSourceLabel("path", ru)).toBe("из PATH");
    expect(engineSourceLabel(null, ru)).toBe("неизвестно");
  });
});
