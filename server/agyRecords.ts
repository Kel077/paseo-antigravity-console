import type { DatabaseSync } from "node:sqlite";
import {
  MAX_RECENT_CALLS,
  type AgentTelemetry,
  type CallSample,
  type ContextCategory,
  type ContextUsage,
  type LastCall,
  type SessionUsage,
} from "../shared/contracts";
import {
  estimateRequestCost,
  resolveEffectiveRates,
  resolvePricingKey,
  type ModelRates,
} from "../shared/pricing";
import { decode, int, message, seconds, text, type Fields } from "./protobuf";

/**
 * Shared decoder and aggregator for agy's conversation SQLite records (`gen_metadata` and `steps`).
 * Both `server/context.ts` and `server/stats.ts` read from this module so token counts, compaction
 * attribution, timing, context limits, and error/retry counts stay identical across every RPC.
 */

export const STEP_TYPE_CHECKPOINT = 23;
export const STEP_TYPE_GENERIC = 132;
const CHECKPOINT_DONE_WITH_COMPACTION_STATUS = 5;
const TRAILING_STEP_RECHECK_WINDOW = 8;
const MAX_SQL_IN_PARAMS = 200;

export interface ParsedGeneration {
  idx: number;
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  firstTokenSeconds: number;
  generationSeconds: number;
  retries: number;
  error: boolean;
  window: number | null;
  compactionCeiling: number | null;
  categories: ContextCategory[] | null;
}

export interface CheckpointStepRecord {
  stepIdx: number;
  createdAtMs: number | null;
  isCompaction: boolean;
  requestId: string | null;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  hasUsage: boolean;
}

export interface ToolStepRecord {
  stepIdx: number;
  durationSeconds: number | null;
}

export interface StepRecordsCache {
  lastStepIdx: number;
  stepCount: number;
  started: Map<string, number>;
  checkpoints: Map<number, CheckpointStepRecord>;
  toolSteps: Map<number, ToolStepRecord>;
  unfinishedToolIdxs: Set<number>;
  pendingCheckpointIdxs: Set<number>;
  hasStepTypeCol: boolean | null;
}

export interface ResolvedConversationCall {
  kind: "call" | "compaction";
  at: number;
  orderIndex: number;
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  priceable: boolean;
  input: number;
  cached: number;
  output: number;
  thinking: number;
  firstTokenSeconds: number;
  generationSeconds: number;
  retries: number;
  error: boolean;
  isCompaction: boolean;
}

function parseContextCategories(ctxMeta: Fields | null): ContextCategory[] | null {
  const wrapper = message(ctxMeta, [3]);
  const rawCats = wrapper?.get(1);
  if (!rawCats?.length) return null;
  const categories: ContextCategory[] = [];
  for (const entry of rawCats) {
    if (!(entry instanceof Uint8Array)) continue;
    const cat = decode(entry);
    if (!cat) continue;
    const label = text(cat, 1)?.trim();
    if (!label) continue;
    const tokens = Math.max(0, int(cat, 4));
    const children: ContextCategory["children"] = [];
    for (const childBytes of cat.get(5) ?? []) {
      if (!(childBytes instanceof Uint8Array)) continue;
      const child = decode(childBytes);
      if (!child) continue;
      const childLabel = text(child, 1)?.trim();
      if (!childLabel) continue;
      children.push({ label: childLabel, tokens: Math.max(0, int(child, 3)) });
    }
    categories.push({ label, tokens, children });
  }
  if (categories.length === 0) return null;
  categories.sort((a, b) => b.tokens - a.tokens);
  return categories;
}

