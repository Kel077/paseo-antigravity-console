import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import {
  DAILY_HISTORY_DAYS,
  UNATTRIBUTED_ACCOUNT_ID,
  isAntigravityProvider,
  type ConversationRequestRow,
  type ConversationUsageDetail,
  type StatsRange,
  type StatsScope,
  type TopConversation,
  type UsageDaily,
  type UsageStats,
  type UsageTotals,
} from "../shared/contracts";
import {
  estimateRequestCost,
  resolveEffectiveRates,
  resolvePricingKey,
  type ModelRates,
} from "../shared/pricing";
import { readSafeRelativeFile } from "./artifacts";
import {
  conversationIdFrom,
  openSqliteReadOnly,
  readStepTimestampsIncremental,
  type StepTimestampCache,
} from "./context";
import { readTranscriptHead } from "./transcriptHead";
import { REAL_CLI_DIR, SHARED_CLI_DIRS, dataDir } from "./paths";
import { decode, int, message, seconds, text } from "./protobuf";
import { parseSwarmMembersJson } from "./subagents";
import type { PaseoApi } from "./types";

/**
 * Aggregates model calls from agy's conversation databases. Each generation record
 * (`gen_metadata`) carries usage (1.4: 2 input, 3 output, 5 cache reads, 7 response id),
 * time to first token (1.11) and streaming time (1.12) as Durations, the model id (1.19),
 * and the display label (1.21). The step that issued the call (`steps.metadata`,
 * 9.7 = response id) carries its start time (1).
 */

interface Generation {
  responseId: string | null;
  modelId: string | null;
  label: string;
  pricingKey: string;
  input: number;
  cached: number;
  output: number;
  firstToken: number;
  generation: number;
}

interface CallRecord extends Generation {
  source: Generation;
  at: number;
  conversationId: string;
  isSubagent: boolean;
  subagentSpawnAt?: number;
}

interface CollectedSnapshot {
  records: CallRecord[];
  parentById: Map<string, string>;
}

interface FileCache {
  ino: number;
  size: number;
  conversationId: string;
  signature: string;
  lastGenIndex: number;
  generations: Generation[];
  steps: StepTimestampCache;
  fallback: number;
}

const COLLECT_CACHE_TTL_MS = 5000;
const LIVE_AGENTS_TTL_MS = 15_000;
const STAT_CONCURRENCY = 16;
const MAX_CACHED_FILES = 5000;
const MAX_ATTRIBUTION_CONVERSATIONS = 10_000;
const MAX_ATTRIBUTION_SPANS = 500;
/** Allows slight async hook dispatch delay (`agent.turn.before`) relative to SQLite step timestamps. */
const TURN_START_SKEW_MS = 2000;
const DAEMON_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

interface BinWindow {
  start: number;
  end: number;
  dayKey: string;
}

const RANGES: Record<StatsRange, { binMs: number; bins: number }> = {
  "24h": { binMs: 3_600_000, bins: 24 },
  "7d": { binMs: 6 * 3_600_000, bins: 28 },
  "30d": { binMs: 86_400_000, bins: 30 },
};

const attributionFile = () => path.join(dataDir(), "conversation-accounts.json");

type SqliteModule = typeof import("node:sqlite");
let sqlite: Promise<SqliteModule | null> | null = null;

function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import("node:sqlite").catch(() => null);
  return sqlite;
}

export interface ConversationMeta {
  title: string | null;
  workspaceName: string | null;
  parentId: string | null;
}

interface SummariesCache {
  signature: string;
  fullLoaded: boolean;
  entries: Map<string, ConversationMeta>;
}

let summariesCache: SummariesCache | null = null;
let summariesBackoffUntil = 0;

