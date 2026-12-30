import { sanitizeUserMessage } from "@/lib/errors";
import type { Translate } from "@/lib/i18n";
import type { BinaryStatus, EngineSource } from "@/lib/opencode";

const SOURCE_KEYS = {
  bundled: "engine.sourceBundled",
  override: "engine.sourceOverride",
  path: "engine.sourcePath",
} as const;

export function engineSourceLabel(
  source: EngineSource | null,
  t: Translate,
): string {
  if (source && source in SOURCE_KEYS) {
    return t(SOURCE_KEYS[source]);
  }
  return t("engine.sourceUnknown");
}

export function describeBinaryStatus(
  status: BinaryStatus,
  t: Translate,
): string {
  if (!status.ok) {
    return (
      sanitizeUserMessage(status.message, t, "engine.notFound") ??
      t("engine.notFound")
    );
  }
  const path = status.path ?? "";
  const version = status.version ?? t("engine.versionUnknown");
  if (status.source === "bundled") {
    return t("engine.foundBundled", { version });
  }
  if (status.source === "override") {
    return t("engine.foundOverride", { path, version });
  }
  if (status.source === "path") {
    return t("engine.foundPath", { path, version });
  }
  return t("engine.foundGeneric", { path, version });
}
