import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  AGENT_ID_METADATA_KEY,
  DEFAULT_HIDDEN_UI,
  REQUEST_FLAGS,
  agentTelemetrySchema,
  contextUsageSchema,
  conversationUsageDetailRpc,
  usageDailyRpc,
  usageStatsRpc,
} from "../shared/contracts";
import { AccountService } from "../server/accounts";
import {
  STEP_TYPE_CHECKPOINT,
  STEP_TYPE_GENERIC,
  buildAgentTelemetry,
  buildContextUsage,
  parseGenerationRecord,
  readStepRecordsIncremental,
} from "../server/agyRecords";
import { ContextReader, readConversationTelemetry, readConversationUsage } from "../server/context";
import { AgentIdStamper, PendingSwitches, registerHooks } from "../server/hooks";
import { UsageStatsReader } from "../server/stats";
import { AccountStore } from "../server/store";

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 128) {
    bytes.push((v % 128) + 128);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbField(n: number, value: number | string | Buffer): Buffer {
  if (typeof value === "number") return Buffer.concat([varint(n * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(n * 8 + 2), varint(bytes.length), bytes]);
}

function pbDuration(sec: number): Buffer {
  const whole = Math.floor(sec);
  const nanos = Math.round((sec - whole) * 1e9);
  const parts: Buffer[] = [];
  if (whole > 0) parts.push(pbField(1, whole));
  if (nanos > 0) parts.push(pbField(2, nanos));
  return Buffer.concat(parts);
}

function pbTimestamp(ms: number): Buffer {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms % 1000) * 1e6);
  const parts = [pbField(1, sec)];
  if (nanos > 0) parts.push(pbField(2, nanos));
  return Buffer.concat(parts);
}

interface GenSpec {
  id?: string | null;
  input: number;
  cached: number;
  output: number;
  thinking?: number;
  modelId?: string | null;
  label?: string | null;
  firstTokenSeconds?: number;
  generationSeconds?: number;
  retries?: number;
  error?: string | null;
  window?: number;
  compactionCeiling?: number;
  categories?: Array<{ label: string; tokens: number; children?: Array<{ label: string; tokens: number }> }>;
}

function encodeGenMetadata(spec: GenSpec): Buffer {
  const usageParts = [
    pbField(2, spec.input),
    pbField(3, spec.output),
    pbField(5, spec.cached),
  ];
  if (spec.id) usageParts.push(pbField(7, spec.id));
  if (spec.thinking) usageParts.push(pbField(9, spec.thinking));

  const reqParts = [pbField(4, Buffer.concat(usageParts))];
  if (spec.firstTokenSeconds) reqParts.push(pbField(11, pbDuration(spec.firstTokenSeconds)));
  if (spec.generationSeconds) reqParts.push(pbField(12, pbDuration(spec.generationSeconds)));
  if (spec.retries) reqParts.push(pbField(14, spec.retries));
  if (spec.modelId) reqParts.push(pbField(19, spec.modelId));
  if (spec.label) reqParts.push(pbField(21, spec.label));

  const ctxMetaParts: Buffer[] = [];
  if (spec.compactionCeiling) ctxMetaParts.push(pbField(4, spec.compactionCeiling));
  if (spec.categories?.length) {
    const catBufs = spec.categories.map((cat) => {
      const childBufs = (cat.children ?? []).map((child) =>
        pbField(5, Buffer.concat([pbField(1, child.label), pbField(3, child.tokens)])),
      );
      return pbField(1, Buffer.concat([pbField(1, cat.label), pbField(4, cat.tokens), ...childBufs]));
    });
    ctxMetaParts.push(pbField(3, Buffer.concat(catBufs)));
  }
  if (ctxMetaParts.length > 0) reqParts.push(pbField(9, pbField(10, Buffer.concat(ctxMetaParts))));

  const rootParts = [pbField(1, Buffer.concat(reqParts))];
  if (spec.window) rootParts.push(pbField(3, pbField(13, pbField(2, pbField(22, spec.window)))));
  if (spec.error) rootParts.push(pbField(5, spec.error));
  return Buffer.concat(rootParts);
}

