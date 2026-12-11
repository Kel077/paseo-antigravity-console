import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/insights/en.json";
import zhCN from "./locales/insights/zh-CN.json";

/** Copy for v0.7 console insights (quota pace, request flags, model health). Owned by its own locale files. */
export const insightsMessages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
