import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import {
  DAILY_HISTORY_DAYS,
  REQUEST_FLAGS,
  SYSTEM_ACCOUNT_ID,
  UNATTRIBUTED_ACCOUNT_ID,
  isAntigravityProvider,
  type AgentTelemetry,
  type ConversationRequestRow,
  type ConversationUsageDetail,
  type RequestFlag,
  type StatsRange,
  type StatsScope,
  type TopConversation,
  type UsageDaily,
  type UsageStats,
  type UsageTotals,
  type WeeklyPoolEstimate,
} from "../shared/contracts";
import {
  estimateRequestCost,
  resolveEffectiveRates,
  type ModelRates,
} from "../shared/pricing";
import {
  parseGenerationRecord,
  readStepRecordsIncremental,
  resolveConversationCalls,
  type ParsedGeneration,
  type ResolvedConversationCall,
  type StepRecordsCache,
} from "./agyRecords";
import { readSafeRelativeFile } from "./artifacts";
import { conversationIdFrom } from "./context";
import { readTranscriptHead } from "./transcriptHead";
import { REAL_CLI_DIR, REAL_GEMINI, dataDir } from "./paths";
import { AccountHistory, type QuotaCycleRecord, type QuotaSnapshot } from "./accountHistory";
import { normalizeEmail } from "./activeEmail";
import { estimateWeeklyPools, resolveWeeklyQuotaWindow, weeklyBillingTime, type EstimateCallInput } from "./weeklyQuota";
import { parseSwarmMembersJson } from "./subagents";
import type { PaseoApi } from "./types";

/**
 * Aggregates model calls from agy's conversation databases (both `gen_metadata` chat calls and
 * `steps` CHECKPOINT compaction calls, via `server/agyRecords.ts`).
 */

interface CallRecord extends ResolvedConversationCall {
  source: ResolvedConversationCall;
  at: number;
  conversationId: string;
  isSubagent: boolean;
  subagentSpawnAt?: number;
  origin: "cli" | "ide";
}

interface CollectedSnapshot {
  records: CallRecord[];
  parentById: Map<string, string>;
  rootById: Map<string, string>;
}

interface FileCache {
  ino: number;
  size: number;
  conversationId: string;
  signature: string;
  lastGenIndex: number;
  generations: ParsedGeneration[];
  steps: StepRecordsCache;
  calls: ResolvedConversationCall[];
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

type CalendarRange = Exclude<StatsRange, "weekly">;
const RANGES: Record<CalendarRange, { binMs: number; bins: number }> = {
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

const summariesCaches = new Map<string, SummariesCache>();
const summariesBackoffs = new Map<string, number>();

const WAL_SNAPSHOT_RETRY_DELAYS_MS = [5, 15, 30, 60] as const;

export class WalSnapshotBusyError extends Error {
  constructor(message = "Conversation changed during WAL snapshot") {
    super(message);
    this.name = "WalSnapshotBusyError";
  }
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT");
}

function sameFileStat(a: fsSync.Stats, b: fsSync.Stats): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** An immutable main file never creates sidecars. Replay an outstanding WAL only in a private copy. */
export async function openUsageDatabase(module: SqliteModule, file: string) {
  const wal = file + "-wal";
  for (let attempt = 0; attempt <= WAL_SNAPSHOT_RETRY_DELAYS_MS.length; attempt += 1) {
    const walStat = fsSync.statSync(wal, { throwIfNoEntry: false });
    if (!walStat || walStat.size === 0) {
      const uri = pathToFileURL(file);
      uri.search = "mode=ro&immutable=1";
      const db = new module.DatabaseSync(uri.href, { readOnly: true });
      return { db, close: () => db.close() };
    }
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "agy-usage-"));
    let keepDir = false;
    let snapshotBusy = false;
    try {
      const copy = path.join(dir, "usage.db");
      const before = fsSync.statSync(file);
      fsSync.copyFileSync(file, copy, fsSync.constants.COPYFILE_FICLONE);
      try {
        fsSync.copyFileSync(wal, copy + "-wal", fsSync.constants.COPYFILE_FICLONE);
      } catch (error) {
        if (isEnoent(error)) {
          snapshotBusy = true;
        } else {
          throw error;
        }
      }
      if (!snapshotBusy) {
        const after = fsSync.statSync(file);
        const afterWal = fsSync.statSync(wal, { throwIfNoEntry: false });
        if (!afterWal || !sameFileStat(before, after) || !sameFileStat(walStat, afterWal)) {
          snapshotBusy = true;
        } else {
          const db = new module.DatabaseSync(copy, { readOnly: true });
          keepDir = true;
          return {
            db,
            close: () => {
              try {
                db.close();
              } finally {
                fsSync.rmSync(dir, { recursive: true, force: true });
              }
            },
          };
        }
      }
    } finally {
      if (!keepDir) fsSync.rmSync(dir, { recursive: true, force: true });
    }
    if (snapshotBusy) {
      const waitMs = WAL_SNAPSHOT_RETRY_DELAYS_MS[attempt];
      if (waitMs !== undefined) {
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      throw new WalSnapshotBusyError("Conversation changed during WAL snapshot");
    }
  }
  throw new WalSnapshotBusyError("Conversation changed during WAL snapshot");
}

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
  root = REAL_CLI_DIR,
): Promise<ReadonlyMap<string, ConversationMeta>> {
  const requested = ids ? [...new Set(ids)].filter(Boolean) : null;
  if (requested && requested.length === 0) return new Map();

  const file = path.join(root, "conversation_summaries.db");
  const summariesCache = summariesCaches.get(file);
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
  if (Date.now() < (summariesBackoffs.get(file) ?? 0)) {
    return summariesCache?.entries ?? new Map();
  }

  const module = await loadSqlite();
  if (!module) return summariesCache?.entries ?? new Map();
  let reader: Awaited<ReturnType<typeof openUsageDatabase>> | undefined;
  try {
    reader = await openUsageDatabase(module, file);
    const { db } = reader;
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
    summariesCaches.set(file, targetCache);
    return targetCache.entries;
  } catch {
    summariesBackoffs.set(file, Date.now() + 10_000);
    return summariesCache?.entries ?? new Map();
  } finally {
    try {
      reader?.close();
    } catch {
      // Already closed.
    }
  }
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
    thinking: 0,
    timedRequests: 0,
    compactions: 0,
    compactionOutput: 0,
    errors: 0,
    retries: 0,
  };
}