function createConvDb(
  file: string,
  gens: GenSpec[],
  steps: Array<{
    idx: number;
    stepType: number;
    status?: number;
    createdMs?: number;
    finishedMs?: number;
    completedMs?: number;
    requestId?: string;
    ckptUsage?: { input: number; output: number; cached: number; thinking?: number; id7?: string; id11?: string };
    summary?: string;
  }>,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);" +
      "CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB, step_payload BLOB);",
  );
  const insertGen = db.prepare("INSERT INTO gen_metadata VALUES(?, ?)");
  for (const [idx, spec] of gens.entries()) {
    insertGen.run(idx, encodeGenMetadata(spec));
  }
  const insertStep = db.prepare("INSERT INTO steps VALUES(?, ?, ?, ?, ?)");
  for (const step of steps) {
    const metaParts: Buffer[] = [];
    if (step.createdMs) metaParts.push(pbField(1, pbTimestamp(step.createdMs)));
    if (step.finishedMs) metaParts.push(pbField(7, pbTimestamp(step.finishedMs)));
    if (step.completedMs) metaParts.push(pbField(8, pbTimestamp(step.completedMs)));
    if (step.ckptUsage) {
      const u = step.ckptUsage;
      const uParts = [pbField(2, u.input), pbField(3, u.output), pbField(5, u.cached)];
      if (u.id7) uParts.push(pbField(7, u.id7));
      if (u.thinking) uParts.push(pbField(9, u.thinking));
      if (u.id11) uParts.push(pbField(11, u.id11));
      metaParts.push(pbField(9, Buffer.concat(uParts)));
    } else if (step.requestId) {
      metaParts.push(pbField(9, pbField(7, step.requestId)));
    }
    const payload = step.summary ? pbField(30, pbField(5, step.summary)) : null;
    insertStep.run(step.idx, step.stepType, step.status ?? 0, Buffer.concat(metaParts), payload);
  }
  db.close();
}