/** Decodes a single `gen_metadata.data` protobuf row; returns null if unreadable or empty without error. */
export function parseGenerationRecord(
  idx: number,
  data: Uint8Array,
  options: { includeCategories?: boolean } = {},
): ParsedGeneration | null {
  const root = decode(data);
  if (!root) return null;
  const request = message(root, [1]);
  if (!request) return null;
  const usage = message(request, [4]);
  const errorText = text(root, 5)?.trim() ?? "";
  const error = errorText.length > 0;
  if (!usage && !error) return null;
  const input = Math.max(0, int(usage, 2));
  const output = Math.max(0, int(usage, 3));
  const cached = Math.max(0, int(usage, 5));
  if (input + output + cached === 0 && !error) return null;
  const thinking = Math.max(0, int(usage, 9));
  const responseId = text(usage, 7)?.trim() || null;
  const modelId = text(request, 19)?.trim() || text(message(root, [3]), 28)?.trim() || null;
  const rawLabel =
    text(request, 21) ?? text(message(root, [3]), 28) ?? text(request, 19) ?? "Unknown model";
  const label = rawLabel.trim() || "Unknown model";
  const window = int(message(root, [3, 13, 2]), 22) || null;
  const ctxMeta = message(request, [9, 10]);
  const compactionCeiling = int(ctxMeta, 4) || null;
  return {
    idx,
    responseId,
    modelId,
    label,
    pricingKey: resolvePricingKey(modelId, label),
    input,
    cached,
    output,
    thinking,
    firstTokenSeconds: Math.max(0, seconds(message(request, [11]))),
    generationSeconds: Math.max(0, seconds(message(request, [12]))),
    retries: Math.max(0, Math.trunc(int(request, 14))),
    error,
    window,
    compactionCeiling,
    categories: options.includeCategories ? parseContextCategories(ctxMeta) : null,
  };
}

export function emptyStepRecordsCache(): StepRecordsCache {
  return {
    lastStepIdx: -1,
    stepCount: 0,
    started: new Map(),
    checkpoints: new Map(),
    toolSteps: new Map(),
    unfinishedToolIdxs: new Set(),
    pendingCheckpointIdxs: new Set(),
    hasStepTypeCol: null,
  };
}

interface RawStepRow {
  idx?: unknown;
  step_type?: unknown;
  status?: unknown;
  metadata?: unknown;
  step_payload?: unknown;
}

function sameCheckpoint(a: CheckpointStepRecord | undefined, b: CheckpointStepRecord): boolean {
  return (
    a !== undefined &&
    a.createdAtMs === b.createdAtMs &&
    a.isCompaction === b.isCompaction &&
    a.requestId === b.requestId &&
    a.input === b.input &&
    a.cached === b.cached &&
    a.output === b.output &&
    a.thinking === b.thinking &&
    a.hasUsage === b.hasUsage
  );
}

function processStepRow(
  row: RawStepRow,
  cache: StepRecordsCache,
  changedIds: Set<string>,
): { checkpointChanged: boolean; toolChanged: boolean } {
  let checkpointChanged = false;
  let toolChanged = false;
  const idx = typeof row.idx === "number" ? row.idx : -1;
  if (idx < 0) return { checkpointChanged, toolChanged };
  const metaBytes = row.metadata instanceof Uint8Array ? row.metadata : null;
  const meta = metaBytes ? decode(new Uint8Array(metaBytes)) : null;
  const createdSec = seconds(message(meta, [1]));
  const createdAtMs = createdSec > 0 ? createdSec * 1000 : null;
  const meta9 = message(meta, [9]);
  const stepReqId = text(meta9, 7)?.trim() || text(meta9, 11)?.trim() || null;

  if (stepReqId && createdAtMs !== null && cache.started.get(stepReqId) !== createdAtMs) {
    cache.started.set(stepReqId, createdAtMs);
    changedIds.add(stepReqId);
  }

  const stepType = typeof row.step_type === "number" ? row.step_type : 0;
  if (stepType === STEP_TYPE_CHECKPOINT) {
    const status = typeof row.status === "number" ? row.status : 0;
    const payloadBytes = row.step_payload instanceof Uint8Array ? row.step_payload : null;
    const payload = payloadBytes ? decode(new Uint8Array(payloadBytes)) : null;
    const summary = text(message(payload, [30]), 5)?.trim() ?? "";
    const isCompaction = summary.length > 0 || status === CHECKPOINT_DONE_WITH_COMPACTION_STATUS;
    const input = Math.max(0, int(meta9, 2));
    const output = Math.max(0, int(meta9, 3));
    const cached = Math.max(0, int(meta9, 5));
    const thinking = Math.max(0, int(meta9, 9));
    const hasUsage = input + output + cached > 0;
    const record: CheckpointStepRecord = {
      stepIdx: idx,
      createdAtMs,
      isCompaction,
      requestId: stepReqId,
      input,
      cached,
      output,
      thinking,
      hasUsage,
    };
    const prev = cache.checkpoints.get(idx);
    if (!sameCheckpoint(prev, record)) {
      cache.checkpoints.set(idx, record);
      checkpointChanged = true;
    }
    if (!isCompaction || !hasUsage) cache.pendingCheckpointIdxs.add(idx);
    else cache.pendingCheckpointIdxs.delete(idx);
  } else if (stepType === STEP_TYPE_GENERIC) {
    const endedSec = seconds(message(meta, [8])) || seconds(message(meta, [7]));
    const durationSeconds = createdSec > 0 && endedSec > 0 ? Math.max(0, endedSec - createdSec) : null;
    const prev = cache.toolSteps.get(idx);
    if (!prev || prev.durationSeconds !== durationSeconds) {
      cache.toolSteps.set(idx, { stepIdx: idx, durationSeconds });
      toolChanged = true;
    }
    if (durationSeconds === null) cache.unfinishedToolIdxs.add(idx);
    else cache.unfinishedToolIdxs.delete(idx);
  }

  return { checkpointChanged, toolChanged };
}