function add(totals: UsageTotals, record: CallRecord, requestCost: number | null): void {
  totals.requests += 1;
  totals.input += record.input;
  totals.cached += record.cached;
  totals.output += record.output;
  totals.thinking += record.thinking;
  if (record.kind === "compaction") {
    if (record.isCompaction) totals.compactions += 1;
    totals.compactionOutput += record.output;
  } else {
    totals.timedRequests += 1;
    totals.generationSeconds += record.generationSeconds;
    totals.firstTokenSeconds += record.firstTokenSeconds;
    if (record.error) totals.errors += 1;
    totals.retries += record.retries;
  }
  if (requestCost !== null) {
    totals.cost += requestCost;
    totals.pricedRequests += 1;
  }
}

/**
 * Builds local-calendar-aligned bins so daylight-saving transitions never shift midnight/6-hour
 * boundaries to 01:00 or 23:00 (which otherwise breaks day labels and hides X-axis ticks).
 */
export function buildCalendarBins(now: number, range: CalendarRange): BinWindow[] {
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

function rangeFor(range: StatsRange, now: number, accountId: string | null, history: AccountHistory) {
  if (range !== "weekly") {
    const bins = buildCalendarBins(now, range);
    return { bins, binMs: RANGES[range].binMs, weekly: null,
      start: bins[0]!.start, end: Math.max(bins[bins.length - 1]!.end, now + 60_000) };
  }
  const weekly = resolveWeeklyQuotaWindow(accountId, history.quotaFor(accountId), now);
  const start = weekly.windowStart;
  const binMs = [60_000, 5 * 60_000, 15 * 60_000, 3_600_000, 6 * 3_600_000]
    .find(step => (now - start) / step <= 32) ?? 6 * 3_600_000;
  const bins: BinWindow[] = [];
  let from = start;
  do {
    const end = Math.min(from + binMs, now);
    bins.push({ start: from, end, dayKey: dayKey(from) });
    from = end;
  } while (from < now);
  return { bins, binMs, weekly, start, end: now };
}

function rangeTime(record: CallRecord, range: ReturnType<typeof rangeFor>): number | null {
  if (range.weekly) return weeklyBillingTime(range.weekly, record.at, record.generationSeconds,
    record.label + " " + (record.modelId ?? ""));
  return record.at >= range.start && record.at <= range.end ? record.at : null;
}

function requestKey(call: ResolvedConversationCall): string {
  if (call.responseId) return "r:" + call.responseId;
  return (call.kind === "call" ? "i:" : "cs:") + call.orderIndex;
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
  email?: string;
}

interface StatsSources {
  history?: AccountHistory;
  roots?: readonly string[];
  /** The configured default can supply the quota window when the system is signed out. */
  currentAccounts?: (at: number) => { activeEmail: string | null; quotaEmail: string | null };
}

export class UsageStatsReader {
  private readonly files = new Map<string, FileCache>();
  private readonly subagentFlags = new Map<string, {
    ino: number; size: number; mtimeMs: number; complete: boolean; isSubagent: boolean; parentId: string | null;
  }>();
  private readonly swarmMemberCache = new Map<string, { mtimeMs: number; size: number; members: string[] }>();
  private readonly costs = new WeakMap<ResolvedConversationCall, { signature: string; at: number; cost: number | null }>();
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
  private readonly history: AccountHistory;
  private readonly roots: readonly string[];
  constructor(private readonly attributionPath: () => string = attributionFile, private readonly sources: StatsSources = {}) {
    this.history = sources.history ?? new AccountHistory();
    this.roots = sources.roots ?? [REAL_CLI_DIR, path.join(REAL_GEMINI, "antigravity")];
  }

  private currentAccounts(at: number) {
    if (this.sources.currentAccounts) return this.sources.currentAccounts(at);
    const activeEmail = this.history.emailAt(at);
    return { activeEmail, quotaEmail: activeEmail };
  }

  private loadAttribution(): void {
    if (this.loadedAttribution) return;
    this.loadedAttribution = true;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.attributionPath(), "utf8")) as Record<string, unknown>;
      const entries = raw;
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
      for (const { spans } of this.conversationAccounts.values()) this.history.includeSpans(spans);
    } catch {
      // No attribution file yet.
    }
  }

  /** Resolves the account active for `conversationId` at timestamp `at`. */
  private spanAt(conversationId: string, at: number): AccountSpan | null {
    const spans = this.conversationAccounts.get(conversationId)?.spans;
    if (!spans || spans.length === 0) return null;
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid]!.since <= at) lo = mid + 1;
      else hi = mid;
    }
    if (lo) return spans[lo - 1]!;
    const first = spans[0]!;
    if (first.accountId && first.since - TURN_START_SKEW_MS <= at && !normalizeEmail(first.accountId)) {
      // Hook delivery can lag the first step. Borrow the slot, never a later login's email.
      return { accountId: first.accountId, since: first.since };
    }
    return null;
  }

  /** Resolves the account for a call, walking up subagent / swarm parent chains when needed. */
  private accountForConversationCall(
    conversationId: string,
    at: number,
    parentById: ReadonlyMap<string, string>,
    fallbackAt?: number,
  ): string {
    let slot: string | null = null;
    let truncated = false;
    const visited = new Set<string>();
    let current: string | undefined = conversationId;
    for (let depth = 0; depth <= 8 && current; depth += 1) {
      const key = current.toLowerCase();
      if (visited.has(key)) break;
      visited.add(key);
      const span = this.spanAt(current, at) ?? (depth && fallbackAt !== undefined ? this.spanAt(current, fallbackAt) : null);
      const email = normalizeEmail(span?.email) ?? normalizeEmail(span?.accountId);
      if (email) return email;
      if (span?.accountId === "") truncated = true;
      if (!slot && span?.accountId && span.accountId !== SYSTEM_ACCOUNT_ID) slot = span.accountId;
      current = parentById.get(key);
    }
    if (slot) return this.history.forSlot(slot, at) ?? slot;
    return (truncated ? null : this.history.emailAt(at)) ?? UNATTRIBUTED_ACCOUNT_ID;
  }

  /** Records the account running a conversation from `at` onward without rewriting earlier turns. */
  recordConversationAccount(conversationId: string, accountId: string, at = Date.now(), accountLabel?: string,
    email = this.history.observedForSlot(accountId, at)): void {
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
    const previous = observations[index];
    const identity = normalizeEmail(email) ?? (replace && previous?.accountId === accountId ? previous.email : undefined);
    if (identity) this.history.includeSpans([{ accountId, email: identity, since: at }]);
    if (replace && previous?.accountId === accountId && previous.email === identity) {
      // Refresh LRU recency even when the span didn't change.
      if (history) {
        this.conversationAccounts.delete(conversationId);
        this.conversationAccounts.set(conversationId, history);
      }
      return;
    }
    observations.splice(index, replace ? 1 : 0, { accountId, since: at, email: identity });
    // A delayed batch may be replaying older event times. Keep its reorder window too.
    const cutoff = Math.min(at, Date.now()) - 10 * 60_000;
    const retained = observations.filter((point, i) => {
      if (point.since >= cutoff || observations[i - 1]?.accountId !== point.accountId || observations[i - 1]?.email !== point.email) return true;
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

  private async conversationLineage(root: string, conversationId: string): Promise<{ isSubagent: boolean; parentId: string | null }> {
    const file = path.join(root, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
    const stat = await fs.stat(file).catch(() => null);
    if (!stat) {
      this.subagentFlags.delete(file);
      return { isSubagent: false, parentId: null };
    }
    const cached = this.subagentFlags.get(file);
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
    this.subagentFlags.set(file, {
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
  private async swarmWorkersOf(root: string, conversationId: string): Promise<readonly string[]> {
    const brain = path.join(root, "brain", conversationId);
    const file = path.join(brain, ".system_generated", "swarm", "members.json");
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) {
      this.swarmMemberCache.delete(file);
      return [];
    }
    const cached = this.swarmMemberCache.get(file);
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
      this.swarmMemberCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, members });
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
    let reader: Awaited<ReturnType<typeof openUsageDatabase>> | undefined;
    try {
      reader = await openUsageDatabase(module, file);
      const { db } = reader;
      db.exec("BEGIN");
      if (previous) {
        const max = db.prepare("SELECT MAX(idx) AS maxIdx FROM gen_metadata").get();
        if (Number(max?.maxIdx ?? -1) < previous.lastGenIndex) previous = undefined;
      }
      const nextGenerations = previous?.generations ?? [];
      let nextLastGenIndex = previous?.lastGenIndex ?? -1;
      const appended: ParsedGeneration[] = [];
      // Generation records are written once per call, so only new rows need reading.
      const rows = db
        .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
        .all(nextLastGenIndex) as Array<{ idx: number; data: Uint8Array | null }>;
      for (const row of rows) {
        nextLastGenIndex = Math.max(nextLastGenIndex, row.idx);
        if (!row.data) continue;
        const generation = parseGenerationRecord(row.idx, new Uint8Array(row.data));
        if (generation) appended.push(generation);
      }
      const prev = previous;
      const stepUpdate = readStepRecordsIncremental(db, prev?.steps);
      for (const generation of appended) nextGenerations.push(generation);
      const fallback = prev?.fallback ?? (stat.birthtimeMs || stat.mtimeMs);
      const callsChanged =
        !prev ||
        appended.length > 0 ||
        stepUpdate.rebuilt ||
        stepUpdate.changedIds.size > 0 ||
        stepUpdate.checkpointsChanged;
      const calls = callsChanged
        ? resolveConversationCalls(nextGenerations, stepUpdate.cache, fallback).calls
        : prev.calls;
      const next: FileCache = {
        ino: stat.ino,
        size: stat.size,
        conversationId,
        signature,
        lastGenIndex: nextLastGenIndex,
        generations: nextGenerations,
        steps: stepUpdate.cache,
        calls,
        fallback,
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
      if (error instanceof WalSnapshotBusyError) {
        if (previous) return previous;
        console.warn(`antigravity-accounts: skipped busy WAL snapshot for ${path.basename(file)}: ${error.message}`);
        return null;
      }
      console.error(`antigravity-accounts: could not read usage from ${path.basename(file)}`, error);
      return previous ?? null;
    } finally {
      try {
      reader?.close();
      } catch {
        // Already closed.
      }
    }
  }

  private async collect(): Promise<CollectedSnapshot> {
    this.loadAttribution();
    const snapshot: CollectedSnapshot = { records: [], parentById: new Map(), rootById: new Map() };
    const files = new Set<string>();
    const requests = new Map<string, Set<string>>();
    const directories = new Set<string>();
    for (const root of this.roots) {
      const real = await fs.realpath(path.join(root, "conversations")).catch(() => null);
      if (!real || directories.has(real)) continue;
      directories.add(real);
      await this.collectRoot(root, snapshot, files, requests);
    }
    for (const record of snapshot.records) {
      if (snapshot.parentById.has(record.conversationId.toLowerCase())) record.isSubagent = true;
    }
    for (const [file, entry] of this.files) {
      if (files.has(file)) continue;
      this.files.delete(file);
      const brain = path.join(path.dirname(path.dirname(file)), "brain", entry.conversationId);
      this.subagentFlags.delete(path.join(brain, ".system_generated", "logs", "transcript.jsonl"));
      this.swarmMemberCache.delete(path.join(brain, ".system_generated", "swarm", "members.json"));
    }
    return snapshot;
  }

  private async collectRoot(root: string, snapshot: CollectedSnapshot, seen: Set<string>, requests: Map<string, Set<string>>) {
    const base = path.basename(root).toLowerCase();
    const origin: "cli" | "ide" = base === "antigravity" || base === "ide" ? "ide" : "cli";
    const dir = path.join(root, "conversations");
    const brainRoot = path.join(root, "brain");
    const [rawNames, rawBrainDirs] = await Promise.all([
      fs.readdir(dir).catch(() => [] as string[]),
      fs.readdir(brainRoot).catch(() => [] as string[]),
    ]);
    const names = rawNames.filter((name) => /^[0-9a-f-]{36}\.db$/i.test(name));
    if (names.length === 0) return;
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
    const loaded: Array<{ conversationId: string; cache: FileCache; isSubagent: boolean }> = [];
    const { parentById, rootById, records } = snapshot;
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
    const metaMap = await readConversationMeta(candidates.map(c => c.conversationId), root);
    const lineages = await mapConcurrent(candidates, STAT_CONCURRENCY, async ({ conversationId }) => {
      if (!brainExists.has(conversationId)) {
        return { isSubagent: false, parentId: null };
      }
      return this.conversationLineage(root, conversationId);
    });
    for (let i = 0; i < candidates.length; i += 1) {
      const { conversationId, cache } = candidates[i]!;
      const lineage = lineages[i]!;
      if (!rootById.has(conversationId)) rootById.set(conversationId, root);
      const parentId = lineage.parentId ?? metaMap.get(conversationId)?.parentId;
      if (parentId) parentById.set(conversationId.toLowerCase(), parentId);
      loaded.push({ conversationId, cache, isSubagent: lineage.isSubagent || Boolean(parentId) });
    }

    // A swarm worker may have no transcript head or parent column yet.
    const parents = rawBrainDirs.filter(name => /^[0-9a-f-]{36}$/i.test(name));
    await mapConcurrent(parents, STAT_CONCURRENCY, async parentId => {
      for (const worker of await this.swarmWorkersOf(root, parentId)) {
        if (!parentById.has(worker.toLowerCase())) parentById.set(worker.toLowerCase(), parentId);
      }
    });
    // An archived intermediate session may survive only in conversation_summaries.
    let missing = [...new Set(parentById.values())].filter(id => !rootById.has(id) && !parentById.has(id.toLowerCase()));
    for (let depth = 0; missing.length && depth < 8; depth++) {
      const meta = await readConversationMeta(missing, root);
      const next = new Set<string>();
      for (const id of missing) {
        const parent = meta.get(id)?.parentId;
        if (!parent) continue;
        parentById.set(id.toLowerCase(), parent);
        if (!rootById.has(parent) && !parentById.has(parent.toLowerCase())) next.add(parent);
      }
      missing = [...next];
    }
    for (const item of loaded) {
      const { conversationId, cache } = item;
      const isSubagent = item.isSubagent || parentById.has(conversationId.toLowerCase());
      // Earliest step timestamp for a subagent/worker, used when an async child finishes after the parent's turn.
      let subagentSpawnAt: number | undefined;
      if (isSubagent && cache.steps.started.size > 0) {
        let earliest = Infinity;
        for (const ts of cache.steps.started.values()) {
          if (ts < earliest) earliest = ts;
        }
        if (Number.isFinite(earliest)) subagentSpawnAt = earliest;
      }
      const ids = requests.get(conversationId) ?? new Set<string>();
      requests.set(conversationId, ids);
      for (const call of cache.calls) {
        const key = requestKey(call);
        if (ids.has(key)) continue;
        ids.add(key);
        records.push({ ...call, source: call, conversationId, isSubagent, subagentSpawnAt, origin });
      }
    }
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
    if (normalizeEmail(accountId) || accountId === UNATTRIBUTED_ACCOUNT_ID) return accountId;
    const live = labelOf(accountId);
    if (live && live !== accountId) {
      this.accountLabels.set(accountId, live);
      return live;
    }
    return this.accountLabels.get(accountId) ?? live;
  }

  private filterIdentity(id: string | undefined, now: number): string | undefined {
    if (!id) return undefined;
    return normalizeEmail(id) ?? this.history.forSlot(id, now) ?? (id === SYSTEM_ACCOUNT_ID ? UNATTRIBUTED_ACCOUNT_ID : id);
  }

  /** Map of pricingKey → display label for models observed in local conversation databases. */
  async seenPricingModels(): Promise<Map<string, string>> {
    const { records } = await this.snapshot();
    const seen = new Map<string, string>();
    for (const record of records) {
      if (!record.priceable) continue;
      if (!seen.has(record.pricingKey)) {
        seen.set(record.pricingKey, record.label.replace(/\s*\([^()]+\)\s*$/, "").trim() || record.label);
      }
    }
    return seen;
  }

  /**
   * Non-blocking descendant subagent totals for `telemetry.agent`.
   * Returns null (and kicks off a background scan) when no stats snapshot exists yet.
   */
  subagentTotals(
    conversationId: string,
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): AgentTelemetry["subagents"] {
    if (!this.cachedSnapshot) {
      void this.snapshot().catch(() => undefined);
      return null;
    }
    if (Date.now() - this.cachedSnapshot.at >= COLLECT_CACHE_TTL_MS) {
      void this.snapshot().catch(() => undefined);
    }
    const { records, parentById } = this.cachedSnapshot.snapshot;
    const rootKey = conversationId.toLowerCase();
    const descendants = new Set<string>();
    const memo = new Map<string, boolean>();
    const isDescendant = (key: string): boolean => {
      if (key === rootKey) return false;
      const cached = memo.get(key);
      if (cached !== undefined) return cached;
      const seen = new Set<string>([key]);
      let cur = parentById.get(key)?.toLowerCase();
      let depth = 0;
      let matched = false;
      while (cur && depth < 16) {
        if (cur === rootKey) {
          matched = true;
          break;
        }
        if (seen.has(cur)) break;
        seen.add(cur);
        const known = memo.get(cur);
        if (known !== undefined) {
          matched = known;
          break;
        }
        cur = parentById.get(cur)?.toLowerCase();
        depth += 1;
      }
      memo.set(key, matched);
      return matched;
    };
    for (const childKey of parentById.keys()) {
      if (isDescendant(childKey)) descendants.add(childKey);
    }
    if (descendants.size === 0) {
      return { conversations: 0, requests: 0, tokens: 0, cost: 0, pricedRequests: 0 };
    }
    const signature = JSON.stringify(customPricing);
    const convIds = new Set<string>();
    let requests = 0;
    let tokens = 0;
    let cost = 0;
    let pricedRequests = 0;
    for (const record of records) {
      const key = record.conversationId.toLowerCase();
      if (!descendants.has(key)) continue;
      convIds.add(key);
      requests += 1;
      tokens += record.input + record.cached + record.output;
      const c = this.requestCost(record, signature, customPricing);
      if (c !== null) {
        cost += c;
        pricedRequests += 1;
      }
    }
    return { conversations: convIds.size, requests, tokens, cost, pricedRequests };
  }

  /** Subagent views only need one conversation, including its unique calls from both stores. */
  async conversationCost(
    conversationId: string,
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): Promise<{ cost: number | null; pricedRequests: number; unpricedRequests: number } | null> {
    const pricingSig = JSON.stringify(customPricing);
    const seen = new Set<string>();
    let cost = 0, pricedRequests = 0, unpricedRequests = 0, found = false;
    for (const root of this.roots) {
      const file = path.join(root, "conversations", conversationId + ".db");
      const [stat, wal] = await Promise.all([fs.stat(file).catch(() => null), fs.stat(file + "-wal").catch(() => null)]);
      if (!stat?.isFile()) continue;
      const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${wal?.ino ?? 0}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
      let cache = this.files.get(file);
      if (cache?.signature !== signature) cache = await this.readFile(file, conversationId, signature, stat) ?? undefined;
      if (!cache) continue;
      found = true;
      for (const call of cache.calls) {
        const key = requestKey(call);
        if (seen.has(key)) continue;
        seen.add(key);
        const c = this.requestCost({ ...call, source: call, conversationId, isSubagent: false, origin: "cli" }, pricingSig, customPricing);
        if (c !== null) { cost += c; pricedRequests += 1; }
        else unpricedRequests += 1;
      }
    }
    return found ? { cost: pricedRequests > 0 ? cost : null, pricedRequests, unpricedRequests } : null;
  }

  /** Audit the same deduplicated records, parent graph and quota boundaries as the dashboard. */
  async conversationDetail(
    conversationId: string,
    labelOf: (accountId: string) => string = (id) => id,
    customPricing: Readonly<Record<string, ModelRates>> = {},
    filter: { accountId?: string; range?: StatsRange; model?: string } = {},
  ): Promise<ConversationUsageDetail> {
    this.history.refresh();
    const { records, parentById, rootById } = await this.snapshot();
    const now = Date.now();
    const selected = this.filterIdentity(filter.accountId, now);
    const period = filter.range ? rangeFor(filter.range, now, selected ?? this.currentAccounts(now).quotaEmail, this.history) : null;
    const meta = (await readConversationMeta([conversationId], rootById.get(conversationId) ?? this.roots[0])).get(conversationId);
    const totals = emptyTotals();
    const requests: ConversationRequestRow[] = [];
    let unpricedRequests = 0;

    const convRecords = records
      .filter((record) => record.conversationId === conversationId)
      .sort(
        (a, b) =>
          a.at - b.at ||
          (a.kind === "call" ? 0 : 1) - (b.kind === "call" ? 0 : 1) ||
          a.orderIndex - b.orderIndex,
      );

    let prevTimestamp: number | null = null;
    let prevCall: { timestamp: number; responseModel: string | null; cacheHit: number | null } | null = null;

    for (const record of convRecords) {
      const gapSeconds = prevTimestamp !== null ? Math.max(0, (record.at - prevTimestamp) / 1000) : null;
      prevTimestamp = record.at;

      const isCheckpoint = record.kind === "compaction";
      const responseModel = isCheckpoint ? null : record.modelId;
      const flags: RequestFlag[] = [];
      if (isCheckpoint) {
        if (record.isCompaction) flags.push("compaction");
      } else {
        if (record.error) flags.push("error");
        if (record.retries > 0) flags.push("retried");
        const denom = record.input + record.cached;
        const cacheHit = denom > 0 ? record.cached / denom : null;
        if (
          prevCall !== null &&
          record.at - prevCall.timestamp <= 300_000 &&
          prevCall.cacheHit !== null &&
          prevCall.cacheHit >= 0.7 &&
          denom >= 10_000 &&
          cacheHit !== null &&
          cacheHit < 0.5
        ) {
          flags.push("cache-drop");
        }
        if (
          prevCall !== null &&
          responseModel !== null &&
          prevCall.responseModel !== null &&
          responseModel !== prevCall.responseModel
        ) {
          flags.push("model-changed");
        }
        prevCall = { timestamp: record.at, responseModel, cacheHit };
      }

      if (filter.model && record.label !== filter.model) continue;
      if (period && rangeTime(record, period) === null) continue;
      const accountId = this.accountForConversationCall(conversationId, record.at, parentById, record.subagentSpawnAt);
      if (selected && accountId !== selected) continue;
      const rates = record.priceable ? resolveEffectiveRates(record.pricingKey, record.at, customPricing) : null;
      const cost = rates ? estimateRequestCost(record, rates) : null;
      add(totals, record, cost);
      if (cost === null) unpricedRequests += 1;
      requests.push({
        timestamp: record.at,
        model: record.label,
        pricingKey: record.pricingKey,
        accountId,
        accountLabel: this.resolveAccountLabel(accountId, labelOf),
        input: record.input,
        cached: record.cached,
        output: record.output,
        cost,
        priced: cost !== null,
        longContext: Boolean(rates?.longContextThreshold && record.input + record.cached > rates.longContextThreshold),
        kind: record.kind,
        responseModel,
        thinking: record.thinking,
        firstTokenSeconds: isCheckpoint ? null : record.firstTokenSeconds,
        generationSeconds: isCheckpoint ? null : record.generationSeconds,
        retries: isCheckpoint ? 0 : record.retries,
        error: isCheckpoint ? false : record.error,
        gapSeconds,
        flags: flags.sort((a, b) => REQUEST_FLAGS.indexOf(a) - REQUEST_FLAGS.indexOf(b)),
      });
    }
    return { conversationId, title: meta?.title ?? null, workspaceName: meta?.workspaceName ?? null,
      timeZone: DAEMON_TIME_ZONE, totals, unpricedRequests, requests };
  }

  private requestCost(record: CallRecord, signature: string, pricing: Readonly<Record<string, ModelRates>>): number | null {
    if (!record.priceable) return null;
    const cached = this.costs.get(record.source);
    if (cached?.signature === signature && cached.at === record.at) return cached.cost;
    const rates = resolveEffectiveRates(record.pricingKey, record.at, pricing);
    const cost = rates ? estimateRequestCost(record, rates) : null;
    this.costs.set(record.source, { signature, at: record.at, cost });
    return cost;
  }

  private requestCostAt(
    record: CallRecord,
    at: number,
    costAtRecordTime: number | null,
    pricing: Readonly<Record<string, ModelRates>>,
  ): number | null {
    if (!record.priceable) return null;
    const ratesAtRecord = resolveEffectiveRates(record.pricingKey, record.at, pricing);
    const ratesAtNow = resolveEffectiveRates(record.pricingKey, at, pricing);
    if (ratesAtRecord === ratesAtNow) return costAtRecordTime;
    return ratesAtNow ? estimateRequestCost(record, ratesAtNow) : null;
  }

  async summary(
    filter: StatsFilter,
    labelOf: (accountId: string) => string = (id) => id,
    customPricing: Readonly<Record<string, ModelRates>> = {},
    paseo?: PaseoApi,
  ): Promise<UsageStats> {
    this.history.refresh();
    const { records, parentById, rootById } = await this.snapshot();
    const { range, scope = "all", model } = filter;
    const now = Date.now();
    const accountId = this.filterIdentity(filter.accountId, now);
    const { activeEmail, quotaEmail } = this.currentAccounts(now);
    const period = rangeFor(range, now, accountId ?? quotaEmail, this.history);
    const { bins: windows, binMs } = period;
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
        accountIds: Set<string>;
        lastAt: number;
        modelCounts: Map<string, number>;
      }
    >();

    const available = new Set(this.history.knownEmails());
    const estimateInputs = new Map<string, { quota: QuotaSnapshot | null; cycles: QuotaCycleRecord[]; calls: EstimateCallInput[] }>();
    const registerEstimateEmail = (candidate: string | null | undefined) => {
      const email = normalizeEmail(candidate);
      if (!email || estimateInputs.has(email)) return;
      const quota = this.history.quotaFor(email);
      const cycles = this.history.weeklyCyclesFor(email);
      if (quota || cycles.length > 0) {
        estimateInputs.set(email, { quota, cycles, calls: [] });
      }
    };
    for (const email of this.history.knownEmails()) registerEstimateEmail(email);
    registerEstimateEmail(period.weekly?.accountId);
    const estimateCutoff = now - 29 * 86_400_000;

    const signature = JSON.stringify(customPricing);
    for (const record of records) {
      const recordAccountId = this.accountForConversationCall(
        record.conversationId,
        record.at,
        parentById,
        record.subagentSpawnAt,
      );
      available.add(recordAccountId);
      const at = rangeTime(record, period);
      const estimateBucket = estimateInputs.get(recordAccountId);
      const inEstimateRange = Boolean(
        estimateBucket &&
        record.at + Math.max(0, record.generationSeconds) * 1000 >= estimateCutoff &&
        record.at <= now,
      );
      if (at === null && !inEstimateRange) continue;
      const cost = this.requestCost(record, signature, customPricing);
      if (inEstimateRange && estimateBucket) {
        estimateBucket.calls.push({
          at: record.at,
          generationSeconds: record.generationSeconds,
          modelText: record.label + " " + (record.modelId ?? ""),
          input: record.input,
          cached: record.cached,
          output: record.output,
          cost,
          currentCost: this.requestCostAt(record, now, cost, customPricing),
          origin: record.origin,
        });
      }
      if (at === null) continue;

      // Compare every identity in the same period, scope and model, including when one row is selected.
      if ((scope === "all" || (scope === "subagent") === record.isSubagent) && (!model || record.label === model)) {
        const bucketId = recordAccountId;
        let entry = accounts.get(bucketId);
        if (!entry) {
          entry = { totals: emptyTotals(), conversations: new Set() };
          accounts.set(bucketId, entry);
        }
        add(entry.totals, record, cost);
        entry.conversations.add(record.conversationId);
      }

      if (accountId && accountId !== recordAccountId) continue;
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

      const index = findBinIndex(windows, at);
      if (index >= 0) add(bins[index]!, record, cost);
      else if (at >= windows[windows.length - 1]!.start) add(bins[bins.length - 1]!, record, cost);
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

    const [metadata, liveByConv] = await Promise.all([
      Promise.all(this.roots.map(async root => {
        const ids = [...topIds].filter(id => rootById.get(id) === root);
        const found = await readConversationMeta(ids, root);
        return ids.flatMap(id => found.has(id) ? [[id, found.get(id)!] as const] : []);
      })),
      fetchLiveAgents(),
    ]);
    const metaByConv = new Map(metadata.flat());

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
          accountIds: [...entry.accountIds],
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

    const accountWeeklyEstimates: Record<string, WeeklyPoolEstimate[]> = {};
    for (const [email, input] of estimateInputs) {
      const estimates = estimateWeeklyPools(email, input.quota, input.cycles, input.calls, now);
      if (estimates.length > 0) accountWeeklyEstimates[email] = estimates;
    }
    const weeklyAccount = normalizeEmail(period.weekly?.accountId);
    const weeklyEstimates = weeklyAccount ? (accountWeeklyEstimates[weeklyAccount] ?? []) : [];

    return {
      range,
      weeklyWindow: period.weekly,
      weeklyEstimates,
      accountWeeklyEstimates,
      activeEmail,
      availableAccounts: [...available].sort().map(id => ({ accountId: id, label: this.resolveAccountLabel(id, labelOf) })),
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
    this.history.refresh();
    const { scope = "all", model } = filter;
    const now = Date.now();
    const accountId = this.filterIdentity(filter.accountId, now);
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
        if (recordAccountId !== accountId) continue;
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
