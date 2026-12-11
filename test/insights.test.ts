import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { shouldOpenFocusConversation } from "../client/insights/focusConversation";
import { modelHealth } from "../client/insights/modelHealth";
import { requestFlagDescriptors, requestFlagText, requestFlagTone } from "../client/insights/requestFlags";
import type { InsightsTranslate } from "../client/insights/requestFlags";
import { requestCacheHit, requestTps } from "../client/insights/requestRows";
import { compactQuotaSummary, quotaPace, tightestQuotaPercent } from "../client/quota";
import type { AccountSummary, QuotaBucket, UsageTotals } from "../shared/contracts";
import { sampleModelTotals, sampleRequestRows } from "./fixtures/telemetry";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function bucket(overrides: Partial<QuotaBucket> = {}): QuotaBucket {
  return {
    id: "bucket",
    name: "5h",
    window: "5h",
    remainingFraction: 0.5,
    resetTime: new Date(NOW + 2 * HOUR).toISOString(),
    disabled: false,
    ...overrides,
  };
}

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    requests: 100,
    input: 1_000,
    cached: 1_000,
    output: 1_000,
    generationSeconds: 10,
    firstTokenSeconds: 20,
    cost: 1,
    pricedRequests: 100,
    thinking: 100,
    timedRequests: 100,
    compactions: 0,
    compactionOutput: 0,
    errors: 0,
    retries: 0,
    ...overrides,
  };
}

function loadLocale(name: "en" | "zh-CN"): unknown {
  return JSON.parse(fs.readFileSync(path.resolve("client/locales/insights", `${name}.json`), "utf8"));
}

function translator(resource: unknown) {
  return (key: string, options?: Record<string, unknown>) => {
    let node: unknown = resource;
    for (const part of key.split(".")) node = (node as Record<string, unknown>)[part];
    assert.equal(typeof node, "string", `missing locale key ${key}`);
    let text = node as string;
    for (const [name, value] of Object.entries(options ?? {})) text = text.replaceAll(`{{${name}}}`, String(value));
    return text;
  };
}

function localeKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key));
}

test("quotaPace: unknown window, missing values, disabled buckets and expired resets draw nothing", () => {
  assert.equal(quotaPace(null, NOW), null);
  assert.equal(quotaPace(bucket({ window: "hourly" }), NOW), null);
  assert.equal(quotaPace(bucket({ resetTime: null }), NOW), null);
  assert.equal(quotaPace(bucket({ remainingFraction: null }), NOW), null);
  assert.equal(quotaPace(bucket({ disabled: true }), NOW), null);
  assert.equal(quotaPace(bucket({ resetTime: new Date(NOW - 1).toISOString() }), NOW), null);
});

test("quotaPace: uniform pace and the 2% on-pace tolerance", () => {
  const half = quotaPace(bucket({ remainingFraction: 0.5, resetTime: new Date(NOW + 2.5 * HOUR).toISOString() }), NOW);
  assert.deepEqual(half, { timeLeft: 0.5, delta: 0, aheadPercent: 0, status: "on-pace", tone: "success" });

  // 5h window with 2h left: timeLeft = 0.4, so 0.38 is exactly 2% ahead and still on pace.
  const tolerance = quotaPace(bucket({ remainingFraction: 0.38 }), NOW);
  assert.equal(tolerance?.status, "on-pace");
  assert.equal(tolerance?.tone, "success");
  assert.equal(tolerance?.aheadPercent, 0);

  const ahead = quotaPace(bucket({ remainingFraction: 0.379 }), NOW);
  assert.equal(ahead?.status, "ahead");
  assert.equal(ahead?.aheadPercent, 2);
  assert.equal(ahead?.tone, "warning");
});

test("quotaPace: warning/danger boundary at 20% ahead", () => {
  const warning = quotaPace(bucket({ remainingFraction: 0.206 }), NOW);
  assert.equal(warning?.aheadPercent, 19);
  assert.equal(warning?.tone, "warning");

  const danger = quotaPace(bucket({ remainingFraction: 0.2 }), NOW);
  assert.equal(danger?.aheadPercent, 20);
  assert.equal(danger?.tone, "danger");

  const roundedUp = quotaPace(bucket({ remainingFraction: 0.205 }), NOW);
  assert.equal(roundedUp?.aheadPercent, 20);
  assert.equal(roundedUp?.tone, "danger");
});

