import { describe, expect, it } from "vitest";

import { isFreeModel } from "@/lib/models";

describe("isFreeModel", () => {
  it("detects opencode/opencode-go -free models", () => {
    expect(isFreeModel("opencode/deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeModel("opencode-go/iceman-contributor-free")).toBe(true);
  });

  it("detects OpenRouter :free models", () => {
    expect(isFreeModel("openrouter/google/gemma-4-31b-it:free")).toBe(true);
    expect(isFreeModel("openrouter/openrouter/free")).toBe(true);
  });

  it("does not flag paid models", () => {
    expect(isFreeModel("opencode/big-pickle")).toBe(false);
    expect(isFreeModel("anthropic/claude-sonnet-5-5")).toBe(false);
    expect(isFreeModel("")).toBe(false);
  });
});
