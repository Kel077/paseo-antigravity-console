/**
 * Shared, frozen fixtures for the v0.7 telemetry seam (daemon RPC output ↔ client UI).
 * Valid samples satisfy shared/contracts.ts; `invalid*` samples must be rejected by the schemas.
 * Numbers mirror a real Gemini 4 Neon session (context breakdown copied from a local agy record).
 */
import type {
  AgentTelemetry,
  ContextUsage,
  ConversationRequestRow,
  SessionUsage,
  UsageTotals,
} from "../../shared/contracts";

const T0 = Date.UTC(2026, 11, 10, 19, 27, 15);

export const sampleSession: SessionUsage = {
  requests: 39,
  input: 82_400,
  cached: 431_500,
  output: 18_400,
  cost: 0.49,
  pricedRequests: 39,
  thinking: 12_100,
  compactions: 1,
  errors: 1,
  retries: 2,
  timedRequests: 38,
  firstTokenSeconds: 243.2,
  generationSeconds: 150.6,
};

export const sampleContextUsage: ContextUsage = {
  used: 231_957,
  size: 512_000,
  input: 1_200,
  cached: 226_357,
  output: 4_400,
  sizeSource: "limit",
  updatedAt: new Date(T0 + 300_000).toISOString(),
  model: "gemini-4-neon-high",
  session: sampleSession,
  lastCall: { at: T0 + 261_000, endAt: T0 + 300_600, tps: 114.6, cacheHit: 0.94, model: "gemini-4-neon" },
  lastCompactionAt: T0 + 145_000,
  compactedSinceLastCall: false,
};

/** Context with no compaction ceiling known and a compaction newer than the last call. */
export const sampleContextUsageCompacted: ContextUsage = {
  ...sampleContextUsage,
  used: 473_639,
  sizeSource: "agy",
  size: 1_048_576,
  lastCompactionAt: T0 + 310_000,
  compactedSinceLastCall: true,
};

const speeds = [96, 118, 131, 124, 140, 162, 150, 128, 109, 121, 133, 127, 119, 98, 112, 138, 129, 121, 117, 114.6];
const hits = [0.12, 0.38, 0.71, 0.76, 0.88, 0.91, 0.8, 0.9, 0.93, 0.62, 0.79, 0.9, 0.92, 0.41, 0.74, 0.89, 0.91, 0.93, 0.94, 0.94];