/**
 * Incrementally reads `steps` (timestamps, CHECKPOINT compaction calls, and GENERIC tool durations)
 * by primary key `idx`, falling back to a full scan on truncation and inspecting any pending in-place updates.
 */
export function readStepRecordsIncremental(
  db: DatabaseSync,
  previous?: StepRecordsCache,
): {
  cache: StepRecordsCache;
  rebuilt: boolean;
  changedIds: Set<string>;
  checkpointsChanged: boolean;
  toolsChanged: boolean;
} {
  const changedIds = new Set<string>();
  const colRows = db.prepare("PRAGMA table_info(steps)").all() as Array<{ name?: unknown }>;
  const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
  if (!cols.has("metadata")) {
    return {
      cache: emptyStepRecordsCache(),
      rebuilt: false,
      changedIds,
      checkpointsChanged: false,
      toolsChanged: false,
    };
  }
  const hasStepType = cols.has("step_type");
  const hasStatus = cols.has("status");
  const hasPayload = cols.has("step_payload");
  const selectCols = ["idx", "metadata"];
  if (hasStepType) selectCols.push("step_type");
  if (hasStatus) selectCols.push("status");
  if (hasPayload) {
    selectCols.push(
      hasStepType
        ? `CASE WHEN step_type = ${STEP_TYPE_CHECKPOINT} THEN step_payload ELSE NULL END AS step_payload`
        : "step_payload",
    );
  }
  const selectSql = `SELECT ${selectCols.join(", ")} FROM steps`;

  const summary = db
    .prepare("SELECT COUNT(*) AS count, MAX(idx) AS maxIdx FROM steps")
    .get() as { count?: number | null; maxIdx?: number | null } | undefined;
  const stepCount = typeof summary?.count === "number" ? summary.count : 0;
  const maxIdx = typeof summary?.maxIdx === "number" ? summary.maxIdx : -1;

  const canIncrement =
    Boolean(previous) &&
    previous!.hasStepTypeCol === hasStepType &&
    maxIdx >= previous!.lastStepIdx &&
    stepCount >= previous!.stepCount;

  if (canIncrement && previous) {
    const fromIdx = Math.max(-1, previous.lastStepIdx - TRAILING_STEP_RECHECK_WINDOW);
    const pendingIdxs = [...previous.unfinishedToolIdxs, ...previous.pendingCheckpointIdxs].filter(
      (idx) => idx <= fromIdx,
    );
    let rows: RawStepRow[];
    if (pendingIdxs.length === 0) {
      rows = db.prepare(`${selectSql} WHERE idx > ? ORDER BY idx`).all(fromIdx) as RawStepRow[];
    } else if (pendingIdxs.length <= MAX_SQL_IN_PARAMS) {
      const placeholders = pendingIdxs.map(() => "?").join(", ");
      rows = db
        .prepare(`${selectSql} WHERE idx > ? OR idx IN (${placeholders}) ORDER BY idx`)
        .all(fromIdx, ...pendingIdxs) as RawStepRow[];
    } else {
      const minPending = Math.min(...pendingIdxs);
      rows = db.prepare(`${selectSql} WHERE idx >= ? ORDER BY idx`).all(minPending) as RawStepRow[];
    }

    let lastStepIdx = previous.lastStepIdx;
    let checkpointsChanged = false;
    let toolsChanged = false;
    for (const row of rows) {
      if (typeof row.idx === "number" && row.idx > lastStepIdx) lastStepIdx = row.idx;
      const delta = processStepRow(row, previous, changedIds);
      if (delta.checkpointChanged) checkpointsChanged = true;
      if (delta.toolChanged) toolsChanged = true;
    }
    previous.lastStepIdx = Math.max(lastStepIdx, maxIdx);
    previous.stepCount = stepCount;
    return {
      cache: previous,
      rebuilt: false,
      changedIds,
      checkpointsChanged,
      toolsChanged,
    };
  }

  const cache: StepRecordsCache = {
    ...emptyStepRecordsCache(),
    hasStepTypeCol: hasStepType,
  };
  let lastStepIdx = -1;
  let checkpointsChanged = Boolean(previous && previous.checkpoints.size > 0);
  let toolsChanged = Boolean(previous && previous.toolSteps.size > 0);
  for (const row of db.prepare(`${selectSql} ORDER BY idx`).iterate() as Iterable<RawStepRow>) {
    if (typeof row.idx === "number" && row.idx > lastStepIdx) lastStepIdx = row.idx;
    const delta = processStepRow(row, cache, changedIds);
    if (delta.checkpointChanged) checkpointsChanged = true;
    if (delta.toolChanged) toolsChanged = true;
  }
  cache.lastStepIdx = Math.max(lastStepIdx, maxIdx);
  cache.stepCount = stepCount;
  return {
    cache,
    rebuilt: true,
    changedIds,
    checkpointsChanged,
    toolsChanged,
  };
}

