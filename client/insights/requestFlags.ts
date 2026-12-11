import type { useTranslation } from "@getpaseo/plugin/client";
import type { ConversationRequestRow } from "../../shared/contracts";
import type en from "../locales/insights/en.json";
import type { Tone } from "../theme";

type InsightsResource = typeof en;
type TranslationHook = typeof useTranslation<InsightsResource>;
export type InsightsTranslate = ReturnType<TranslationHook>["t"];

export type RequestFlagDescriptor =
  | { flag: "compaction" }
  | { flag: "error" }
  | { flag: "retried"; retries: number }
  | { flag: "cache-drop"; gapSeconds: number | null }
  | { flag: "model-changed" };

/** One render descriptor per row flag, in REQUEST_FLAGS order, carrying the values its label needs. */
export function requestFlagDescriptors(
  row: Pick<ConversationRequestRow, "flags" | "retries" | "gapSeconds">,
): RequestFlagDescriptor[] {
  return row.flags.map((flag) => {
    switch (flag) {
      case "retried":
        return { flag, retries: row.retries };
      case "cache-drop":
        return { flag, gapSeconds: row.gapSeconds };
      default:
        return { flag };
    }
  });
}

export function requestFlagTone(flag: RequestFlagDescriptor["flag"]): Tone {
  switch (flag) {
    case "compaction":
      return "accent";
    case "error":
      return "danger";
    case "retried":
      return "neutral";
    case "cache-drop":
    case "model-changed":
      return "warning";
  }
}

export function requestFlagText(descriptor: RequestFlagDescriptor, t: InsightsTranslate): string {
  switch (descriptor.flag) {
    case "compaction":
      return t("request.flag.compaction");
    case "error":
      return t("request.flag.error");
    case "retried":
      return t("request.flag.retried", { count: descriptor.retries });
    case "cache-drop":
      return descriptor.gapSeconds === null
        ? t("request.flag.cacheDrop")
        : t("request.flag.cacheDropGap", { seconds: Math.round(descriptor.gapSeconds) });
    case "model-changed":
      return t("request.flag.modelChanged");
  }
}