const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function tempRoot(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-v07-telemetry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("size three-tier priority: limit (9.10.4) > agy (3.13.2.22) > model > null", () => {
  const baseTime = Date.UTC(2026, 11, 10, 12, 0, 0);
  const steps = { started: new Map([["r1", baseTime]]), checkpoints: new Map(), toolSteps: new Map() };

  const genLimit = parseGenerationRecord(
    0,
    encodeGenMetadata({
      id: "r1",
      input: 100,
      cached: 200,
      output: 50,
      modelId: "gemini-4-neon",
      label: "Gemini 4 Neon (High)",
      window: 1_048_576,
      compactionCeiling: 512_000,
    }),
  )!;
  const u1 = contextUsageSchema.parse(buildContextUsage([genLimit], steps, "gemini-4-neon-high", baseTime, baseTime, {}));
  assert.equal(u1.size, 512_000);
  assert.equal(u1.sizeSource, "limit");
  assert.equal(u1.used, 350);

  const genAgy = parseGenerationRecord(
    0,
    encodeGenMetadata({
      id: "r1",
      input: 100,
      cached: 200,
      output: 50,
      modelId: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      window: 400_000,
    }),
  )!;
  const u2 = contextUsageSchema.parse(buildContextUsage([genAgy], steps, "claude-sonnet-5-5", baseTime, baseTime, {}));
  assert.equal(u2.size, 400_000);
  assert.equal(u2.sizeSource, "agy");

  const genModel = parseGenerationRecord(
    0,
    encodeGenMetadata({
      id: "r1",
      input: 100,
      cached: 200,
      output: 50,
      modelId: "claude-opus-5-5",
      label: "Claude Opus 5.5",
    }),
  )!;
  const u3 = contextUsageSchema.parse(buildContextUsage([genModel], steps, "claude-opus-5-5", baseTime, baseTime, {}));
  assert.equal(u3.size, 200_000);
  assert.equal(u3.sizeSource, "model");

  const genUnknown = parseGenerationRecord(
    0,
    encodeGenMetadata({ id: "r1", input: 100, cached: 200, output: 50, modelId: "custom-xyz", label: "Custom" }),
  )!;
  const u4 = contextUsageSchema.parse(buildContextUsage([genUnknown], steps, "custom-xyz", baseTime, baseTime, {}));
  assert.equal(u4.size, null);
  assert.equal(u4.sizeSource, null);
});

test("compaction calls count in session & totals, stay out of timedRequests/lastCall, and attribute preceding or following model", async (t) => {
  const dir = tempRoot(t);
  const cli = path.join(dir, "cli");
  const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);

  // Conversation 1: ckpt1 BEFORE any gen (falls back to following g1), ckpt2 AFTER g1 (uses preceding g1), then g2 (resets compactedSinceLastCall).
  const conv1 = uuid(1);
  createConvDb(
    path.join(cli, "conversations", `${conv1}.db`),
    [
      {
        id: "g1",
        input: 2_000,
        cached: 18_000,
        output: 1_000,
        thinking: 400,
        modelId: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        firstTokenSeconds: 2,
        generationSeconds: 10,
        retries: 1,
        compactionCeiling: 512_000,
        categories: [
          { label: "Tools", tokens: 3_000, children: [{ label: "run_command", tokens: 3_000 }] },
          { label: "Chat Messages", tokens: 17_000, children: [] },
        ],
      },
      {
        id: "g2",
        input: 3_000,
        cached: 7_000,
        output: 500,
        thinking: 100,
        modelId: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        firstTokenSeconds: 1,
        generationSeconds: 5,
        error: "transient warning",
      },
    ],
    [
      // Early checkpoint (no preceding gen -> attributes to following g1: Gemini 4 Neon)
      {
        idx: 1,
        stepType: STEP_TYPE_CHECKPOINT,
        status: 5, // compaction detected via status == 5 even with empty summary
        createdMs: t0 + 1_000,
        ckptUsage: { input: 500, output: 200, cached: 1_000, thinking: 50, id11: "c-early" },
      },
      { idx: 2, stepType: 15, createdMs: t0 + 10_000, requestId: "g1" },
      // Mid checkpoint (preceded by g1 -> attributes to g1: Gemini 4 Neon)
      {
        idx: 3,
        stepType: STEP_TYPE_CHECKPOINT,
        status: 3,
        summary: "Compacted summary",
        createdMs: t0 + 30_000,
        ckptUsage: { input: 1_000, output: 800, cached: 5_000, thinking: 120, id7: "c-mid" },
      },
      // Non-compaction checkpoint (neither summary nor status == 5) with usage -> counted in usage, NOT compactions
      {
        idx: 4,
        stepType: STEP_TYPE_CHECKPOINT,
        status: 3,
        createdMs: t0 + 40_000,
        ckptUsage: { input: 100, output: 50, cached: 0, id7: "c-noncomp" },
      },
      // Tool steps: one uses completed (8), one falls back to finished (7), one incomplete
      { idx: 5, stepType: STEP_TYPE_GENERIC, createdMs: t0 + 41_000, completedMs: t0 + 44_000, finishedMs: t0 + 43_500 },
      { idx: 6, stepType: STEP_TYPE_GENERIC, createdMs: t0 + 45_000, finishedMs: t0 + 47_500 },
      { idx: 7, stepType: STEP_TYPE_GENERIC, createdMs: t0 + 48_000 },
      { idx: 8, stepType: 15, createdMs: t0 + 60_000, requestId: "g2" },
    ],
  );

  // Conversation 2: checkpoint only, NO gen calls -> unpriceable (priced=false, cost=null)
  const conv2 = uuid(2);
  createConvDb(
    path.join(cli, "conversations", `${conv2}.db`),
    [],
    [
      {
        idx: 0,
        stepType: STEP_TYPE_CHECKPOINT,
        status: 5,
        createdMs: t0 + 5_000,
        ckptUsage: { input: 400, output: 100, cached: 600, id7: "c-orphan" },
      },
    ],
  );

  const usage1 = contextUsageSchema.parse(await readConversationUsage(conv1, "gemini-4-hydrogen", {}, cli));
  assert.equal(usage1.used, 10_500); // latest gen g2: 3000 + 7000 + 500
  assert.equal(usage1.size, 512_000);
  assert.equal(usage1.sizeSource, "limit");
  assert.equal(usage1.lastCompactionAt, t0 + 30_000);
  assert.equal(usage1.compactedSinceLastCall, false); // g2 at t0+60s > t0+30s
  assert.equal(usage1.lastCall?.at, t0 + 60_000);
  assert.equal(usage1.lastCall?.endAt, t0 + 66_000);
  assert.equal(usage1.lastCall?.tps, 500 / 6);
  assert.equal(usage1.lastCall?.cacheHit, 0.7);
  assert.equal(usage1.lastCall?.model, "gemini-4-hydrogen");

  assert.equal(usage1.session?.requests, 5); // 2 gen + 3 checkpoints with usage
  assert.equal(usage1.session?.timedRequests, 2); // only g1 + g2
  assert.equal(usage1.session?.compactions, 2); // c-early + c-mid (not c-noncomp)
  assert.equal(usage1.session?.errors, 1);
  assert.equal(usage1.session?.retries, 1);
  assert.equal(usage1.session?.thinking, 670); // 400 + 100 + 50 + 120
  assert.equal(usage1.session?.firstTokenSeconds, 3);
  assert.equal(usage1.session?.generationSeconds, 15);
  assert.ok((usage1.session?.cost ?? 0) > 0);
  assert.equal(usage1.session?.pricedRequests, 5);

  // Verify AgentTelemetry schema + breakdown + time + byModel + compactions
  const tel1 = agentTelemetrySchema.parse(
    await readConversationTelemetry(conv1, "gemini-4-hydrogen", {}, () => null, cli),
  );
  assert.equal(tel1.recent.length, 2);
  assert.equal(tel1.averages.tps, 1500 / 18);
  assert.equal(tel1.averages.peakTps, 500 / 6); // g1=1000/12, g2=500/6
  assert.equal(tel1.averages.firstTokenSeconds, 1.5);
  assert.equal(tel1.time.modelSeconds, 18);
  assert.equal(tel1.time.toolSteps, 3);
  assert.equal(tel1.time.toolSeconds, 5.5); // 3s + 2.5s
  assert.equal(tel1.context.breakdown?.[0]?.label, "Chat Messages");
  assert.equal(tel1.context.breakdown?.[1]?.label, "Tools");
  assert.equal(tel1.compactions.count, 2);
  assert.equal(tel1.compactions.lastAfterRequests, 1); // g1 was before t0+30s; g2 was after
  assert.equal(tel1.byModel[0]?.model, "gemini-4-neon");
  assert.equal(tel1.byModel[0]?.requests, 4); // g1 + 3 checkpoints attributed to g1

  // Verify UsageStatsReader totals, daily, and orphan checkpoint unpriced behavior
  const reader = new UsageStatsReader(() => path.join(dir, "attr.json"), { roots: [cli] });
  t.after(() => reader.dispose());

  // Orphan conversation: priced=false, cost=null
  const detail2 = conversationUsageDetailRpc.output.parse(await reader.conversationDetail(conv2));
  assert.equal(detail2.requests.length, 1);
  assert.equal(detail2.requests[0]?.kind, "compaction");
  assert.equal(detail2.requests[0]?.priced, false);
  assert.equal(detail2.requests[0]?.cost, null);
  assert.equal(detail2.totals.compactions, 1);
  assert.equal(detail2.totals.compactionOutput, 100);
  assert.equal(detail2.totals.timedRequests, 0);

  // Check compactedSinceLastCall === true when a compaction is newer than lastCall
  const db1 = new DatabaseSync(path.join(cli, "conversations", `${conv1}.db`));
  db1.prepare("INSERT INTO steps VALUES(?, ?, ?, ?, ?)").run(
    9,
    STEP_TYPE_CHECKPOINT,
    5,
    pbField(1, pbTimestamp(t0 + 90_000)),
    null,
  );
  db1.close();
  const usage1AfterCompact = contextUsageSchema.parse(await readConversationUsage(conv1, "gemini-4-hydrogen", {}, cli));
  assert.equal(usage1AfterCompact.lastCompactionAt, t0 + 90_000);
  assert.equal(usage1AfterCompact.compactedSinceLastCall, true);
  assert.equal(usage1AfterCompact.session?.compactions, 2);

  const tel1AfterCompact = agentTelemetrySchema.parse(
    await readConversationTelemetry(conv1, "gemini-4-hydrogen", {}, () => null, cli),
  );
  assert.equal(tel1AfterCompact.context.compactedSinceLastCall, usage1AfterCompact.compactedSinceLastCall);
  assert.equal(tel1AfterCompact.compactions.count, 2);
  assert.equal(tel1AfterCompact.compactions.lastAt, t0 + 90_000);
  assert.equal(tel1AfterCompact.compactions.lastAfterRequests, 2);

  const detail1AfterCompact = conversationUsageDetailRpc.output.parse(await reader.conversationDetail(conv1));
  assert.equal(detail1AfterCompact.totals.compactions, usage1AfterCompact.session?.compactions);
  const flaggedCompactionRows = detail1AfterCompact.requests.filter((r) => r.flags.includes("compaction"));
  assert.equal(flaggedCompactionRows.length, detail1AfterCompact.totals.compactions);
  const nonCompRow = detail1AfterCompact.requests.find((r) => r.timestamp === t0 + 40_000);
  assert.equal(nonCompRow?.kind, "compaction");
  assert.equal(nonCompRow?.flags.includes("compaction"), false);
  assert.equal(detail1AfterCompact.totals.compactionOutput, 1050);

  // Check summary() and daily() include compactionOutput and exclude compaction from timedRequests
  const stats = usageStatsRpc.output.parse(await reader.summary({ range: "30d" }));
  assert.equal(stats.totals.requests, 6);
  assert.equal(stats.totals.timedRequests, 2);
  assert.equal(stats.totals.compactions, 3); // 2 in conv1 with usage + 1 in conv2
  assert.equal(stats.totals.compactionOutput, 1150); // 200 + 800 + 50 + 100
  const daily = usageDailyRpc.output.parse(await reader.daily({}));
  assert.equal(daily.days.reduce((s, d) => s + d.compactionOutput, 0), 1150);
});