/**
 * Resolves timestamps for `generations` and merges `CHECKPOINT` steps with non-zero usage,
 * attributing each checkpoint to the closest preceding `gen` call (or following one if none precedes).
 */
export function resolveConversationCalls(
  generations: readonly ParsedGeneration[],
  steps: Pick<StepRecordsCache, "started" | "checkpoints">,
  fallbackAt: number,
): {
  calls: ResolvedConversationCall[];
  genCalls: ResolvedConversationCall[];
  lastCompactionAt: number | null;
  compactionsCount: number;
  lastCompactionAfterRequests: number | null;
} {
  let lastAt = fallbackAt;
  const genCalls: ResolvedConversationCall[] = generations.map((gen) => {
    const at = (gen.responseId && steps.started.get(gen.responseId)) || lastAt;
    lastAt = at;
    return {
      kind: "call",
      at,
      orderIndex: gen.idx,
      responseId: gen.responseId,
      modelId: gen.modelId,
      label: gen.label,
      pricingKey: gen.pricingKey,
      priceable: true,
      input: gen.input,
      cached: gen.cached,
      output: gen.output,
      thinking: gen.thinking,
      firstTokenSeconds: gen.firstTokenSeconds,
      generationSeconds: gen.generationSeconds,
      retries: gen.retries,
      error: gen.error,
      isCompaction: false,
    };
  });

  // Ensure chronological order so closest-preceding/following attribution handles out-of-order timestamps.
  const sortedGens = [...genCalls].sort((a, b) => a.at - b.at || a.orderIndex - b.orderIndex);
  const attributeGen = (ckptAt: number): ResolvedConversationCall | null => {
    if (sortedGens.length === 0) return null;
    let lo = 0;
    let hi = sortedGens.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedGens[mid]!.at <= ckptAt) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? sortedGens[lo - 1]! : sortedGens[0]!;
  };

  let compactionsCount = 0;
  let lastCompactionAt: number | null = null;
  const checkpointCalls: ResolvedConversationCall[] = [];
  const orderedCheckpoints = [...steps.checkpoints.values()].sort((a, b) => a.stepIdx - b.stepIdx);
  for (const ckpt of orderedCheckpoints) {
    const at = ckpt.createdAtMs ?? fallbackAt;
    if (ckpt.isCompaction) {
      if (lastCompactionAt === null || at > lastCompactionAt) lastCompactionAt = at;
      if (ckpt.hasUsage) compactionsCount += 1;
    }
    if (!ckpt.hasUsage) continue;
    const attributed = attributeGen(at);
    checkpointCalls.push({
      kind: "compaction",
      at,
      orderIndex: ckpt.stepIdx,
      responseId: ckpt.requestId,
      modelId: attributed?.modelId ?? null,
      label: attributed?.label ?? "Unknown model",
      pricingKey: attributed?.pricingKey ?? "unknown",
      priceable: attributed !== null,
      input: ckpt.input,
      cached: ckpt.cached,
      output: ckpt.output,
      thinking: ckpt.thinking,
      firstTokenSeconds: 0,
      generationSeconds: 0,
      retries: 0,
      error: false,
      isCompaction: ckpt.isCompaction,
    });
  }

  const calls = [...sortedGens, ...checkpointCalls].sort(
    (a, b) => a.at - b.at || (a.kind === "call" ? 0 : 1) - (b.kind === "call" ? 0 : 1) || a.orderIndex - b.orderIndex,
  );

  let lastCompactionAfterRequests: number | null = null;
  if (lastCompactionAt !== null) {
    let before = 0;
    for (const call of sortedGens) {
      if (call.at < lastCompactionAt) before += 1;
    }
    lastCompactionAfterRequests = before;
  }

  return {
    calls,
    genCalls: sortedGens,
    lastCompactionAt,
    compactionsCount,
    lastCompactionAfterRequests,
  };
}