test("quotaPace: window names are trimmed and lower-cased; time left is clamped", () => {
  const weekly = quotaPace(
    bucket({ window: " WEEKLY ", remainingFraction: 0.5, resetTime: new Date(NOW + 3.5 * DAY).toISOString() }),
    NOW,
  );
  assert.equal(weekly?.timeLeft, 0.5);
  assert.equal(weekly?.status, "on-pace");

  const daily = quotaPace(
    bucket({ window: "daily", remainingFraction: 0.25, resetTime: new Date(NOW + 6 * HOUR).toISOString() }),
    NOW,
  );
  assert.equal(daily?.timeLeft, 0.25);

  const monthly = quotaPace(
    bucket({ window: "monthly", remainingFraction: 0.8, resetTime: new Date(NOW + 6 * DAY).toISOString() }),
    NOW,
  );
  assert.equal(monthly?.timeLeft, 0.2);

  const clamped = quotaPace(bucket({ remainingFraction: 1, resetTime: new Date(NOW + 10 * HOUR).toISOString() }), NOW);
  assert.equal(clamped?.timeLeft, 1);
  assert.equal(clamped?.status, "on-pace");
});

test("model health: ratios use timed requests, non-compaction output and zero-safe denominators", () => {
  const health = modelHealth(sampleModelTotals);
  assert.equal(health.requests, 1_420);
  assert.equal(health.successRate, 1 - 31 / 1_420);
  assert.equal(health.retries, 41);
  assert.equal(health.firstTokenSeconds, 6_624 / 1_380);
  assert.equal(health.tps, (920_000 - 345_000) / (6_624 + 10_100));
  assert.equal(health.cacheHit, 15_200_000 / (3_100_000 + 15_200_000));
  assert.equal(health.state, "healthy");

  const empty = modelHealth(
    totals({
      requests: 0,
      input: 0,
      cached: 0,
      output: 0,
      generationSeconds: 0,
      firstTokenSeconds: 0,
      timedRequests: 0,
    }),
  );
  assert.equal(empty.successRate, null);
  assert.equal(empty.firstTokenSeconds, null);
  assert.equal(empty.tps, null);
  assert.equal(empty.cacheHit, null);
  assert.equal(empty.state, "low-sample");

  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 0, firstTokenSeconds: 0 })).firstTokenSeconds, null);
  assert.equal(modelHealth(totals({ generationSeconds: 0 })).tps, 50);
  assert.equal(modelHealth(totals({ output: 1_000, compactionOutput: 400, generationSeconds: 10 })).tps, 20);
});

test("model health: four states and their exact boundaries", () => {
  assert.equal(modelHealth(totals({ requests: 19, timedRequests: 19, errors: 19 })).state, "low-sample");
  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 20, errors: 1 })).state, "healthy");
  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 20, errors: 2 })).state, "errors");
  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 20, errors: 0, retries: 2 })).state, "healthy");
  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 20, errors: 0, retries: 3 })).state, "retries");
  assert.equal(modelHealth(totals({ requests: 20, timedRequests: 20, errors: 2, retries: 10 })).state, "errors");
});

test("speed: first token plus streaming time covers sub-second streaming", () => {
  const output = 11_333;
  const firstTokenSeconds = 61.8;
  const generationSeconds = 0.3;
  const expected = output / 62.1;

  const rowSpeed = requestTps({ output, firstTokenSeconds, generationSeconds });
  assert.ok(rowSpeed !== null && Math.abs(rowSpeed - expected) < 1e-9);

  const aggregate = modelHealth(
    totals({ requests: 20, timedRequests: 20, output, firstTokenSeconds, generationSeconds, compactionOutput: 0 }),
  );
  assert.ok(aggregate.tps !== null && Math.abs(aggregate.tps - expected) < 1e-9);

  // Streaming time alone can be 0 while first-token time still gives the call a speed.
  assert.equal(requestTps({ output: 10, firstTokenSeconds: 5, generationSeconds: 0 }), 2);
  assert.equal(modelHealth(totals({ output: 10, firstTokenSeconds: 5, generationSeconds: 0 })).tps, 2);

  // Only a zero total time has no speed.
  assert.equal(requestTps({ output: 10, firstTokenSeconds: 0, generationSeconds: 0 }), null);
  assert.equal(modelHealth(totals({ output: 10, firstTokenSeconds: 0, generationSeconds: 0 })).tps, null);

  // Aggregates subtract compaction output before dividing.
  assert.equal(
    modelHealth(totals({ output: 1_000, compactionOutput: 400, firstTokenSeconds: 20, generationSeconds: 10 })).tps,
    20,
  );
});

test("request rows: speed uses both timings; cache hit is zero-safe", () => {
  const row = sampleRequestRows[0]!;
  assert.equal(requestTps(row), row.output / (row.firstTokenSeconds! + row.generationSeconds!));
  assert.equal(requestTps({ output: 10, firstTokenSeconds: 5, generationSeconds: 0 }), 2);
  assert.equal(requestTps({ output: 10, firstTokenSeconds: 5, generationSeconds: null }), null);
  assert.equal(requestTps({ output: 10, firstTokenSeconds: null, generationSeconds: 5 }), null);
  assert.equal(requestCacheHit(row), row.cached / (row.input + row.cached));
  assert.equal(requestCacheHit({ input: 0, cached: 0 }), null);
  assert.equal(requestCacheHit({ input: 0, cached: 10 }), 1);
});