test("conversationDetail flags: positive, negative, and boundary checks (300s, 0.7, 0.5, 10000)", async (t) => {
  const dir = tempRoot(t);
  const cli = path.join(dir, "cli");
  const t0 = Date.UTC(2026, 11, 10, 8, 0, 0);
  const conv = uuid(3);

  createConvDb(
    path.join(cli, "conversations", `${conv}.db`),
    [
      // 0: anchor high cache hit: 7000 / 10000 = 0.70 (exact boundary >= 0.7)
      { id: "r0", input: 3_000, cached: 7_000, output: 100, modelId: "gemini-4-neon", label: "Gemini 4 Neon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 1: 300s later across an intervening compaction: 4999 / 10000 = 0.4999 < 0.5, sum=10000 -> cache-drop TRUE, model-changed FALSE (same model)
      { id: "r1", input: 5_001, cached: 4_999, output: 100, modelId: "gemini-4-neon", label: "Gemini 4 Neon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 2: high cache hit again (7000/10000 = 0.7)
      { id: "r2", input: 3_000, cached: 7_000, output: 100, modelId: "gemini-4-neon", label: "Gemini 4 Neon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 3: 301s later -> > 300s so cache-drop FALSE; model changed -> model-changed TRUE
      { id: "r3", input: 6_000, cached: 4_000, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 4: prev (r3) cacheHit = 0.4 < 0.7; next tests 0.699 < 0.7 -> cache-drop FALSE
      { id: "r4", input: 3_010, cached: 6_990, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 5: 10s after r4 (0.699 < 0.7) -> cache-drop FALSE; retries=1 -> retried TRUE
      { id: "r5", input: 9_000, cached: 1_000, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", retries: 1, firstTokenSeconds: 1, generationSeconds: 2 },
      // 6: high cache hit 8000/10000 = 0.8
      { id: "r6", input: 2_000, cached: 8_000, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 7: exact cacheHit = 0.50 (5000/10000) -> NOT < 0.5 -> cache-drop FALSE
      { id: "r7", input: 5_000, cached: 5_000, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 8: high cache hit 8000/10000 = 0.8
      { id: "r8", input: 2_000, cached: 8_000, output: 100, modelId: "gemini-4-carbon", label: "Gemini 4 Carbon", firstTokenSeconds: 1, generationSeconds: 2 },
      // 9: input+cached = 9999 (< 10000) -> cache-drop FALSE; error=nonempty + retries=2 -> error & retried TRUE
      { id: "r9", input: 9_999, cached: 0, output: 0, modelId: null, label: "Gemini 4 Carbon", retries: 2, error: "503", firstTokenSeconds: 0, generationSeconds: 0 },
      // 10: null model on prev (r9) -> model-changed FALSE even though r10 has non-null model
      { id: "r10", input: 1_000, cached: 2_000, output: 100, modelId: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", firstTokenSeconds: 1, generationSeconds: 2 },
    ],
    [
      { idx: 0, stepType: 15, createdMs: t0, requestId: "r0" },
      // Intervening compaction row at t0 + 150s
      { idx: 1, stepType: STEP_TYPE_CHECKPOINT, status: 5, createdMs: t0 + 150_000, ckptUsage: { input: 200, output: 50, cached: 500, id7: "c0" } },
      { idx: 2, stepType: 15, createdMs: t0 + 300_000, requestId: "r1" }, // gapSeconds = 150, call distance = 300s
      { idx: 3, stepType: 15, createdMs: t0 + 310_000, requestId: "r2" },
      { idx: 4, stepType: 15, createdMs: t0 + 611_000, requestId: "r3" }, // 301s after r2
      { idx: 5, stepType: 15, createdMs: t0 + 620_000, requestId: "r4" },
      { idx: 6, stepType: 15, createdMs: t0 + 630_000, requestId: "r5" },
      { idx: 7, stepType: 15, createdMs: t0 + 640_000, requestId: "r6" },
      { idx: 8, stepType: 15, createdMs: t0 + 650_000, requestId: "r7" },
      { idx: 9, stepType: 15, createdMs: t0 + 660_000, requestId: "r8" },
      { idx: 10, stepType: 15, createdMs: t0 + 670_000, requestId: "r9" },
      { idx: 11, stepType: 15, createdMs: t0 + 680_000, requestId: "r10" },
    ],
  );

  const reader = new UsageStatsReader(() => path.join(dir, "attr.json"), { roots: [cli] });
  t.after(() => reader.dispose());
  const detail = conversationUsageDetailRpc.output.parse(await reader.conversationDetail(conv));
  const rows = detail.requests;
  assert.equal(rows.length, 12);

  assert.deepEqual(rows[0]!.flags, []);
  assert.equal(rows[0]!.gapSeconds, null);
  assert.deepEqual(rows[1]!.flags, ["compaction"]);
  assert.equal(rows[1]!.responseModel, null);
  assert.equal(rows[1]!.firstTokenSeconds, null);
  assert.equal(rows[1]!.generationSeconds, null);
  assert.equal(rows[1]!.gapSeconds, 150);

  // r1 (index 2): 300s from r0 across compaction, 0.7 -> <0.5, 10000 tokens
  assert.deepEqual(rows[2]!.flags, ["cache-drop"]);
  assert.equal(rows[2]!.gapSeconds, 150);

  // r2 (index 3)
  assert.deepEqual(rows[3]!.flags, []);
  // r3 (index 4): 301s after r2 -> no cache-drop, only model-changed
  assert.deepEqual(rows[4]!.flags, ["model-changed"]);
  // r4 (index 5)
  assert.deepEqual(rows[5]!.flags, []);
  // r5 (index 6): prev was 0.699 < 0.7 -> no cache-drop, only retried
  assert.deepEqual(rows[6]!.flags, ["retried"]);
  // r6 (index 7)
  assert.deepEqual(rows[7]!.flags, []);
  // r7 (index 8): exact 0.5 -> no cache-drop
  assert.deepEqual(rows[8]!.flags, []);
  // r8 (index 9)
  assert.deepEqual(rows[9]!.flags, []);
  // r9 (index 10): 9999 < 10000 -> no cache-drop; error + retried in REQUEST_FLAGS order
  assert.deepEqual(rows[10]!.flags, ["error", "retried"]);
  assert.equal(
    REQUEST_FLAGS.indexOf(rows[10]!.flags[0]!) < REQUEST_FLAGS.indexOf(rows[10]!.flags[1]!),
    true,
  );
  // r10 (index 11): prev responseModel was null -> no model-changed
  assert.deepEqual(rows[11]!.flags, []);
});

test("telemetry.agent subagents: null before snapshot build (non-blocking), aggregates multi-depth descendants after build", async (t) => {
  const dir = tempRoot(t);
  const cli = path.join(dir, "cli");
  const t0 = Date.UTC(2026, 11, 10, 14, 0, 0);

  const rootId = uuid(10);
  const childId = uuid(11);
  const grandChildId = uuid(12);
  const unrelatedId = uuid(13);

  createConvDb(
    path.join(cli, "conversations", `${rootId}.db`),
    [{ id: "m1", input: 1000, cached: 0, output: 100, modelId: "gemini-4-neon", label: "Gemini 4 Neon", generationSeconds: 2 }],
    [{ idx: 0, stepType: 15, createdMs: t0, requestId: "m1" }],
  );
  createConvDb(
    path.join(cli, "conversations", `${childId}.db`),
    [{ id: "c1", input: 500, cached: 500, output: 200, modelId: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", generationSeconds: 2 }],
    [{ idx: 0, stepType: 15, createdMs: t0 + 1000, requestId: "c1" }],
  );
  createConvDb(
    path.join(cli, "conversations", `${grandChildId}.db`),
    [{ id: "gc1", input: 300, cached: 0, output: 100, modelId: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", generationSeconds: 1 }],
    [{ idx: 0, stepType: 15, createdMs: t0 + 2000, requestId: "gc1" }],
  );
  createConvDb(
    path.join(cli, "conversations", `${unrelatedId}.db`),
    [{ id: "u1", input: 9999, cached: 0, output: 1, modelId: "gemini-4-neon", label: "Gemini 4 Neon", generationSeconds: 1 }],
    [{ idx: 0, stepType: 15, createdMs: t0 + 3000, requestId: "u1" }],
  );

  const sumDb = new DatabaseSync(path.join(cli, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, parent_conversation_id TEXT)");
  const ins = sumDb.prepare("INSERT INTO conversation_summaries VALUES(?, ?, ?)");
  ins.run(rootId, "Root", null);
  ins.run(childId, "Child", rootId);
  ins.run(grandChildId, "Grandchild", childId);
  ins.run(unrelatedId, "Unrelated", null);
  sumDb.close();

  const reader = new UsageStatsReader(() => path.join(dir, "attr.json"), { roots: [cli] });
  t.after(() => reader.dispose());

  // Before snapshot built: returns null synchronously without blocking, triggers background build
  const before = reader.subagentTotals(rootId);
  assert.equal(before, null);

  // Wait for background build triggered above to finish, or call summary()
  await reader.summary({ range: "24h" });
  const after = reader.subagentTotals(rootId);
  assert.ok(after);
  assert.equal(after.conversations, 2);
  assert.equal(after.requests, 2);
  assert.equal(after.tokens, 1200 + 400);
  assert.equal(after.pricedRequests, 2);
  assert.ok(after.cost > 0);

  const none = reader.subagentTotals(unrelatedId);
  assert.deepEqual(none, { conversations: 0, requests: 0, tokens: 0, cost: 0, pricedRequests: 0 });
});

test("hiddenUi legacy accounts.json fills nativeContext=true & speed=false and setHiddenUi updates new keys", async (t) => {
  const dir = tempRoot(t);
  const file = path.join(dir, "accounts.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      accounts: [],
      hiddenUi: { account: true, context: false, sidebarUsage: true },
    }),
    "utf8",
  );

  const store = new AccountStore(() => file);
  const loaded = await store.load();
  assert.deepEqual(loaded.hiddenUi, {
    ...DEFAULT_HIDDEN_UI,
    account: true,
    sidebarUsage: true,
    speed: false,
    nativeContext: true,
  });

  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  t.after(async () => {
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });
  const pluginDataDir = path.join(dir, "plugin-data", "antigravity-accounts");
  fs.mkdirSync(pluginDataDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDataDir, "accounts.json"), fs.readFileSync(file, "utf8"));
  await service.setHiddenUi({ speed: true, nativeContext: false });
  const state = await service.state();
  assert.equal(state.hiddenUi.speed, true);
  assert.equal(state.hiddenUi.nativeContext, false);
});

test("AGENT_ID_METADATA_KEY stamping: fire-and-forget on open/create and once on startup for live unarchived Antigravity agents", async (t) => {
  const dir = tempRoot(t);
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
  await service.init();
  const pending = new PendingSwitches(() => false);
  const stamper = new AgentIdStamper(pending);
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  const removers = registerHooks(fakeServer as never, service, pending, undefined, { stamper });
  t.after(async () => {
    for (const r of removers) await r();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  });

  const metadataMap = new Map<string, Record<string, unknown>>([
    ["ag-live-missing", {}],
    ["ag-live-wrong", { [AGENT_ID_METADATA_KEY]: "wrong-id" }],
    ["ag-live-ok", { [AGENT_ID_METADATA_KEY]: "ag-live-ok" }],
    ["ag-closed", {}],
    ["ag-just-closed", {}],
    ["ag-archived", {}],
    ["codex-other", {}],
  ]);
  const statusMap = new Map<string, string>([
    ["ag-live-missing", "idle"],
    ["ag-live-wrong", "running"],
    ["ag-live-ok", "idle"],
    ["ag-closed", "closed"],
    // Simulates an agent that was idle in listAllAgents() but closed before refresh().
    ["ag-just-closed", "closed"],
    ["ag-archived", "closed"],
    ["codex-other", "idle"],
  ]);
  const writes: Array<{ id: string; patch: Record<string, unknown> }> = [];
  let releaseOpenWrite: (() => void) | null = null;

  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "ag-live-missing", provider: "antigravity", status: "idle", archivedAt: null, metadata: metadataMap.get("ag-live-missing") } },
          { agent: { id: "ag-live-wrong", provider: "antigravity/gemini-4-neon", status: "running", archivedAt: null, metadata: metadataMap.get("ag-live-wrong") } },
          { agent: { id: "ag-live-ok", provider: "antigravity", status: "idle", archivedAt: null, metadata: metadataMap.get("ag-live-ok") } },
          { agent: { id: "ag-closed", provider: "antigravity", status: "closed", archivedAt: null, metadata: metadataMap.get("ag-closed") } },
          { agent: { id: "ag-just-closed", provider: "antigravity", status: "idle", archivedAt: null, metadata: metadataMap.get("ag-just-closed") } },
          { agent: { id: "ag-archived", provider: "antigravity", status: "closed", archivedAt: "2026-12-01T00:00:00Z", metadata: metadataMap.get("ag-archived") } },
          { agent: { id: "codex-other", provider: "codex", status: "idle", archivedAt: null, metadata: metadataMap.get("codex-other") } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => ({
          agent: {
            id,
            provider: id === "codex-other" ? "codex" : "antigravity",
            model: "gemini-4-neon",
            status: statusMap.get(id) ?? "idle",
            archivedAt: id === "ag-archived" ? "2026-12-01T00:00:00Z" : null,
            updatedAt: new Date().toISOString(),
            metadata: metadataMap.get(id) ?? {},
          },
        }),
        setMetadata: async (patch: Record<string, unknown>) => {
          if (id === "ag-open-slow") {
            await new Promise<void>((resolve) => {
              releaseOpenWrite = resolve;
            });
          }
          writes.push({ id, patch });
          metadataMap.set(id, { ...(metadataMap.get(id) ?? {}), ...patch });
        },
      }),
    },
  };

  // Startup sweep stamps only loaded (status !== "closed") unarchived Antigravity agents whose value is missing/different.
  stamper.stampAllLiveOnce(fakePaseo as never);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(
    writes.map((w) => [w.id, w.patch[AGENT_ID_METADATA_KEY]]),
    [
      ["ag-live-missing", "ag-live-missing"],
      ["ag-live-wrong", "ag-live-wrong"],
    ],
  );
  assert.equal(metadataMap.get("ag-closed")?.[AGENT_ID_METADATA_KEY], undefined);
  assert.equal(metadataMap.get("ag-just-closed")?.[AGENT_ID_METADATA_KEY], undefined);
  // Calling again does not re-scan.
  stamper.stampAllLiveOnce(fakePaseo as never);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(writes.length, 2);

  // agent.open.before still stamps a closed agent when opened.
  const openHook = hooks.get("agent.open.before")!;
  await openHook(
    {
      request: {
        agentId: "ag-closed",
        provider: "antigravity",
        reason: "resume",
        purpose: "interactive",
        workspaceId: null,
        metadata: {},
        env: {},
      },
    },
    { paseo: fakePaseo },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(metadataMap.get("ag-closed")?.[AGENT_ID_METADATA_KEY], "ag-closed");

  // agent.open.before must NOT await setMetadata (returns immediately even when setMetadata hangs).
  metadataMap.set("ag-open-slow", {});
  await openHook(
    {
      request: {
        agentId: "ag-open-slow",
        provider: "antigravity",
        reason: "resume",
        purpose: "interactive",
        workspaceId: null,
        metadata: {},
        env: {},
      },
    },
    { paseo: fakePaseo },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(releaseOpenWrite, "setMetadata should have been initiated asynchronously");
  (releaseOpenWrite as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(metadataMap.get("ag-open-slow")?.[AGENT_ID_METADATA_KEY], "ag-open-slow");

  // agent.create.after stamps fire-and-forget when missing.
  metadataMap.set("ag-created", {});
  const createAfter = hooks.get("agent.create.after")!;
  await createAfter({ agent: { id: "ag-created", provider: "antigravity", metadata: {} } }, { paseo: fakePaseo });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(metadataMap.get("ag-created")?.[AGENT_ID_METADATA_KEY], "ag-created");
});

test("speed (tok/s) uses output / (firstTokenSeconds + generationSeconds) across lastCall, recent, and averages", async (t) => {
  const dir = tempRoot(t);
  const cli = path.join(dir, "cli");
  const t0 = Date.UTC(2026, 11, 10, 16, 0, 0);
  const conv = uuid(20);

  createConvDb(
    path.join(cli, "conversations", `${conv}.db`),
    [
      // Short streaming tail after long thinking/pre-stream: 11333 / (61.8 + 0.3) ≈ 182.496 tok/s
      {
        id: "s1",
        input: 1_000,
        cached: 0,
        output: 11_333,
        modelId: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        firstTokenSeconds: 61.8,
        generationSeconds: 0.3,
      },
      // generationSeconds === 0 but firstTokenSeconds > 0 -> must still produce non-null speed (200 / 4 = 50)
      {
        id: "s2",
        input: 500,
        cached: 0,
        output: 200,
        modelId: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        firstTokenSeconds: 4,
        generationSeconds: 0,
      },
      // Both firstTokenSeconds === 0 and generationSeconds === 0 -> tps must be null
      {
        id: "s3",
        input: 100,
        cached: 0,
        output: 100,
        modelId: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        firstTokenSeconds: 0,
        generationSeconds: 0,
      },
    ],
    [
      { idx: 0, stepType: 15, createdMs: t0, requestId: "s1" },
      { idx: 1, stepType: 15, createdMs: t0 + 70_000, requestId: "s2" },
      {
        idx: 2,
        stepType: STEP_TYPE_CHECKPOINT,
        status: 5,
        createdMs: t0 + 80_000,
        ckptUsage: { input: 500, output: 999, cached: 0, id7: "c-speed" },
      },
      { idx: 3, stepType: 15, createdMs: t0 + 90_000, requestId: "s3" },
    ],
  );

  const tel = agentTelemetrySchema.parse(
    await readConversationTelemetry(conv, "gemini-4-neon", {}, () => null, cli),
  );
  const expectedS1 = 11_333 / 62.1;
  assert.ok(Math.abs((tel.recent[0]?.tps ?? 0) - expectedS1) < 1e-6);
  assert.equal(tel.recent[1]?.tps, 50);
  assert.equal(tel.recent[2]?.tps, null);
  assert.ok(tel.averages.peakTps !== null && tel.averages.peakTps <= expectedS1 + 1e-9);
  assert.ok(Math.abs(tel.averages.peakTps! - expectedS1) < 1e-6);
  // Compaction output (999) is excluded from averages.tps and recentTps
  const expectedAvg = (11_333 + 200 + 100) / (61.8 + 0.3 + 4);
  assert.ok(Math.abs((tel.averages.tps ?? 0) - expectedAvg) < 1e-6);
  assert.ok(Math.abs((tel.averages.recentTps ?? 0) - expectedAvg) < 1e-6);

  const usage = contextUsageSchema.parse(await readConversationUsage(conv, "gemini-4-neon", {}, cli));
  assert.equal(usage.lastCall?.tps, null); // s3 has 0 + 0

  // Verify lastCall.tps when latest call has generationSeconds === 0 and firstTokenSeconds > 0
  const conv2 = uuid(21);
  createConvDb(
    path.join(cli, "conversations", `${conv2}.db`),
    [
      {
        id: "t1",
        input: 500,
        cached: 0,
        output: 200,
        modelId: "gemini-4-neon",
        label: "Gemini 4 Neon (High)",
        firstTokenSeconds: 4,
        generationSeconds: 0,
      },
    ],
    [{ idx: 0, stepType: 15, createdMs: t0, requestId: "t1" }],
  );
  const usage2 = contextUsageSchema.parse(await readConversationUsage(conv2, "gemini-4-neon", {}, cli));
  assert.equal(usage2.lastCall?.tps, 50);
});