function parseWorkspaceName(rawUris: string): string | null {
  try {
    const parsed: unknown = JSON.parse(rawUris);
    const first = Array.isArray(parsed) ? parsed.find((item): item is string => typeof item === "string" && item.length > 0) : null;
    if (!first) return null;
    const decoded = decodeURIComponent(first.replace(/^file:\/\//i, "")).replace(/\/+$/, "");
    const base = path.basename(decoded);
    return base || null;
  } catch {
    return null;
  }
}

/**
 * Reads conversation titles & workspace names from agy's `conversation_summaries.db`.
 * Detects available columns dynamically (degrading gracefully if optional columns are missing),
 * queries only requested IDs when provided, uses read-only connections first, and backs off on SQLITE_BUSY.
 */
export async function readConversationMeta(
  ids?: Iterable<string>,
): Promise<ReadonlyMap<string, ConversationMeta>> {
  const requested = ids ? [...new Set(ids)].filter(Boolean) : null;
  if (requested && requested.length === 0) return new Map();

  const file = path.join(REAL_CLI_DIR, "conversation_summaries.db");
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) return new Map();
  const wal = await fs.stat(`${file}-wal`).catch(() => null);
  const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;

  const sameSignature = Boolean(summariesCache && summariesCache.signature === signature);
  if (sameSignature && summariesCache) {
    if (!requested && summariesCache.fullLoaded) return summariesCache.entries;
    if (requested && requested.every((id) => summariesCache!.entries.has(id))) {
      return summariesCache.entries;
    }
  }

  // Keep previously cached titles intact while backing off after a SQLITE_BUSY/read error.
  if (Date.now() < summariesBackoffUntil) {
    return summariesCache?.entries ?? new Map();
  }

  const module = await loadSqlite();
  if (!module) return summariesCache?.entries ?? new Map();
  let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
  try {
    db = openSqliteReadOnly(module, file);
    const colRows = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
    const cols = new Set(colRows.map((c) => (typeof c.name === "string" ? c.name : "")));
    if (!cols.has("conversation_id")) return summariesCache?.entries ?? new Map();

    const targetCache: SummariesCache = sameSignature && summariesCache
      ? summariesCache
      : { signature, fullLoaded: false, entries: new Map() };

    const selectCols = ["conversation_id"];
    if (cols.has("title")) selectCols.push("title");
    if (cols.has("workspace_uris")) selectCols.push("workspace_uris");
    if (cols.has("parent_conversation_id")) selectCols.push("parent_conversation_id");

    const rows: Array<{
      conversation_id?: unknown;
      title?: unknown;
      workspace_uris?: unknown;
      parent_conversation_id?: unknown;
    }> = [];

    if (requested) {
      const missing = requested.filter((id) => !targetCache.entries.has(id));
      for (let i = 0; i < missing.length; i += 200) {
        const batch = missing.slice(i, i + 200);
        const placeholders = batch.map(() => "?").join(", ");
        const found = db
          .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...batch) as typeof rows;
        rows.push(...found);
        for (const id of batch) {
          if (!targetCache.entries.has(id)) {
            targetCache.entries.set(id, { title: null, workspaceName: null, parentId: null });
          }
        }
      }
    } else {
      const allRows = db.prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`).all() as typeof rows;
      rows.push(...allRows);
      targetCache.fullLoaded = true;
    }

    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
      const workspaceName = typeof row.workspace_uris === "string" ? parseWorkspaceName(row.workspace_uris) : null;
      const parentId =
        typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : null;
      targetCache.entries.set(row.conversation_id, { title, workspaceName, parentId });
    }
    summariesCache = targetCache;
    return targetCache.entries;
  } catch {
    summariesBackoffUntil = Date.now() + 10_000;
    return summariesCache?.entries ?? new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

function parseGeneration(data: Uint8Array): Generation | null {
  const root = decode(data);
  const request = message(root, [1]);
  const usage = message(request, [4]);
  if (!usage) return null;
  const input = int(usage, 2);
  const output = int(usage, 3);
  const cached = int(usage, 5);
  if (input + output + cached === 0) return null;
  const modelId = text(request, 19)?.trim() || text(message(root, [3]), 28)?.trim() || null;
  const rawLabel =
    text(request, 21) ?? text(message(root, [3]), 28) ?? text(request, 19) ?? "Unknown model";
  const label = rawLabel.trim() || "Unknown model";
  return {
    responseId: text(usage, 7),
    modelId,
    label,
    pricingKey: resolvePricingKey(modelId, label),
    input,
    cached,
    output,
    firstToken: seconds(message(request, [11])),
    generation: seconds(message(request, [12])),
  };
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    input: 0,
    cached: 0,
    output: 0,
    generationSeconds: 0,
    firstTokenSeconds: 0,
    cost: 0,
    pricedRequests: 0,
  };
}

function add(totals: UsageTotals, record: CallRecord, requestCost: number | null): void {
  totals.requests += 1;
  totals.input += record.input;
  totals.cached += record.cached;
  totals.output += record.output;
  totals.generationSeconds += record.generation;
  totals.firstTokenSeconds += record.firstToken;
  if (requestCost !== null) {
    totals.cost += requestCost;
    totals.pricedRequests += 1;
  }
}

/**
 * Builds local-calendar-aligned bins so daylight-saving transitions never shift midnight/6-hour
 * boundaries to 01:00 or 23:00 (which otherwise breaks day labels and hides X-axis ticks).
 */
export function buildCalendarBins(now: number, range: StatsRange): BinWindow[] {
  const { binMs, bins: count } = RANGES[range];
  const anchor = new Date(now);
  if (range === "30d") {
    const year = anchor.getFullYear();
    const month = anchor.getMonth();
    const day = anchor.getDate();
    return Array.from({ length: count }, (_, index) => {
      const offset = index - (count - 1);
      const start = new Date(year, month, day + offset, 0, 0, 0, 0).getTime();
      const end = new Date(year, month, day + offset + 1, 0, 0, 0, 0).getTime();
      return { start, end, dayKey: dayKey(start) };
    });
  }
  if (range === "7d") {
    const year = anchor.getFullYear();
    const month = anchor.getMonth();
    const day = anchor.getDate();
    const slot = Math.floor(anchor.getHours() / 6);
    const currentIndex = day * 4 + slot;
    return Array.from({ length: count }, (_, index) => {
      const target = currentIndex - (count - 1 - index);
      const targetDay = Math.floor(target / 4);
      const targetSlot = ((target % 4) + 4) % 4;
      const next = target + 1;
      const nextDay = Math.floor(next / 4);
      const nextSlot = ((next % 4) + 4) % 4;
      const start = new Date(year, month, targetDay, targetSlot * 6, 0, 0, 0).getTime();
      const end = new Date(year, month, nextDay, nextSlot * 6, 0, 0, 0).getTime();
      return { start, end, dayKey: dayKey(start) };
    });
  }
  // 24h: walk back 24 real hours from the current hour start so spring/fall DST hours stay monotonic.
  const currentHour = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), anchor.getHours(), 0, 0, 0).getTime();
  return Array.from({ length: count }, (_, index) => {
    const start = currentHour - (count - 1 - index) * binMs;
    return { start, end: start + binMs, dayKey: dayKey(start) };
  });
}

/** "2026-11-23" in the daemon's local calendar. */
function dayKey(at: number): string {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function findBinIndex(bins: readonly BinWindow[], at: number): number {
  let lo = 0;
  let hi = bins.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const bin = bins[mid]!;
    if (at < bin.start) hi = mid - 1;
    else if (at >= bin.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export interface StatsFilter {
  range: StatsRange;
  scope?: StatsScope;
  accountId?: string;
  model?: string;
}

interface AccountSpan {
  accountId: string;
  since: number;
}

export class UsageStatsReader {
  private readonly files = new Map<string, FileCache>();
  private readonly subagentFlags = new Map<string, {
    ino: number; size: number; mtimeMs: number; complete: boolean; isSubagent: boolean; parentId: string | null;
  }>();
  private readonly swarmMemberCache = new Map<string, { mtimeMs: number; size: number; members: string[] }>();
  private readonly costs = new WeakMap<Generation, { signature: string; at: number; cost: number | null }>();
  /** Raw timestamped account observations, compacted only outside the reorder window. */
  private readonly conversationAccounts = new Map<string, { spans: AccountSpan[]; watermark: number }>();
  /** Preserves display labels for accounts that were later removed so historical stats avoid raw IDs. */
  private readonly accountLabels = new Map<string, string>();
  private running: Promise<CollectedSnapshot> | null = null;
  private cachedSnapshot: { at: number; snapshot: CollectedSnapshot } | null = null;
  private liveAgentsCache: {
    at: number;
    entries: Map<string, { agentId: string; title: string | null; running: boolean; activityAt: number }>;
  } | null = null;
  private loadedAttribution = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private saveSeq = 0;
  private saving = false;
  private disposed = false;
  private readonly attributionPath: () => string;

  constructor(attributionPath: () => string = attributionFile) {
    this.attributionPath = attributionPath;
  }

  private loadAttribution(): void {
    if (this.loadedAttribution) return;
    this.loadedAttribution = true;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.attributionPath(), "utf8")) as Record<string, unknown>;
      const entries =
        raw && typeof raw === "object" && raw.__labels && typeof raw.__labels === "object" && !Array.isArray(raw.__labels)
          ? raw
          : raw;
      if (entries && typeof entries.__labels === "object" && entries.__labels && !Array.isArray(entries.__labels)) {
        for (const [accId, label] of Object.entries(entries.__labels as Record<string, unknown>)) {
          if (accId && typeof label === "string" && label.trim()) this.accountLabels.set(accId, label.trim());
        }
      }
      for (const [conversationId, value] of Object.entries(entries)) {
        if (conversationId === "__labels") continue;
        if (typeof value === "string" && value) {
          this.conversationAccounts.set(conversationId, { spans: [{ accountId: value, since: 0 }], watermark: -1 });
        } else {
          const history = value as { spans?: unknown; watermark?: unknown } | null;
          const list = Array.isArray(value) ? value : history?.spans;
          if (!Array.isArray(list)) continue;
          const watermark = history?.watermark;
          const spans = list.filter((span): span is AccountSpan =>
            span && typeof span.accountId === "string" && (span.accountId !== "" || span.since === 0) &&
            Number.isFinite(span.since));
          if (spans.length) {
            spans.sort((a, b) => a.since - b.since);
            this.conversationAccounts.set(conversationId, {
              spans, watermark: typeof watermark === "number" && Number.isFinite(watermark) ? watermark : -1,
            });
          }
        }
      }
    } catch {
      // No attribution file yet.
    }
  }

  /** Resolves the account active for `conversationId` at timestamp `at`. */
  private accountForCall(conversationId: string, at: number): string | null {
    const spans = this.conversationAccounts.get(conversationId)?.spans;
    if (!spans || spans.length === 0) return null;
    let chosen: string | null = null;
    for (const span of spans) {
      if (span.since <= at) chosen = span.accountId;
      else break;
    }
    if (chosen !== null) return chosen || null;
    const first = spans[0]!;
    if (first.accountId && first.since - TURN_START_SKEW_MS <= at) return first.accountId;
    return null;
  }

  /** Resolves the account for a call, walking up subagent / swarm parent chains when needed. */
  private accountForConversationCall(
    conversationId: string,
    at: number,
    parentById: ReadonlyMap<string, string>,
    fallbackAt?: number,
  ): string | null {
    const own = this.accountForCall(conversationId, at);
    if (own) return own;
    const visited = new Set<string>([conversationId.toLowerCase()]);
    let current = parentById.get(conversationId.toLowerCase());
    for (let depth = 0; depth < 8 && current; depth += 1) {
      const key = current.toLowerCase();
      if (visited.has(key)) break;
      visited.add(key);
      const exact = this.accountForCall(current, at);
      if (exact) return exact;
      if (fallbackAt !== undefined) {
        const atSpawn = this.accountForCall(current, fallbackAt);
        if (atSpawn) return atSpawn;
      }
      current = parentById.get(key);
    }
    return null;
  }

  /** Records the account running a conversation from `at` onward without rewriting earlier turns. */
  recordConversationAccount(conversationId: string, accountId: string, at = Date.now(), accountLabel?: string): void {
    if (this.disposed || !conversationId || !accountId || !Number.isFinite(at) || at < 0) return;
    this.loadAttribution();
    if (accountLabel && accountLabel.trim()) {
      this.accountLabels.set(accountId, accountLabel.trim());
    }
    const history = this.conversationAccounts.get(conversationId);
    let watermark = history?.watermark ?? -1;
    if (at <= watermark) return;
    const observations = history?.spans ?? [];
    // Earlier transitions were discarded, so a late observation cannot establish their extent.
    if (observations[0]?.accountId === "" && observations[1] && at < observations[1].since) return;
    const next = observations.findIndex((point) => point.since >= at);
    const index = next < 0 ? observations.length : next;
    const replace = observations[index]?.since === at;
    if (replace && observations[index]?.accountId === accountId) {
      // Refresh LRU recency even when the span didn't change.
      if (history) {
        this.conversationAccounts.delete(conversationId);
        this.conversationAccounts.set(conversationId, history);
      }
      return;
    }
    observations.splice(index, replace ? 1 : 0, { accountId, since: at });
    // A delayed batch may be replaying older event times. Keep its reorder window too.
    const cutoff = Math.min(at, Date.now()) - 10 * 60_000;
    const retained = observations.filter((point, i) => {
      if (point.since >= cutoff || observations[i - 1]?.accountId !== point.accountId) return true;
      watermark = Math.max(watermark, point.since);
      return false;
    });
    if (retained.length > MAX_ATTRIBUTION_SPANS) {
      const dropped = retained.splice(0, retained.length - (MAX_ATTRIBUTION_SPANS - 1), { accountId: "", since: 0 });
      watermark = Math.max(watermark, dropped[dropped.length - 1]!.since);
    }
    // True LRU: re-insert at the tail so long-lived active sessions are never evicted ahead of idle ones.
    this.conversationAccounts.delete(conversationId);
    this.conversationAccounts.set(conversationId, { spans: retained, watermark });
    while (this.conversationAccounts.size > MAX_ATTRIBUTION_CONVERSATIONS) {
      const oldest = this.conversationAccounts.keys().next().value;
      if (oldest) this.conversationAccounts.delete(oldest);
      else break;
    }
    // Note: account attribution is resolved dynamically on read, so no need to invalidate the file scan cache.
    this.scheduleSaveAttribution();
  }

  private scheduleSaveAttribution(): void {
    if (this.disposed || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.disposed) void this.saveAttribution();
    }, 2000);
  }

  private async saveAttribution(sync = false): Promise<void> {
    if (this.disposed && !sync) return;
    const file = this.attributionPath();
    const seq = ++this.saveSeq;
    const temp = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`;
    this.saving = true;
    try {
      const serialized: Record<string, unknown> = Object.fromEntries(this.conversationAccounts);
      if (this.accountLabels.size > 0) {
        serialized.__labels = Object.fromEntries(this.accountLabels);
      }
      const body = JSON.stringify(serialized);
      if (sync) {
        fsSync.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fsSync.writeFileSync(temp, body, { mode: 0o600 });
      } else {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, body, { mode: 0o600 });
        // A newer timer or dispose() may already have published a later snapshot.
        if (seq !== this.saveSeq || this.disposed) {
          await fs.rm(temp, { force: true });
          return;
        }
      }
      fsSync.renameSync(temp, file);
    } catch (error) {
      console.error("antigravity-accounts: could not save conversation attribution", error);
      await fs.rm(temp, { force: true }).catch(() => undefined);
    } finally {
      if (seq === this.saveSeq) this.saving = false;
    }
  }

  private async conversationLineage(conversationId: string): Promise<{ isSubagent: boolean; parentId: string | null }> {
    const file = path.join(REAL_CLI_DIR, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    const stat = await fs.stat(file).catch(() => null);
    if (!stat) {
      this.subagentFlags.delete(conversationId);
      return { isSubagent: false, parentId: null };
    }
    const cached = this.subagentFlags.get(conversationId);
    if (cached?.ino === stat.ino) {
      if (cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        return { isSubagent: cached.isSubagent, parentId: cached.parentId };
      }
      if (cached.complete && stat.size > cached.size) {
        cached.size = stat.size;
        cached.mtimeMs = stat.mtimeMs;
        return { isSubagent: cached.isSubagent, parentId: cached.parentId };
      }
    }
    const { complete, isSubagent, sender } = await readTranscriptHead(file);
    this.subagentFlags.set(conversationId, {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      complete,
      isSubagent,
      parentId: sender,
    });
    return { isSubagent, parentId: sender };
  }

  /** Reads worker conversation IDs listed in a parent conversation's `swarm/members.json`, cached by stat. */
  private async swarmWorkersOf(conversationId: string): Promise<readonly string[]> {
    const brain = path.join(REAL_CLI_DIR, "brain", conversationId);
    const file = path.join(brain, ".system_generated", "swarm", "members.json");
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) {
      this.swarmMemberCache.delete(conversationId);
      return [];
    }
    const cached = this.swarmMemberCache.get(conversationId);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.members;
    }
    try {
      const raw = await readSafeRelativeFile(
        brain,
        [".system_generated", "swarm", "members.json"],
        256 * 1024,
        { allowDotSegments: true, rejectIfTooLarge: true },
      );
      if (raw.tooLarge) return [];
      const parsed = parseSwarmMembersJson(raw.buffer.toString("utf8"), conversationId);
      const members = [...parsed.values()].map((entry) => entry.id);
      this.swarmMemberCache.set(conversationId, { mtimeMs: stat.mtimeMs, size: stat.size, members });
      return members;
    } catch {
      return [];
    }
  }

  private async readFile(
    file: string,
    conversationId: string,
    signature: string,
    stat: fsSync.Stats,
  ): Promise<FileCache | null> {
    const module = await loadSqlite();
    if (!module) return null;
    let previous = this.files.get(file);
    if (previous && (previous.ino !== stat.ino || stat.size < previous.size)) previous = undefined;
    let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
    try {
      db = openSqliteReadOnly(module, file);
      db.exec("BEGIN");
      if (previous) {
        const max = db.prepare("SELECT MAX(idx) AS maxIdx FROM gen_metadata").get();
        if (Number(max?.maxIdx ?? -1) < previous.lastGenIndex) previous = undefined;
      }
      const nextGenerations = previous?.generations ?? [];
      let nextLastGenIndex = previous?.lastGenIndex ?? -1;
      const appended: Generation[] = [];
      // Generation records are written once per call, so only new rows need reading.
      const rows = db
        .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
        .all(nextLastGenIndex) as Array<{ idx: number; data: Uint8Array | null }>;
      for (const row of rows) {
        nextLastGenIndex = Math.max(nextLastGenIndex, row.idx);
        if (!row.data) continue;
        const generation = parseGeneration(new Uint8Array(row.data));
        if (generation) appended.push(generation);
      }
      // Incrementally read new `steps` rows only when new generations arrived or timestamps were missing.
      const prev = previous;
      const needsSteps =
        !prev ||
        rows.length > 0 ||
        prev.generations.some((generation) => generation.responseId !== null && !prev.steps.started.has(generation.responseId));
      const steps = needsSteps ? readStepTimestampsIncremental(db, prev?.steps).cache : prev.steps;
      for (const generation of appended) nextGenerations.push(generation);
      const next: FileCache = {
        ino: stat.ino,
        size: stat.size,
        conversationId,
        signature,
        lastGenIndex: nextLastGenIndex,
        generations: nextGenerations,
        steps,
        fallback: previous?.fallback ?? (stat.birthtimeMs || stat.mtimeMs),
      };
      this.files.delete(file);
      this.files.set(file, next);
      while (this.files.size > MAX_CACHED_FILES) {
        const oldest = this.files.keys().next().value;
        if (oldest) this.files.delete(oldest);
        else break;
      }
      return next;
    } catch (error) {
      console.error(`antigravity-accounts: could not read usage from ${path.basename(file)}`, error);
      return previous ?? null;
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
  }

  private async collect(): Promise<CollectedSnapshot> {
    this.loadAttribution();
    const dir = path.join(REAL_CLI_DIR, SHARED_CLI_DIRS[0]);
    const brainRoot = path.join(REAL_CLI_DIR, "brain");
    const [rawNames, rawBrainDirs] = await Promise.all([
      fs.readdir(dir).catch(() => [] as string[]),
      fs.readdir(brainRoot).catch(() => [] as string[]),
    ]);
    const names = rawNames.filter((name) => /^[0-9a-f-]{36}\.db$/i.test(name));
    if (names.length === 0) return { records: [], parentById: new Map() };
    const brainExists = new Set(rawBrainDirs);

    const statEntries = await mapConcurrent(names, STAT_CONCURRENCY, async (name) => {
      const conversationId = name.slice(0, -3);
      const file = path.join(dir, name);
      const [stat, wal] = await Promise.all([
        fs.stat(file).catch(() => null),
        fs.stat(`${file}-wal`).catch(() => null),
      ]);
      if (!stat) return null;
      return {
        conversationId,
        file,
        stat,
        signature: `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`,
      };
    });
    const loaded: Array<{ conversationId: string; cache: FileCache; isSubagent: boolean; parentId: string | null }> = [];
    const parentById = new Map<string, string>();
    const orphanSubagents: string[] = [];
    const seen = new Set<string>();
    let dbReads = 0;
    const candidates: Array<{ conversationId: string; cache: FileCache }> = [];
    for (const entry of statEntries) {
      if (!entry) continue;
      const { conversationId, file, stat, signature } = entry;
      seen.add(file);
      let cache = this.files.get(file);
      if (!cache || cache.signature !== signature) {
        if (dbReads > 0) await new Promise<void>((resolve) => setImmediate(resolve));
        dbReads += 1;
        cache = (await this.readFile(file, conversationId, signature, stat)) ?? undefined;
      }
      if (!cache) continue;
      candidates.push({ conversationId, cache });
    }

    // Only stat transcript heads for conversations that actually have a brain directory (avoids thousands of ENOENTs).
    const lineages = await mapConcurrent(candidates, STAT_CONCURRENCY, async ({ conversationId }) => {
      if (!brainExists.has(conversationId)) {
        this.subagentFlags.delete(conversationId);
        return { isSubagent: false, parentId: null };
      }
      return this.conversationLineage(conversationId);
    });
    for (let i = 0; i < candidates.length; i += 1) {
      const { conversationId, cache } = candidates[i]!;
      const lineage = lineages[i]!;
      if (lineage.parentId) parentById.set(conversationId.toLowerCase(), lineage.parentId);
      else if (lineage.isSubagent) orphanSubagents.push(conversationId);
      loaded.push({ conversationId, cache, isSubagent: lineage.isSubagent, parentId: lineage.parentId });
    }

    if (orphanSubagents.length > 0) {
      const metaMap = await readConversationMeta(orphanSubagents);
      const stillMissing = new Set<string>();
      for (const id of orphanSubagents) {
        const parentId = metaMap.get(id)?.parentId;
        if (parentId) parentById.set(id.toLowerCase(), parentId);
        else stillMissing.add(id.toLowerCase());
      }
      if (stillMissing.size > 0) {
        const parents = loaded
          .filter((item) => !item.isSubagent && brainExists.has(item.conversationId))
          .map((item) => item.conversationId);
        const memberLists = await mapConcurrent(parents, STAT_CONCURRENCY, async (parentId) => ({
          parentId,
          members: await this.swarmWorkersOf(parentId),
        }));
        for (const { parentId, members } of memberLists) {
          for (const workerId of members) {
            const key = workerId.toLowerCase();
            if (stillMissing.has(key) && !parentById.has(key)) {
              parentById.set(key, parentId);
            }
          }
        }
      }
    }
    const records: CallRecord[] = [];
    for (const { conversationId, cache, isSubagent } of loaded) {
      // Earliest step timestamp for a subagent/worker, used when an async child finishes after the parent's turn.
      let subagentSpawnAt: number | undefined;
      if (isSubagent && cache.steps.started.size > 0) {
        let earliest = Infinity;
        for (const ts of cache.steps.started.values()) {
          if (ts < earliest) earliest = ts;
        }
        if (Number.isFinite(earliest)) subagentSpawnAt = earliest;
      }
      // A call whose step is missing takes the time of the call before it.
      let last = cache.fallback;
      for (const generation of cache.generations) {
        const at = (generation.responseId && cache.steps.started.get(generation.responseId)) || last;
        last = at;
        records.push({ ...generation, source: generation, at, conversationId, isSubagent, subagentSpawnAt });
      }
    }
    for (const file of this.files.keys()) {
      if (!seen.has(file)) {
        const removed = this.files.get(file);
        if (removed) {
          this.subagentFlags.delete(removed.conversationId);
          this.swarmMemberCache.delete(removed.conversationId);
        }
        this.files.delete(file);
      }
    }
    return { records, parentById };
  }

  private snapshot(): Promise<CollectedSnapshot> {
    if (this.cachedSnapshot && Date.now() - this.cachedSnapshot.at < COLLECT_CACHE_TTL_MS) {
      return Promise.resolve(this.cachedSnapshot.snapshot);
    }
    // Concurrent requests share one scan.
    if (!this.running) {
      const task = this.collect()
        .then((snapshot) => {
          this.cachedSnapshot = { at: Date.now(), snapshot };
          return snapshot;
        })
        .finally(() => {
          if (this.running === task) this.running = null;
        });
      this.running = task;
    }
    return this.running;
  }

  private resolveAccountLabel(accountId: string, labelOf: (id: string) => string): string {
    const live = labelOf(accountId);
    if (live && live !== accountId) {
      this.accountLabels.set(accountId, live);
      return live;
    }
    return this.accountLabels.get(accountId) ?? live;
  }

  /** Map of pricingKey → display label for models observed in local conversation databases. */
  async seenPricingModels(): Promise<Map<string, string>> {
    const { records } = await this.snapshot();
    const seen = new Map<string, string>();
    for (const record of records) {
      if (!seen.has(record.pricingKey)) {
        seen.set(record.pricingKey, record.label.replace(/\s*\([^()]+\)\s*$/, "").trim() || record.label);
      }
    }
    return seen;
  }

  /** Single-conversation exact per-request cost summary (shared by subagent views to match stats page). */
  async conversationCost(
    conversationId: string,
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): Promise<{ cost: number | null; pricedRequests: number; unpricedRequests: number } | null> {
    const dir = path.join(REAL_CLI_DIR, SHARED_CLI_DIRS[0]);
    const file = path.join(dir, `${conversationId}.db`);
    const [stat, wal] = await Promise.all([
      fs.stat(file).catch(() => null),
      fs.stat(`${file}-wal`).catch(() => null),
    ]);
    if (!stat?.isFile()) return null;
    const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
    let cache = this.files.get(file);
    if (!cache || cache.signature !== signature) {
      cache = (await this.readFile(file, conversationId, signature, stat)) ?? undefined;
    }
    if (!cache) return null;
    const pricingSig = JSON.stringify(customPricing);
    let cost = 0;
    let pricedRequests = 0;
    let unpricedRequests = 0;
    let last = cache.fallback;
    for (const generation of cache.generations) {
      const at = (generation.responseId && cache.steps.started.get(generation.responseId)) || last;
      last = at;
      const c = this.requestCost({ ...generation, source: generation, at, conversationId, isSubagent: false }, pricingSig, customPricing);
      if (c !== null) {
        cost += c;
        pricedRequests += 1;
      } else {
        unpricedRequests += 1;
      }
    }
    return { cost: pricedRequests > 0 ? cost : null, pricedRequests, unpricedRequests };
  }

  /** Per-request usage & pricing audit breakdown for a single conversation or subagent. */
  async conversationDetail(
    conversationId: string,
    labelOf: (accountId: string) => string = (id) => id,
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): Promise<ConversationUsageDetail> {
    this.loadAttribution();
    const dir = path.join(REAL_CLI_DIR, SHARED_CLI_DIRS[0]);
    const file = path.join(dir, `${conversationId}.db`);
    const [stat, wal, metaMap] = await Promise.all([
      fs.stat(file).catch(() => null),
      fs.stat(`${file}-wal`).catch(() => null),
      readConversationMeta([conversationId]),
    ]);
    const meta = metaMap.get(conversationId);
    // Start from the aggregate snapshot's parentById graph (which includes swarm/members.json edges)
    // and extend up to 8 hops so per-request audit matches summary attribution identically.
    const snap = await this.snapshot().catch(() => null);
    const parentById = new Map<string, string>(snap?.parentById ?? []);
    const visitedChain = new Set<string>([conversationId.toLowerCase()]);
    let cursorId: string | null = conversationId;
    for (let hop = 0; hop < 8 && cursorId; hop += 1) {
      const cursorKey = cursorId.toLowerCase();
      let parentId: string | null = parentById.get(cursorKey) ?? null;
      if (!parentId) {
        if (hop === 0) {
          parentId = meta?.parentId ?? null;
        } else {
          const nextMeta = await readConversationMeta([cursorId]);
          parentId = nextMeta.get(cursorId)?.parentId ?? null;
        }
        if (!parentId) {
          const lineage = await this.conversationLineage(cursorId);
          parentId = lineage.parentId;
        }
      }
      if (!parentId) break;
      const parentKey = parentId.toLowerCase();
      if (visitedChain.has(parentKey)) break;
      parentById.set(cursorKey, parentId);
      visitedChain.add(parentKey);
      cursorId = parentId;
    }
    const totals = emptyTotals();
    const requests: ConversationRequestRow[] = [];
    let unpricedRequests = 0;
    if (stat?.isFile()) {
      const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
      let cache = this.files.get(file);
      if (!cache || cache.signature !== signature) {
        cache = (await this.readFile(file, conversationId, signature, stat)) ?? undefined;
      }
      if (cache) {
        let subagentSpawnAt: number | undefined;
        if (parentById.has(conversationId.toLowerCase()) && cache.steps.started.size > 0) {
          let earliest = Infinity;
          for (const ts of cache.steps.started.values()) if (ts < earliest) earliest = ts;
          if (Number.isFinite(earliest)) subagentSpawnAt = earliest;
        }
        let last = cache.fallback;
        for (const generation of cache.generations) {
          const at = (generation.responseId && cache.steps.started.get(generation.responseId)) || last;
          last = at;
          const accId = this.accountForConversationCall(conversationId, at, parentById, subagentSpawnAt);
          const rates = resolveEffectiveRates(generation.pricingKey, at, customPricing);
          const cost = rates ? estimateRequestCost(generation, rates) : null;
          const totalInput = generation.input + generation.cached;
          const longContext = Boolean(rates?.longContextThreshold && totalInput > rates.longContextThreshold);
          add(totals, { ...generation, source: generation, at, conversationId, isSubagent: false }, cost);
          if (cost === null) unpricedRequests += 1;
          requests.push({
            timestamp: at,
            model: generation.label,
            pricingKey: generation.pricingKey,
            accountId: accId,
            accountLabel: accId ? this.resolveAccountLabel(accId, labelOf) : null,
            input: generation.input,
            cached: generation.cached,
            output: generation.output,
            cost,
            priced: cost !== null,
            longContext,
          });
        }
      }
    }
    return {
      conversationId,
      title: meta?.title ?? null,
      workspaceName: meta?.workspaceName ?? null,
      timeZone: DAEMON_TIME_ZONE,
      totals,
      unpricedRequests,
      requests,
    };
  }

  private requestCost(record: CallRecord, signature: string, pricing: Readonly<Record<string, ModelRates>>): number | null {
    const cached = this.costs.get(record.source);
    if (cached?.signature === signature && cached.at === record.at) return cached.cost;
    const rates = resolveEffectiveRates(record.pricingKey, record.at, pricing);
    const cost = rates ? estimateRequestCost(record, rates) : null;
    this.costs.set(record.source, { signature, at: record.at, cost });
    return cost;
  }

  async summary(
    filter: StatsFilter,
    labelOf: (accountId: string) => string = (id) => id,
    customPricing: Readonly<Record<string, ModelRates>> = {},
    paseo?: PaseoApi,
  ): Promise<UsageStats> {
    const { range, scope = "all", accountId, model } = filter;
    const { binMs } = RANGES[range];
    const now = Date.now();
    const windows = buildCalendarBins(now, range);
    const firstStart = windows[0]!.start;
    const lastEnd = Math.max(windows[windows.length - 1]!.end, now + 60_000);
    const bins = windows.map((window) => ({
      start: window.start,
      end: window.end,
      dayKey: window.dayKey,
      ...emptyTotals(),
    }));
    const totals = emptyTotals();
    const breakdown = { main: emptyTotals(), subagent: emptyTotals() };
    const models = new Map<string, { totals: UsageTotals; pricingKey: string }>();
    const accounts = new Map<string, { totals: UsageTotals; conversations: Set<string> }>();
    const conversations = new Map<
      string,
      {
        totals: UsageTotals;
        isSubagent: boolean;
        accountIds: Set<string | null>;
        lastAt: number;
        modelCounts: Map<string, number>;
      }
    >();

    const { records, parentById } = await this.snapshot();
    const signature = JSON.stringify(customPricing);
    for (const record of records) {
      if (record.at < firstStart || record.at > lastEnd) continue;

      // Estimate this request's API cost using its exact token counts, prompt tier, and timestamp.
      const cost = this.requestCost(record, signature, customPricing);
      const recordAccountId = this.accountForConversationCall(
        record.conversationId,
        record.at,
        parentById,
        record.subagentSpawnAt,
      );

      // Track per-account totals respecting scope and selected model so account rows match the top tiles.
      if ((scope === "all" || (scope === "subagent") === record.isSubagent) && (!model || record.label === model)) {
        const bucketId = recordAccountId ?? UNATTRIBUTED_ACCOUNT_ID;
        let entry = accounts.get(bucketId);
        if (!entry) {
          entry = { totals: emptyTotals(), conversations: new Set() };
          accounts.set(bucketId, entry);
        }
        add(entry.totals, record, cost);
        entry.conversations.add(record.conversationId);
      }

      if (accountId) {
        const matchesAccount =
          accountId === UNATTRIBUTED_ACCOUNT_ID ? recordAccountId === null : recordAccountId === accountId;
        if (!matchesAccount) continue;
      }

      // Track main vs subagent split within the selected range & account.
      add(record.isSubagent ? breakdown.subagent : breakdown.main, record, cost);

      if (scope === "main" && record.isSubagent) continue;
      if (scope === "subagent" && !record.isSubagent) continue;

      // Keep full per-model table within range/account/scope so clicking a model row can toggle filtering.
      let modelEntry = models.get(record.label);
      if (!modelEntry) {
        modelEntry = { totals: emptyTotals(), pricingKey: record.pricingKey };
        models.set(record.label, modelEntry);
      }
      add(modelEntry.totals, record, cost);

      if (model && record.label !== model) continue;

      const index = findBinIndex(windows, record.at);
      if (index >= 0) add(bins[index]!, record, cost);
      else if (record.at >= windows[windows.length - 1]!.start) add(bins[bins.length - 1]!, record, cost);
      add(totals, record, cost);

      let conv = conversations.get(record.conversationId);
      if (!conv) {
        conv = {
          totals: emptyTotals(),
          isSubagent: record.isSubagent,
          accountIds: new Set(),
          lastAt: record.at,
          modelCounts: new Map(),
        };
        conversations.set(record.conversationId, conv);
      }
      add(conv.totals, record, cost);
      if (record.at > conv.lastAt) conv.lastAt = record.at;
      conv.accountIds.add(recordAccountId);
      conv.modelCounts.set(record.label, (conv.modelCounts.get(record.label) ?? 0) + 1);
    }

    // Select top 15 across each ranking metric (cost, tokens, requests) and merge their union so
    // switching sort tabs in the UI always shows the true top 15 across the entire filtered set.
    const allConvEntries = [...conversations.entries()];
    const topIds = new Set<string>();
    const totalTokensOf = (t: UsageTotals) => t.input + t.cached + t.output;
    for (const cmp of [
      (a: (typeof allConvEntries)[number], b: (typeof allConvEntries)[number]) =>
        b[1].totals.cost - a[1].totals.cost || totalTokensOf(b[1].totals) - totalTokensOf(a[1].totals) || b[1].totals.requests - a[1].totals.requests,
      (a: (typeof allConvEntries)[number], b: (typeof allConvEntries)[number]) =>
        totalTokensOf(b[1].totals) - totalTokensOf(a[1].totals) || b[1].totals.cost - a[1].totals.cost || b[1].totals.requests - a[1].totals.requests,
      (a: (typeof allConvEntries)[number], b: (typeof allConvEntries)[number]) =>
        b[1].totals.requests - a[1].totals.requests || b[1].totals.cost - a[1].totals.cost || totalTokensOf(b[1].totals) - totalTokensOf(a[1].totals),
    ]) {
      for (const [id] of [...allConvEntries].sort(cmp).slice(0, 15)) topIds.add(id);
    }

    const fetchLiveAgents = async () => {
      if (!paseo || topIds.size === 0) {
        return new Map<string, { agentId: string; title: string | null; running: boolean; activityAt: number }>();
      }
      if (this.liveAgentsCache && Date.now() - this.liveAgentsCache.at < LIVE_AGENTS_TTL_MS) {
        return this.liveAgentsCache.entries;
      }
      const map = new Map<string, { agentId: string; title: string | null; running: boolean; activityAt: number }>();
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      while (true) {
        const res = await paseo.agents
          .list({ page: cursor ? { limit: 200, cursor } : { limit: 200 } })
          .catch(() => null);
        if (!res) break;
        for (const { agent } of res.entries) {
          if (agent.archivedAt || !isAntigravityProvider(agent.provider)) continue;
          const convId = conversationIdFrom(agent.persistence);
          if (!convId) continue;
          const running = agent.status === "running" || agent.status === "initializing";
          const activityAt = Math.max(Date.parse(agent.updatedAt ?? "") || 0,
            Date.parse(agent.lastUserMessageAt ?? "") || 0, Date.parse(agent.createdAt ?? "") || 0);
          const prev = map.get(convId);
          if (!prev || (running && !prev.running) || (running === prev.running && activityAt >= prev.activityAt)) {
            map.set(convId, { agentId: agent.id, title: agent.title?.trim() || null, running, activityAt });
          }
        }
        const nextCursor = res.pageInfo?.nextCursor ?? null;
        if (!nextCursor || !res.pageInfo?.hasMore || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      this.liveAgentsCache = { at: Date.now(), entries: map };
      return map;
    };

    const [metaByConv, liveByConv] = await Promise.all([
      topIds.size > 0 ? readConversationMeta(topIds) : Promise.resolve(new Map<string, ConversationMeta>()),
      fetchLiveAgents(),
    ]);

    const topConversations: TopConversation[] = [...topIds]
      .map((conversationId) => {
        const entry = conversations.get(conversationId)!;
        const meta = metaByConv.get(conversationId);
        const live = liveByConv.get(conversationId);
        let primaryModel: string | null = null;
        let maxCount = 0;
        for (const [label, count] of entry.modelCounts) {
          if (count > maxCount) {
            maxCount = count;
            primaryModel = label;
          }
        }
        const mixedAccounts = entry.accountIds.size > 1;
        const singleAccount = entry.accountIds.size === 1 ? [...entry.accountIds][0]! : null;
        return {
          conversationId,
          title: live?.title ?? meta?.title ?? null,
          workspaceName: meta?.workspaceName ?? null,
          agentId: live?.agentId ?? null,
          accountId: mixedAccounts ? null : singleAccount,
          accountLabel: mixedAccounts ? null : singleAccount ? this.resolveAccountLabel(singleAccount, labelOf) : null,
          mixedAccounts: mixedAccounts || undefined,
          isSubagent: entry.isSubagent,
          primaryModel,
          lastAt: new Date(entry.lastAt).toISOString(),
          ...entry.totals,
        };
      })
      .sort(
        (left, right) =>
          right.cost - left.cost ||
          right.input + right.cached + right.output - (left.input + left.cached + left.output) ||
          right.requests - left.requests,
      );

    return {
      range,
      binMs,
      timeZone: DAEMON_TIME_ZONE,
      bins,
      totals,
      breakdown,
      models: [...models.entries()]
        .map(([label, entry]) => ({ label, pricingKey: entry.pricingKey, ...entry.totals }))
        .sort((left, right) => right.requests - left.requests),
      accounts: [...accounts.entries()]
        .map(([id, value]) => ({
          accountId: id,
          label: id === UNATTRIBUTED_ACCOUNT_ID ? UNATTRIBUTED_ACCOUNT_ID : this.resolveAccountLabel(id, labelOf),
          conversations: value.conversations.size,
          ...value.totals,
        }))
        .sort((left, right) => {
          if (left.accountId === UNATTRIBUTED_ACCOUNT_ID) return 1;
          if (right.accountId === UNATTRIBUTED_ACCOUNT_ID) return -1;
          return right.requests - left.requests;
        }),
      topConversations,
      conversations: conversations.size,
      hasCustomPricing: Object.keys(customPricing).length > 0,
      generatedAt: new Date(now).toISOString(),
    };
  }

  /** Per-day totals over the last DAILY_HISTORY_DAYS local days, for the activity calendar. */
  async daily(
    filter: Omit<StatsFilter, "range">,
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): Promise<UsageDaily> {
    const { scope = "all", accountId, model } = filter;
    const now = Date.now();
    const anchor = new Date(now);
    const firstStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - (DAILY_HISTORY_DAYS - 1),
    ).getTime();
    const tomorrowStart = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1).getTime();
    // The same upper bound summary() uses for its daily range, so both views count the same calls.
    const lastEnd = Math.max(tomorrowStart, now + 60_000);
    const days = new Map<string, UsageTotals>();

    const { records, parentById } = await this.snapshot();
    const signature = JSON.stringify(customPricing);
    for (const record of records) {
      if (record.at < firstStart || record.at > lastEnd) continue;
      if (accountId) {
        const recordAccountId = this.accountForConversationCall(
          record.conversationId,
          record.at,
          parentById,
          record.subagentSpawnAt,
        );
        const matchesAccount =
          accountId === UNATTRIBUTED_ACCOUNT_ID ? recordAccountId === null : recordAccountId === accountId;
        if (!matchesAccount) continue;
      }
      if (scope === "main" && record.isSubagent) continue;
      if (scope === "subagent" && !record.isSubagent) continue;
      if (model && record.label !== model) continue;
      const cost = this.requestCost(record, signature, customPricing);
      // A call stamped a little ahead of the clock still belongs to today.
      const key = dayKey(Math.min(record.at, tomorrowStart - 1));
      let totals = days.get(key);
      if (!totals) {
        totals = emptyTotals();
        days.set(key, totals);
      }
      add(totals, record, cost);
    }

    return {
      today: dayKey(now),
      days: [...days.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([date, totals]) => ({ date, ...totals })),
      generatedAt: new Date(now).toISOString(),
    };
  }

  dispose(): void {
    this.disposed = true;
    if (!this.saveTimer && !this.saving) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    void this.saveAttribution(true);
  }
}
