import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, sanitizeSettings } from "@/lib/settings";

describe("sanitizeSettings updateChannel", () => {
  it("defaults to stable when missing", () => {
    expect(DEFAULT_SETTINGS.updateChannel).toBe("stable");
    expect(sanitizeSettings({}).updateChannel).toBe("stable");
  });

  it("keeps a saved beta channel", () => {
    expect(sanitizeSettings({ updateChannel: "beta" }).updateChannel).toBe(
      "beta",
    );
  });

  it("falls back to stable for unknown values", () => {
    expect(sanitizeSettings({ updateChannel: "nightly" }).updateChannel).toBe(
      "stable",
    );
    expect(sanitizeSettings({ updateChannel: 1 }).updateChannel).toBe(
      "stable",
    );
  });
});