/** Guesses the context window when agy did not record a ceiling or window. */
export function windowForModel(model: string | null): number | null {
  const name = (model ?? "").toLowerCase().replace(/^antigravity\//, "");
  if (name.startsWith("gemini") || name.includes("orchestrator")) return 1_048_576;
  if (name.startsWith("claude")) return 200_000;
  if (name.startsWith("gpt-oss")) return 131_072;
  return null;
}

export function emptySessionUsage(): SessionUsage {
  return {
    requests: 0,
    input: 0,
    cached: 0,
    output: 0,
    cost: 0,
    pricedRequests: 0,
    thinking: 0,
    compactions: 0,
    errors: 0,
    retries: 0,
    timedRequests: 0,
    firstTokenSeconds: 0,
    generationSeconds: 0,
  };
}

/** Computes speed (tok/s): output / (first-token + streaming seconds); null when total time is 0. */
export function computeTps(
  output: number,
  firstTokenSeconds: number,
  generationSeconds: number,
): number | null {
  const totalSeconds = firstTokenSeconds + generationSeconds;
  return totalSeconds > 0 ? output / totalSeconds : null;
}

function resolveContextSize(
  generations: readonly ParsedGeneration[],
  model: string | null,
): { size: number | null; sizeSource: ContextUsage["sizeSource"] } {
  let limit: number | null = null;
  let window: number | null = null;
  let latestModel: string | null = null;
  for (const gen of generations) {
    if (gen.compactionCeiling) limit = gen.compactionCeiling;
    if (gen.window) window = gen.window;
    if (gen.modelId) latestModel = gen.modelId;
  }
  const guessed = windowForModel(model ?? latestModel);
  if (limit) return { size: limit, sizeSource: "limit" };
  if (window) return { size: window, sizeSource: "agy" };
  if (guessed) return { size: guessed, sizeSource: "model" };
  return { size: null, sizeSource: null };
}

function summarizeConversationCalls(
  generations: readonly ParsedGeneration[],
  steps: Pick<StepRecordsCache, "started" | "checkpoints" | "toolSteps">,
  model: string | null,
  fallbackAt: number,
  customPricing: Readonly<Record<string, ModelRates>>,
) {
  const resolved = resolveConversationCalls(generations, steps, fallbackAt);
  const session = emptySessionUsage();
  session.compactions = resolved.compactionsCount;

  const modelBuckets = new Map<
    string,
    { model: string | null; label: string; requests: number; tokens: number; cost: number; pricedRequests: number }
  >();

  let timedOutput = 0;
  let peakTps: number | null = null;

  for (const call of resolved.calls) {
    session.requests += 1;
    session.input += call.input;
    session.cached += call.cached;
    session.output += call.output;
    session.thinking += call.thinking;
    if (call.kind === "call") {
      session.timedRequests += 1;
      session.firstTokenSeconds += call.firstTokenSeconds;
      session.generationSeconds += call.generationSeconds;
      if (call.error) session.errors += 1;
      session.retries += call.retries;
      timedOutput += call.output;
      const tps = computeTps(call.output, call.firstTokenSeconds, call.generationSeconds);
      if (tps !== null && (peakTps === null || tps > peakTps)) peakTps = tps;
    }

    const rates = call.priceable ? resolveEffectiveRates(call.pricingKey, call.at, customPricing) : null;
    const cost = rates ? estimateRequestCost(call, rates) : null;
    if (cost !== null) {
      session.cost += cost;
      session.pricedRequests += 1;
    }

    const bucketKey = `${call.modelId ?? ""}\0${call.label}`;
    let bucket = modelBuckets.get(bucketKey);
    if (!bucket) {
      bucket = { model: call.modelId, label: call.label, requests: 0, tokens: 0, cost: 0, pricedRequests: 0 };
      modelBuckets.set(bucketKey, bucket);
    }
    bucket.requests += 1;
    bucket.tokens += call.input + call.cached + call.output;
    if (cost !== null) {
      bucket.cost += cost;
      bucket.pricedRequests += 1;
    }
  }

  let latestUsageGen: ParsedGeneration | null = null;
  for (let i = generations.length - 1; i >= 0; i -= 1) {
    const gen = generations[i]!;
    if (gen.input + gen.cached + gen.output > 0) {
      latestUsageGen = gen;
      break;
    }
  }
  const usedInput = latestUsageGen?.input ?? 0;
  const usedCached = latestUsageGen?.cached ?? 0;
  const usedOutput = latestUsageGen?.output ?? 0;
  const used = usedInput + usedCached + usedOutput;
  const { size, sizeSource } = resolveContextSize(generations, model);

  const lastGenCall = resolved.genCalls.at(-1) ?? null;
  let lastCall: LastCall | null = null;
  if (lastGenCall) {
    const denom = lastGenCall.input + lastGenCall.cached;
    lastCall = {
      at: lastGenCall.at,
      endAt: lastGenCall.at + (lastGenCall.firstTokenSeconds + lastGenCall.generationSeconds) * 1000,
      tps: computeTps(lastGenCall.output, lastGenCall.firstTokenSeconds, lastGenCall.generationSeconds),
      cacheHit: denom > 0 ? lastGenCall.cached / denom : null,
      model: lastGenCall.modelId,
    };
  }

  const compactedSinceLastCall =
    resolved.lastCompactionAt !== null && (lastCall === null || resolved.lastCompactionAt > lastCall.at);

  return {
    resolved,
    session,
    modelBuckets,
    timedOutput,
    peakTps,
    used,
    usedInput,
    usedCached,
    usedOutput,
    size,
    sizeSource,
    lastCall,
    compactedSinceLastCall,
  };
}

/** Builds `ContextUsage` from decoded conversation records (used by `context.usage`). */
export function buildContextUsage(
  generations: readonly ParsedGeneration[],
  steps: Pick<StepRecordsCache, "started" | "checkpoints" | "toolSteps">,
  model: string | null,
  fallbackAt: number,
  updatedAtMs: number,
  customPricing: Readonly<Record<string, ModelRates>>,
): ContextUsage | null {
  const summary = summarizeConversationCalls(generations, steps, model, fallbackAt, customPricing);
  if (summary.session.requests === 0 && summary.session.compactions === 0) return null;
  return {
    used: summary.used,
    size: summary.size,
    input: summary.usedInput,
    cached: summary.usedCached,
    output: summary.usedOutput,
    sizeSource: summary.sizeSource,
    updatedAt: new Date(updatedAtMs).toISOString(),
    model,
    session: summary.session,
    lastCall: summary.lastCall,
    lastCompactionAt: summary.resolved.lastCompactionAt,
    compactedSinceLastCall: summary.compactedSinceLastCall,
  };
}

/** Builds full `AgentTelemetry` from decoded conversation records (used by `telemetry.agent`). */
export function buildAgentTelemetry(input: {
  conversationId: string;
  generations: readonly ParsedGeneration[];
  steps: Pick<StepRecordsCache, "started" | "checkpoints" | "toolSteps">;
  latestCategories: ContextCategory[] | null;
  model: string | null;
  fallbackAt: number;
  updatedAtMs: number;
  customPricing: Readonly<Record<string, ModelRates>>;
  subagents: AgentTelemetry["subagents"];
}): AgentTelemetry {
  const {
    conversationId,
    generations,
    steps,
    latestCategories,
    model,
    fallbackAt,
    updatedAtMs,
    customPricing,
    subagents,
  } = input;

  const summary = summarizeConversationCalls(generations, steps, model, fallbackAt, customPricing);
  const recentCalls = summary.resolved.genCalls.slice(-MAX_RECENT_CALLS);
  let recentOutput = 0;
  let recentFirstTokenSeconds = 0;
  let recentGenSeconds = 0;
  const recent: CallSample[] = recentCalls.map((call) => {
    recentOutput += call.output;
    recentFirstTokenSeconds += call.firstTokenSeconds;
    recentGenSeconds += call.generationSeconds;
    const denom = call.input + call.cached;
    return {
      at: call.at,
      model: call.modelId,
      label: call.label,
      input: call.input,
      cached: call.cached,
      output: call.output,
      thinking: call.thinking,
      firstTokenSeconds: call.firstTokenSeconds,
      generationSeconds: call.generationSeconds,
      tps: computeTps(call.output, call.firstTokenSeconds, call.generationSeconds),
      cacheHit: denom > 0 ? call.cached / denom : null,
    };
  });

  const sessionDenom = summary.session.input + summary.session.cached;
  const averages: AgentTelemetry["averages"] = {
    tps: computeTps(summary.timedOutput, summary.session.firstTokenSeconds, summary.session.generationSeconds),
    recentTps: computeTps(recentOutput, recentFirstTokenSeconds, recentGenSeconds),
    peakTps: summary.peakTps,
    firstTokenSeconds:
      summary.session.timedRequests > 0
        ? summary.session.firstTokenSeconds / summary.session.timedRequests
        : null,
    cacheHit: sessionDenom > 0 ? summary.session.cached / sessionDenom : null,
  };

  const byModel = [...summary.modelBuckets.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens,
  );

  let toolSecondsSum = 0;
  let hasToolDuration = false;
  for (const step of steps.toolSteps.values()) {
    if (step.durationSeconds !== null) {
      toolSecondsSum += step.durationSeconds;
      hasToolDuration = true;
    }
  }

  const hasRecords =
    summary.session.requests > 0 ||
    summary.resolved.lastCompactionAt !== null ||
    steps.toolSteps.size > 0;
  return {
    conversationId,
    updatedAt: hasRecords ? new Date(updatedAtMs).toISOString() : null,
    recent,
    averages,
    session: summary.session,
    byModel,
    time: {
      modelSeconds: summary.session.firstTokenSeconds + summary.session.generationSeconds,
      toolSeconds: hasToolDuration ? toolSecondsSum : null,
      toolSteps: steps.toolSteps.size,
    },
    context: {
      used: summary.used,
      size: summary.size,
      sizeSource: summary.sizeSource,
      breakdown: latestCategories,
      compactedSinceLastCall: summary.compactedSinceLastCall,
    },
    compactions: {
      count: summary.session.compactions,
      lastAt: summary.resolved.lastCompactionAt,
      lastAfterRequests: summary.resolved.lastCompactionAfterRequests,
    },
    subagents,
  };
}
