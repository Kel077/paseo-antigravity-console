import fs from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PaseoApi } from "./types";
import {
  isAntigravityProvider,
  type AgentTelemetry,
  type ContextCategory,
  type ContextUsage,
} from "../shared/contracts";
import type { ModelRates } from "../shared/pricing";
import {
  buildAgentTelemetry,
  buildContextUsage,
  parseGenerationRecord,
  readStepRecordsIncremental,
  type ParsedGeneration,
  type StepRecordsCache,
} from "./agyRecords";
import { REAL_CLI_DIR, SHARED_CLI_DIRS } from "./paths";

/**
 * Reads context usage, cumulative session totals, and detailed speed/compaction telemetry from
 * agy's conversation database incrementally.
 */

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DB_CACHE = 250;

interface IncrementalDbCache {
  signature: string;
  ino: number;
  size: number;
  lastGenIndex: number;
  generations: ParsedGeneration[];
  latestCategories: ContextCategory[] | null;
  steps: StepRecordsCache;
  result?: { pricingSig: string; model: string | null; usage: ContextUsage | null };
  fallbackAt: number;
  updatedAtMs: number;
}

type SqliteModule = typeof import("node:sqlite");
let sqlite: Promise<SqliteModule | null> | null = null;

function loadSqlite(): Promise<SqliteModule | null> {
  sqlite ??= import("node:sqlite").catch((error: unknown) => {
    console.error("antigravity-accounts: node:sqlite is unavailable; context usage is disabled", error);
    return null;
  });
  return sqlite;
}