test("request flags: every fixture flag maps to its label and tone", () => {
  const translate = translator(loadLocale("en")) as unknown as InsightsTranslate;
  const descriptors = sampleRequestRows.flatMap((row) => requestFlagDescriptors(row));
  assert.deepEqual([...new Set(descriptors.map((descriptor) => descriptor.flag))].sort(), [
    "cache-drop",
    "compaction",
    "error",
    "model-changed",
    "retried",
  ]);
  assert.deepEqual(
    descriptors.map((descriptor) => requestFlagText(descriptor, translate)),
    ["Model switched", "Compaction", "Cache hit drop · 71s gap", "Retried ×2", "Error"],
  );
  assert.deepEqual(
    descriptors.map((descriptor) => requestFlagTone(descriptor.flag)),
    ["warning", "accent", "warning", "neutral", "danger"],
  );
  assert.equal(requestFlagText({ flag: "cache-drop", gapSeconds: null }, translate), "Cache hit drop");

  const zh = translator(loadLocale("zh-CN")) as unknown as InsightsTranslate;
  assert.equal(requestFlagText({ flag: "retried", retries: 2 }, zh), "重试 ×2");
  assert.equal(requestFlagText({ flag: "cache-drop", gapSeconds: 41.4 }, zh), "缓存命中下降 · 间隔 41 秒");
  assert.equal(requestFlagText({ flag: "model-changed" }, zh), "模型切换");
});

test("insights locales: en and zh-CN define the same keys", () => {
  const en = localeKeys(loadLocale("en"));
  const zh = localeKeys(loadLocale("zh-CN"));
  assert.ok(en.length > 0);
  assert.deepEqual(en.filter((key) => !zh.includes(key)), [], "keys only in en.json");
  assert.deepEqual(zh.filter((key) => !en.includes(key)), [], "keys only in zh-CN.json");
});

test("focus conversation: opens once per distinct non-empty id", () => {
  assert.equal(shouldOpenFocusConversation("a", null), true);
  assert.equal(shouldOpenFocusConversation("a", "a"), false);
  assert.equal(shouldOpenFocusConversation("", null), false);
  assert.equal(shouldOpenFocusConversation(null, null), false);
  assert.equal(shouldOpenFocusConversation(undefined, "a"), false);
  assert.equal(shouldOpenFocusConversation("b", "a"), true);
});

test("tightestQuotaPercent: the toolbar shows only the lowest enabled bucket of the model's pool", () => {
  const account = {
    status: "signed-in",
    quota: [
      {
        name: "Gemini",
        buckets: [
          bucket({ id: "g5", window: "5h", remainingFraction: 0.93 }),
          bucket({ id: "gw", name: "weekly", window: "weekly", remainingFraction: 0.34 }),
          bucket({ id: "gx", name: "daily", window: "daily", remainingFraction: 0.1, disabled: true }),
        ],
      },
      { name: "Claude and GPT", buckets: [bucket({ id: "c5", window: "5h", remainingFraction: 0.05 })] },
    ],
  } as unknown as AccountSummary;
  assert.equal(tightestQuotaPercent(account, "gemini-4-hydrogen", "en", NOW), "34%");
  assert.equal(tightestQuotaPercent(account, "claude-sonnet-5-5", "en", NOW), "5%");
  assert.equal(compactQuotaSummary(account, "gemini-4-hydrogen", "en"), "5H 93% / 7D 34%");
  assert.equal(tightestQuotaPercent({ ...account, status: "signed-out" } as AccountSummary, "gemini-4-hydrogen", "en"), null);
  assert.equal(tightestQuotaPercent({ ...account, quota: null } as AccountSummary, "gemini-4-hydrogen", "en"), null);
  // A bucket past its reset time counts as reset, like poolRemainingFraction and the quota meters.
  const now = NOW;
  const reset = {
    status: "signed-in",
    quota: [
      {
        name: "Gemini",
        buckets: [
          bucket({ id: "g5", window: "5h", remainingFraction: 0, resetTime: new Date(now - 60_000).toISOString() }),
          bucket({ id: "gw", name: "weekly", window: "weekly", remainingFraction: 0.72, resetTime: new Date(now + 3 * 86_400_000).toISOString() }),
        ],
      },
    ],
  } as unknown as AccountSummary;
  assert.equal(tightestQuotaPercent(reset, "gemini-4-hydrogen", "en", now), "72%");
});