export const sampleTelemetry: AgentTelemetry = {
  conversationId: "ad47ddc0-4634-453b-a3f9-cc003942b254",
  updatedAt: new Date(T0 + 300_000).toISOString(),
  recent: speeds.map((tps, index) => {
    const generationSeconds = 20 + (index % 5) * 4;
    const input = 2_000 + index * 50;
    const cached = Math.round((input * hits[index]!) / (1 - hits[index]!));
    return {
      at: T0 + index * 13_000,
      model: index === 18 ? "gemini-4-hydrogen" : "gemini-4-neon",
      label: index === 18 ? "Gemini 4 Hydrogen" : "Gemini 4 Neon (High)",
      input,
      cached,
      output: Math.round(tps * generationSeconds),
      thinking: Math.round(tps * generationSeconds * 0.6),
      firstTokenSeconds: 1.1 + (index % 3) * 0.4,
      generationSeconds,
      tps,
      cacheHit: hits[index]!,
    };
  }),
  averages: { tps: 122.2, recentTps: 124.7, peakTps: 162.5, firstTokenSeconds: 6.4, cacheHit: 0.84 },
  session: sampleSession,
  byModel: [
    { model: "gemini-4-neon", label: "Gemini 4 Neon (High)", requests: 35, tokens: 498_000, cost: 0.41, pricedRequests: 35 },
    { model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", requests: 4, tokens: 34_300, cost: 0.08, pricedRequests: 4 },
  ],
  time: { modelSeconds: 155, toolSeconds: 112, toolSteps: 74 },
  context: {
    used: 231_957,
    size: 512_000,
    sizeSource: "limit",
    compactedSinceLastCall: false,
    breakdown: [
      { label: "Chat Messages", tokens: 203_782, children: [{ label: "0: USER_INPUT", tokens: 687 }, { label: "3: GENERIC", tokens: 15_444 }] },
      { label: "Tools", tokens: 8_583, children: [{ label: "run_command", tokens: 691 }, { label: "update_steps", tokens: 778 }] },
      { label: "Rules", tokens: 7_409, children: [{ label: "user_rules", tokens: 7_409 }] },
      { label: "Skills", tokens: 4_777, children: [{ label: "skills", tokens: 4_777 }] },
      { label: "Unspecified", tokens: 3_158, children: [{ label: "acp_system_prompt", tokens: 3_158 }] },
      { label: "System Prompt", tokens: 3_139, children: [{ label: "identity", tokens: 99 }, { label: "artifacts", tokens: 1_177 }] },
      { label: "Subagents", tokens: 606, children: [{ label: "subagents", tokens: 606 }] },
      { label: "Mcp Tools", tokens: 503, children: [{ label: "mcp_servers", tokens: 503 }] },
    ],
  },
  compactions: { count: 1, lastAt: T0 + 145_000, lastAfterRequests: 29 },
  subagents: { conversations: 3, requests: 4, tokens: 41_200, cost: 0.08, pricedRequests: 4 },
};

/** Telemetry before any timed call: empty series, null averages, unknown subagents. */
export const sampleTelemetryEmpty: AgentTelemetry = {
  conversationId: "7de6b1b0-dc1d-48cf-9ca2-4bcc1f387928",
  updatedAt: null,
  recent: [],
  averages: { tps: null, recentTps: null, peakTps: null, firstTokenSeconds: null, cacheHit: null },
  session: {
    requests: 0, input: 0, cached: 0, output: 0, cost: 0, pricedRequests: 0, thinking: 0,
    compactions: 0, errors: 0, retries: 0, timedRequests: 0, firstTokenSeconds: 0, generationSeconds: 0,
  },
  byModel: [],
  time: { modelSeconds: 0, toolSeconds: null, toolSteps: 0 },
  context: { used: 0, size: null, sizeSource: null, breakdown: null, compactedSinceLastCall: false },
  compactions: { count: 0, lastAt: null, lastAfterRequests: null },
  subagents: null,
};

const rowBase = {
  model: "Gemini 4 Neon (High)",
  pricingKey: "gemini-4-neon",
  accountId: "default",
  accountLabel: "personal@example.com",
  priced: true,
  longContext: false,
  retries: 0,
  error: false,
  thinking: 0,
} as const;

/** Rows of one conversation, oldest first, covering every flag. */
export const sampleRequestRows: ConversationRequestRow[] = [
  { ...rowBase, timestamp: T0, input: 2_500, cached: 18_000, output: 600, cost: 0.004, kind: "call", responseModel: "gemini-4-neon", firstTokenSeconds: 0.7, generationSeconds: 3.7, gapSeconds: null, flags: [] },
  { ...rowBase, timestamp: T0 + 48_000, input: 1_800, cached: 19_000, output: 2_200, cost: 0.011, kind: "call", responseModel: "gemini-4-hydrogen", firstTokenSeconds: 1.3, generationSeconds: 16.7, gapSeconds: 48, flags: ["model-changed"] },
  { ...rowBase, timestamp: T0 + 145_000, input: 3_100, cached: 500_000, output: 12_600, cost: 0.09, kind: "compaction", responseModel: null, firstTokenSeconds: null, generationSeconds: null, gapSeconds: 97, flags: ["compaction"] },
  { ...rowBase, timestamp: T0 + 216_000, input: 64_300, cached: 8_800, output: 1_300, cost: 0.06, kind: "call", responseModel: "gemini-4-hydrogen", firstTokenSeconds: 7.9, generationSeconds: 13.2, gapSeconds: 71, flags: ["cache-drop"] },
  { ...rowBase, timestamp: T0 + 247_000, input: 2_000, cached: 26_600, output: 900, cost: 0.005, kind: "call", responseModel: "gemini-4-hydrogen", firstTokenSeconds: 0.9, generationSeconds: 7.4, retries: 2, gapSeconds: 31, flags: ["retried"] },
  { ...rowBase, timestamp: T0 + 300_000, input: 1_200, cached: 0, output: 0, cost: 0, kind: "call", responseModel: "gemini-4-hydrogen", firstTokenSeconds: 0, generationSeconds: 0, error: true, gapSeconds: 53, flags: ["error"] },
];

export const sampleModelTotals: UsageTotals & { label: string; pricingKey: string } = {
  label: "Gemini 4 Carbon (High)",
  pricingKey: "gemini-4-carbon",
  requests: 1_420,
  input: 3_100_000,
  cached: 15_200_000,
  output: 920_000,
  generationSeconds: 10_100,
  firstTokenSeconds: 6_624,
  cost: 41.3,
  pricedRequests: 1_420,
  thinking: 610_000,
  timedRequests: 1_380,
  compactions: 40,
  compactionOutput: 345_000,
  errors: 31,
  retries: 41,
};

/** Must fail agentTelemetrySchema: negative tps and a cache hit above 1. */
export const invalidTelemetry: unknown = {
  ...sampleTelemetry,
  recent: [{ ...sampleTelemetry.recent[0]!, tps: -1, cacheHit: 1.2 }],
};

/** Must fail conversationRequestRowSchema: unknown flag and missing kind. */
export const invalidRequestRow: unknown = { ...sampleRequestRows[0], kind: undefined, flags: ["slow"] };