/** Opens a SQLite DB read-only first to avoid WAL/lock side effects; falls back when WAL lacks -shm. */
export function openSqliteReadOnly(
  module: SqliteModule,
  file: string,
): InstanceType<SqliteModule["DatabaseSync"]> {
  const walStat = statSync(file + "-wal", { throwIfNoEntry: false });
  if (!walStat || walStat.size === 0) {
    const uri = pathToFileURL(file);
    uri.search = "mode=ro&immutable=1";
    const db = new module.DatabaseSync(uri.href, { readOnly: true, timeout: 1000 });
    try {
      db.prepare("PRAGMA schema_version").get();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  let reader: InstanceType<SqliteModule["DatabaseSync"]> | undefined;
  try {
    reader = new module.DatabaseSync(file, { readOnly: true, timeout: 1000 });
    // SQLite can defer WAL initialization until the first read.
    reader.prepare("PRAGMA schema_version").get();
    return reader;
  } catch (error) {
    reader?.close();
    const sqliteError = error as NodeJS.ErrnoException & { errcode?: number };
    // SQLITE_READONLY_RECOVERY, SQLITE_READONLY_CANTLOCK and SQLITE_READONLY_CANTINIT
    // specifically describe WAL recovery or initialization of shared memory.
    const walReadOnly = sqliteError.errcode === 264 || sqliteError.errcode === 520 || sqliteError.errcode === 1288 ||
      (sqliteError.errcode === 8 && (existsSync(file + "-wal") || existsSync(file + "-shm")));
    if (sqliteError.code === "ENOENT" || !walReadOnly || !existsSync(file)) throw error;
    // mode=rw also prevents creation if the file disappears after existsSync.
    const uri = pathToFileURL(file);
    uri.search = "mode=rw";
    const db = new module.DatabaseSync(uri.href, { timeout: 1000 });
    try {
      db.exec("PRAGMA query_only = ON");
      return db;
    } catch (pragmaError) {
      db.close();
      throw pragmaError;
    }
  }
}

const dbCache = new Map<string, IncrementalDbCache>();

function rememberDb(key: string, entry: IncrementalDbCache) {
  dbCache.delete(key);
  dbCache.set(key, entry);
  if (dbCache.size > MAX_DB_CACHE) {
    const oldest = dbCache.keys().next().value;
    if (oldest) dbCache.delete(oldest);
  }
}

function buildUsageFromCache(
  entry: IncrementalDbCache,
  model: string | null,
  customPricing: Readonly<Record<string, ModelRates>>,
): ContextUsage | null {
  const pricingSig = JSON.stringify(customPricing);
  if (entry.result?.pricingSig === pricingSig && entry.result.model === model) return entry.result.usage;
  const usage = buildContextUsage(
    entry.generations,
    entry.steps,
    model,
    entry.fallbackAt,
    entry.updatedAtMs,
    customPricing,
  );
  entry.result = { pricingSig, model, usage };
  return usage;
}

async function loadConversationEntry(
  conversationId: string,
  rootDir = REAL_CLI_DIR,
): Promise<IncrementalDbCache | null> {
  if (!CONVERSATION_ID.test(conversationId)) return null;
  const conversations = path.join(rootDir, SHARED_CLI_DIRS[0]);
  const file = path.join(conversations, `${conversationId}.db`);
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) {
    dbCache.delete(conversationId);
    return null;
  }
  const walStat = await fs.stat(`${file}-wal`).catch(() => null);
  const hasWal = Boolean(walStat && walStat.size > 0);
  const signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}:${hasWal ? walStat!.ino : 0}:${hasWal ? walStat!.mtimeMs : 0}:${hasWal ? walStat!.size : 0}`;
  const updatedAtMs = hasWal ? Math.max(stat.mtimeMs, walStat!.mtimeMs) : stat.mtimeMs;
  const module = await loadSqlite();
  const cached = dbCache.get(conversationId);

  // When only pricing or model label changed, recompute in memory without touching SQLite.
  if (cached && cached.signature === signature) {
    rememberDb(conversationId, cached);
    return cached;
  }

  if (!module) return cached ?? null;

  let previous = cached && cached.ino === stat.ino && stat.size >= cached.size ? cached : undefined;
  let nextLastGenIndex = previous?.lastGenIndex ?? -1;

  let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
  try {
    db = openSqliteReadOnly(module, file);
    db.exec("BEGIN");
    if (previous && nextLastGenIndex >= 0) {
      const maxRow = db.prepare("SELECT MAX(idx) AS maxIdx FROM gen_metadata").get() as { maxIdx?: number | null } | undefined;
      const maxIdx = typeof maxRow?.maxIdx === "number" ? maxRow.maxIdx : -1;
      if (maxIdx < nextLastGenIndex) {
        // Table was truncated or rewritten: rebuild cleanly from scratch.
        nextLastGenIndex = -1;
        previous = undefined;
      }
    }
    const rows = db
      .prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx")
      .all(nextLastGenIndex) as Array<{ idx: number; data: Uint8Array | null }>;
    const stepUpdate = readStepRecordsIncremental(db, previous?.steps);
    let latestCategories = previous?.latestCategories ?? null;
    const appended: ParsedGeneration[] = [];
    for (const row of rows) {
      nextLastGenIndex = Math.max(nextLastGenIndex, row.idx);
      if (!row.data) continue;
      const parsed = parseGenerationRecord(row.idx, new Uint8Array(row.data), { includeCategories: true });
      if (!parsed) continue;
      if (parsed.categories) {
        latestCategories = parsed.categories;
        parsed.categories = null;
      }
      appended.push(parsed);
    }

    const generations = previous?.generations ?? [];
    for (const gen of appended) generations.push(gen);
    const entry: IncrementalDbCache = {
      signature,
      ino: stat.ino,
      size: stat.size,
      lastGenIndex: nextLastGenIndex,
      generations,
      latestCategories,
      steps: stepUpdate.cache,
      fallbackAt: previous?.fallbackAt ?? (stat.birthtimeMs || stat.mtimeMs),
      updatedAtMs,
    };
    rememberDb(conversationId, entry);
    return entry;
  } catch (error) {
    console.error(`antigravity-accounts: could not read context usage of ${conversationId}`, error);
    return previous ?? null;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

export async function readConversationUsage(
  conversationId: string,
  model: string | null,
  customPricing: Readonly<Record<string, ModelRates>> = {},
  rootDir = REAL_CLI_DIR,
): Promise<ContextUsage | null> {
  const entry = await loadConversationEntry(conversationId, rootDir);
  return entry ? buildUsageFromCache(entry, model, customPricing) : null;
}

export async function readConversationTelemetry(
  conversationId: string,
  model: string | null,
  customPricing: Readonly<Record<string, ModelRates>> = {},
  getSubagents: () => AgentTelemetry["subagents"] = () => null,
  rootDir = REAL_CLI_DIR,
): Promise<AgentTelemetry | null> {
  const entry = await loadConversationEntry(conversationId, rootDir);
  if (!entry) return null;
  return buildAgentTelemetry({
    conversationId,
    generations: entry.generations,
    steps: entry.steps,
    latestCategories: entry.latestCategories,
    model,
    fallbackAt: entry.fallbackAt,
    updatedAtMs: entry.updatedAtMs,
    customPricing,
    subagents: getSubagents(),
  });
}

interface AgentInfo {
  conversationId: string | null;
  model: string | null;
  /** The provider process is not running (closed or failed). */
  closed: boolean;
  archived: boolean;
  native: boolean;
  antigravity: boolean;
  fetchedAt: number;
}

function firstUuid(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && CONVERSATION_ID.test(value)) return value;
  }
  return null;
}

function providerConversationId(handle: unknown): string | null {
  if (!handle || typeof handle !== "object" || !("data" in handle)) return null;
  const data = handle.data;
  if (!data || typeof data !== "object") return null;
  const fields = data as Record<string, unknown>;
  return firstUuid(fields.sessionId, fields.conversationId);
}

/** Extracts an explicit Antigravity conversation UUID from Paseo persistence metadata. */
export function conversationIdFrom(persistence: unknown): string | null {
  if (!persistence || typeof persistence !== "object") return null;
  const record = persistence as {
    conversationId?: unknown;
    nativeHandle?: unknown;
    sessionId?: unknown;
    metadata?: unknown;
  };
  const meta = record.metadata as Record<string, unknown> | undefined;
  const structured = providerConversationId(meta?.pluginProviderPersistence);
  if (structured) return structured;
  for (const handle of [record.sessionId, record.nativeHandle]) {
    if (typeof handle !== "string" || !handle.startsWith("plugin:")) continue;
    try {
      const id = providerConversationId(JSON.parse(handle.slice("plugin:".length)));
      if (id) return id;
    } catch {
      // Another handle or a legacy field may still identify the session.
    }
  }
  return firstUuid(record.conversationId, record.nativeHandle, record.sessionId,
    meta?.conversationId, meta?.nativeHandle, meta?.sessionId);
}

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

function agentInfo(agent: NonNullable<ReturnType<AgentHandle["current"]>>): AgentInfo {
  return {
    conversationId: conversationIdFrom(agent.persistence),
    model: agent.model ?? null,
    closed: agent.status === "closed" || agent.status === "error",
    archived: Boolean(agent.archivedAt),
    native: typeof agent.lastUsage?.contextWindowMaxTokens === "number",
    antigravity: isAntigravityProvider(agent.provider),
    fetchedAt: Date.now(),
  };
}

interface AgentCache {
  info: AgentInfo | null;
  appliedSeq: number;
  forgotten?: boolean;
  refreshing?: Promise<AgentInfo | null>;
  freshBatch?: Promise<AgentInfo | null>;
}

const MAX_AGENTS_CACHE = 500;

/** Maps agents to their agy conversations using the host's live snapshot when available. */
export class ContextReader {
  private readonly agents = new Map<string, AgentCache>();
  private refreshSeq = 0;

  private touchAgent(agentId: string, entry: AgentCache): void {
    this.agents.delete(agentId);
    this.agents.set(agentId, entry);
    if (this.agents.size > MAX_AGENTS_CACHE) {
      for (const [key, candidate] of this.agents) {
        if (key === agentId || candidate.refreshing) continue;
        this.agents.delete(key);
        if (this.agents.size <= MAX_AGENTS_CACHE) break;
      }
    }
  }

  private async info(paseo: PaseoApi, agentId: string, fresh = false): Promise<AgentInfo | null> {
    let entry = this.agents.get(agentId);
    if (!entry) {
      entry = { info: null, appliedSeq: 0 };
      this.touchAgent(agentId, entry);
    } else {
      this.touchAgent(agentId, entry);
    }
    const cached = entry.info;
    const handle = paseo.agents.ref(agentId);
    const live = !fresh && typeof handle.current === "function" ? handle.current() : null;
    if (live && (!cached || conversationIdFrom(live.persistence) !== cached.conversationId ||
        Boolean(live.archivedAt) !== cached.archived)) {
      const info = agentInfo(live);
      entry.appliedSeq = ++this.refreshSeq;
      entry.refreshing = undefined;
      entry.info = info;
      return info;
    }
    const pending = fresh ? entry.freshBatch : entry.refreshing;
    if (pending) return pending;
    if (!fresh && cached && Date.now() - cached.fetchedAt < (live ? 20_000 : 3_000)) return cached;
    const seq = ++this.refreshSeq;
    const refresh = Promise.resolve().then(async () => {
      if (entry.freshBatch === refresh) entry.freshBatch = undefined;
      if (entry.forgotten) return null;
      try {
        const snapshot = await handle.refresh().catch(() => null);
        if (entry.forgotten) return null;
        const info = snapshot ? agentInfo(snapshot.agent) : null;
        // Each batch returns its own snapshot. Only cache writes are ordered.
        if (seq >= entry.appliedSeq) {
          entry.appliedSeq = seq;
          entry.info = info;
        }
        return info;
      } finally {
        if (entry.refreshing === refresh) entry.refreshing = undefined;
        if (!entry.refreshing && !entry.info && this.agents.get(agentId) === entry) this.agents.delete(agentId);
      }
    });
    entry.refreshing = refresh;
    if (fresh) entry.freshBatch = refresh;
    return refresh;
  }

  async usage(
    paseo: PaseoApi,
    agentIds: readonly string[],
    customPricing: Readonly<Record<string, ModelRates>> = {},
  ): Promise<{ usage: Record<string, ContextUsage | null>; native: string[] }> {
    const usage: Record<string, ContextUsage | null> = {};
    const native: string[] = [];
    await Promise.all(
      [...new Set(agentIds)].map(async (agentId) => {
        const info = await this.info(paseo, agentId);
        if (!info?.antigravity) {
          usage[agentId] = null;
          return;
        }
        if (info.native) {
          native.push(agentId);
        }
        // Always read incremental usage so cumulative session stats remain available even with native context meters.
        usage[agentId] = info.conversationId
          ? await readConversationUsage(info.conversationId, info.model, customPricing)
          : null;
      }),
    );
    return { usage, native };
  }

  async telemetry(
    paseo: PaseoApi,
    agentId: string,
    customPricing: Readonly<Record<string, ModelRates>> = {},
    getSubagents: (conversationId: string) => AgentTelemetry["subagents"] = () => null,
  ): Promise<AgentTelemetry | null> {
    const info = await this.conversationOf(paseo, agentId);
    if (!info?.conversationId) return null;
    const convId = info.conversationId;
    return readConversationTelemetry(convId, info.model, customPricing, () => getSubagents(convId));
  }

  /** The agy conversation an Antigravity agent runs, or null for other agents. */
  async conversationOf(
    paseo: PaseoApi,
    agentId: string,
    options?: { fresh?: boolean },
  ): Promise<{ conversationId: string | null; closed: boolean; model: string | null } | null> {
    const info = await this.info(paseo, agentId, options?.fresh);
    if (!info?.antigravity) return null;
    return { conversationId: info.conversationId, closed: info.closed, model: info.model };
  }

  forget(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    entry.forgotten = true;
    const cached = entry.info;
    if (cached?.conversationId) dbCache.delete(cached.conversationId);
    this.agents.delete(agentId);
  }
}
