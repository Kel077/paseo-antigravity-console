import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FALLBACK_TIMELINE_KIND,
  SYSTEM_ACCOUNT_ID,
  groupForPool,
  isOrchestratorModel,
  isProbeTimedOut,
  pendingSwitchFromMetadata,
  runtimeAccountFromMetadata,
  isAntigravityProvider,
  quotaPoolForModel,
  type AccountCooldown,
  type AccountSummary,
  type FallbackEvent,
  type FallbackStrategy,
  type ModelQuotaPool,
  type QuotaGroup,
  type QuotaPool,
  type RoutingCandidate,
  type RoutingDecision,
  type RoutingExclusionReason,
} from "../shared/contracts";
import { normalizeAccountEmail, type AccountService } from "./accounts";
import { switchAgentAccount, type PendingSwitches } from "./hooks";
import { orderedAccountIds } from "./store";
import type { PaseoApi } from "./types";

export type FailureKind = FallbackEvent["reason"];

async function awaitWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ms, undefined); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The prompt that resumes an agent after a retry or an account switch; the conversation carries the task. */
const RESUME_PROMPT = "Continue.";

const CAPACITY = /\bno capacity\b|\bcapacity\b|overloaded|model.?overloaded|resource.?temporarily.?unavailable|service.?unavailable/i;
const QUOTA = /resource.?exhausted|\b429\b|quota|usage limit|rate.?limit|limit (reached|exceeded)|too many requests/i;
const AUTH = /unauthenticat|unauthori[sz]ed|\b401\b|authentication (?:required|failed)|invalid.?grant|not signed in|please sign in|sign.?in required|login required|token.*(?:expired|revoked|invalid)/i;
const TRANSIENT =
  /\b5\d\d\b|unavailable|deadline|timed? ?out|timeout|econn|etimedout|socket|network|overloaded|capacity|internal|temporar|did not initialize|exited/i;

export function classify(message: string, code?: string): FailureKind {
  const text = `${code ?? ""} ${message}`;
  // Explicit capacity/overload signals take precedence over generic 429/RESOURCE_EXHAUSTED codes.
  if (CAPACITY.test(text)) return "transient";
  if (QUOTA.test(text)) return "quota";
  if (AUTH.test(text)) return "auth";
  if (TRANSIENT.test(text)) return "transient";
  return "error";
}

function isAccountScoped(reason: FailureKind): boolean {
  return reason === "quota" || reason === "auth";
}

interface TentativeCooldown {
  accountId: string;
  pool: QuotaPool;
  entry: CooldownEntry;
  /** Earlier non-account cooldown replaced by this tentative entry, restored if released while still active. */
  previous?: CooldownEntry;
}

type ResumeState = "idle" | "sending" | "sent" | "running";

interface Chain {
  /** Retries spent on the current account. */
  attempts: number;
  /** Accounts this failure chain already ran on. */
  tried: Set<string>;
  /** True once this chain switched to a backup account to probe a non-account error. */
  probedFallback?: boolean;
  /** Unconfirmed cooldown created on the first account; cleared/restored if the fallback probe fails. */
  tentative?: TentativeCooldown;
  /** Generation of the active failure handler currently owning this chain. */
  ownerGen?: number;
  /** Distinguishes automated resume() turns from manual user messages. */
  resumeState: ResumeState;
}

interface CooldownEntry {
  until: number;
  reason: FailureKind;
  baseline?: ReturnType<typeof quotaSnapshot>;
}

function quotaSnapshot(groups: QuotaGroup[] | null) {
  const buckets = new Map<string, { fraction: number | null; reset: number }>();
  for (const group of groups ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled) continue;
      buckets.set(JSON.stringify([group.name, bucket.id, bucket.window]), {
        fraction: bucket.remainingFraction, reset: Date.parse(bucket.resetTime ?? ""),
      });
    }
  }
  return buckets;
}
type AccountCooldownState = Partial<Record<QuotaPool, CooldownEntry>>;

export interface ModelSupport {
  supportsModel(accountId: string, model: string | null | undefined): boolean | null;
  ensureModelSupport?(accountId: string, model: string | null | undefined): Promise<boolean | null>;
  isCatalogFresh?(accountId: string): boolean;
}

interface ResolvedPoolSpec {
  /** Union of all candidate pools (used conservatively during failure verification). */
  pools: ModelQuotaPool[];
  /** Pools explicitly configured by the model or Orchestrator planner/executor settings. */
  explicitPools: ModelQuotaPool[];
  isOrchestrator: boolean;
  unknownOrchestratorRole: boolean;
}

export { groupForPool };

/** Earliest future reset among exhausted buckets in the target pool, else null. */
export function resetOfExhausted(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool,
  now = Date.now(),
): number | null {
  const group = groupForPool(groups, pool);
  let earliest: number | null = null;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > 0.001) continue;
    const at = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    if (Number.isFinite(at) && at > now && (earliest === null || at < earliest)) earliest = at;
  }
  return earliest;
}

/** True when a known quota says the account cannot serve the next request for `pool`. */
export function exhausted(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool,
  now = Date.now(),
): boolean {
  const group = groupForPool(groups, pool);
  return (group?.buckets ?? []).some((bucket) => {
    if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > 0.001) return false;
    // A bucket whose reset time has already passed is stale, not still exhausted.
    const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    if (Number.isFinite(resetAt) && resetAt <= now) return false;
    return true;
  });
}

/** Summarizes exhaustion across all quota groups actually present in `groups`. */
function observedPoolsExhausted(
  groups: readonly QuotaGroup[] | null,
  now = Date.now(),
): { anyExhausted: boolean; allExhausted: boolean } {
  const present = (["gemini", "argon", "third-party"] as const).filter(
    (pool) => groupForPool(groups, pool) !== null,
  );
  if (present.length === 0) return { anyExhausted: false, allExhausted: false };
  const anyExhausted = present.some((pool) => exhausted(groups, pool, now));
  const allExhausted = present.every((pool) => exhausted(groups, pool, now));
  return { anyExhausted, allExhausted };
}

/** True when any active bucket has a reset timestamp that has already passed. */
function hasExpiredReset(groups: readonly QuotaGroup[] | null, now = Date.now()): boolean {
  for (const group of groups ?? []) {
    for (const bucket of group.buckets) {
      if (bucket.disabled || !bucket.resetTime) continue;
      const resetAt = Date.parse(bucket.resetTime);
      if (Number.isFinite(resetAt) && resetAt <= now) return true;
    }
  }
  return false;
}

/** Minimum remaining fraction (0..1) across active buckets of `pool`, or -1 when unknown. */
function poolRemainingScore(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.max(poolRemainingScore(groups, "gemini", now), poolRemainingScore(groups, "third-party", now));
  const group = groupForPool(groups, pool);
  const fractions = (group?.buckets ?? [])
    .filter((bucket) => !bucket.disabled && bucket.remainingFraction !== null)
    .map((bucket) => {
      const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
      return Number.isFinite(resetAt) && resetAt <= now ? 1 : bucket.remainingFraction!;
    });
  if (!fractions.length) return -1;
  return Math.min(...fractions);
}

const RESET_LOW_QUOTA_FLOOR = 0.1;
const STALE_LOW_QUOTA_MS = 2 * 60_000;
const STALE_LOW_QUOTA_THRESHOLD = 0.25;

function resetLowQuotaFloor(preemptiveThreshold = 0): number {
  return Math.max(
    RESET_LOW_QUOTA_FLOOR,
    Number.isFinite(preemptiveThreshold) && preemptiveThreshold > 0 ? preemptiveThreshold : 0,
  );
}

/** True when any observed quota group has remaining fraction at or below `floor`. */
function observedPoolsLowQuota(
  groups: readonly QuotaGroup[] | null | undefined,
  floor: number,
  now = Date.now(),
): boolean {
  if (!groups) return false;
  for (const pool of ["gemini", "argon", "third-party"] as const) {
    if (groupForPool(groups, pool) === null) continue;
    const score = poolRemainingScore(groups, pool, now);
    if (score >= 0 && score <= floor) return true;
  }
  return false;
}

/** Earliest future reset timestamp among active non-empty buckets of `pool`, or Infinity when unknown or exhausted. */
function poolSoonestReset(
  groups: readonly QuotaGroup[] | null,
  pool: ModelQuotaPool | null,
  now = Date.now(),
): number {
  if (!pool) return Math.min(poolSoonestReset(groups, "gemini", now), poolSoonestReset(groups, "third-party", now));
  if (exhausted(groups, pool, now)) return Infinity;
  const group = groupForPool(groups, pool);
  let soonest = Infinity;
  for (const bucket of group?.buckets ?? []) {
    if (bucket.disabled || !bucket.resetTime) continue;
    if (bucket.remainingFraction !== null && bucket.remainingFraction <= 0.001) continue;
    const at = Date.parse(bucket.resetTime);
    if (Number.isFinite(at) && at > now && at < soonest) soonest = at;
  }
  return soonest;
}

export class FallbackController {
  private readonly chains = new Map<string, Chain>();
  /** Account id → active cooldowns (whole account or per quota pool). */
  private readonly cooldowns = new Map<string, AccountCooldownState>();
  /** Per-agent pending retry timer, canceled when a new turn starts or completes. */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  /** Agents that entered `agent.turn.before` and have not yet settled in `agent.turn.after`. */
  private readonly activeTurns = new Set<string>();
  private readonly latestTurn = new Map<string, string>();
  private readonly turnGen = new Map<string, number>();
  /** Serialized background failure-processing queues per agent so turn.after returns immediately. */
  private readonly backgroundWork = new Map<string, Promise<void>>();
  // The matching open belongs to this chain and must not cancel its next candidate.
  private readonly onReloadOpen = new Map<string, string>();
  private sequence = 0;
  private fallbackEpoch = 0;
  private disposed = false;
  private noteSeq = 0;

  constructor(
    private readonly service: AccountService,
    private readonly pending: PendingSwitches,
    private readonly models?: ModelSupport,
  ) {
    this.service.setCooldownProvider((accountId) => this.cooldownsOf(accountId));
    this.service.setDefaultResolver((accounts, strategy) => this.pickBestSync(accounts, null, strategy));
  }

  /** Runs async per-agent post-turn work in the same FIFO queue as failure handling so turn.after returns immediately. */
  enqueueAgentWork(agentId: string, task: () => Promise<void>, onError?: (error: unknown) => void): void {
    this.enqueueBackground(
      agentId,
      task,
      onError ?? ((error) => console.error(`antigravity-accounts: background work for ${agentId} failed`, error)),
    );
  }

  private enqueueBackground(agentId: string, task: () => Promise<void>, onError: (error: unknown) => void): void {
    const previous = this.backgroundWork.get(agentId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => {
        if (this.disposed) return;
        return task();
      })
      .catch(onError);
    this.backgroundWork.set(agentId, next);
    void next.finally(() => {
      if (this.backgroundWork.get(agentId) === next) this.backgroundWork.delete(agentId);
    });
  }

  /** Active (non-expired) cooldown entries for an account. */
  cooldownsOf(accountId: string): AccountCooldown[] {
    const entry = this.cooldowns.get(accountId);
    if (!entry) return [];
    const now = Date.now();
    const active: AccountCooldown[] = [];
    for (const pool of ["all", "unknown", "gemini", "argon", "third-party"] as const) {
      const item = entry[pool];
      if (!item) continue;
      if (item.until <= now) {
        delete entry[pool];
        continue;
      }
      active.push({ pool, reason: item.reason, until: new Date(item.until).toISOString() });
    }
    if (!active.length) this.cooldowns.delete(accountId);
    return active;
  }

  private activeCooldown(accountId: string, pool: QuotaPool | null): CooldownEntry | null {
    pool ??= "unknown";
    const entry = this.cooldowns.get(accountId);
    if (!entry) return null;
    const now = Date.now();
    if (entry.all) {
      if (entry.all.until > now) return entry.all;
      delete entry.all;
    }
    const pooled = entry[pool];
    if (pooled) {
      if (pooled.until > now) return pooled;
      delete entry[pool];
    }
    if (!Object.keys(entry).length) this.cooldowns.delete(accountId);
    return null;
  }

  private setCooldown(accountId: string, pool: QuotaPool, until: number, reason: FailureKind): CooldownEntry {
    const entry = this.cooldowns.get(accountId) ?? {};
    const item: CooldownEntry = {
      until,
      reason,
      baseline: pool === "unknown" && reason === "quota"
        ? quotaSnapshot(this.service.knownQuota(accountId))
        : undefined,
    };
    entry[pool] = item;
    this.cooldowns.set(accountId, entry);
    this.service.notifyChange();
    return item;
  }

  /**
   * Sets a tentative non-account cooldown unless a stronger or account-scoped cooldown already covers
   * this account/pool. Returns undefined when an existing stronger cooldown was left intact.
   */
  private setTentativeCooldown(
    accountId: string,
    pool: QuotaPool,
    until: number,
    reason: FailureKind,
  ): TentativeCooldown | undefined {
    const now = Date.now();
    const existingState = this.cooldowns.get(accountId);
    const existingAll = existingState?.all;
    if (existingAll && existingAll.until > now && (isAccountScoped(existingAll.reason) || existingAll.until >= until)) {
      return undefined;
    }
    const existingPool = existingState?.[pool];
    if (existingPool && existingPool.until > now && (isAccountScoped(existingPool.reason) || existingPool.until >= until)) {
      return undefined;
    }
    const previous = existingPool && existingPool.until > now ? existingPool : undefined;
    const item = this.setCooldown(accountId, pool, until, reason);
    return { accountId, pool, entry: item, previous };
  }

  private clearTentativeCooldown(tentative: TentativeCooldown | undefined): void {
    if (!tentative) return;
    const entry = this.cooldowns.get(tentative.accountId);
    if (!entry || entry[tentative.pool] !== tentative.entry) return;
    if (tentative.previous && tentative.previous.until > Date.now()) {
      entry[tentative.pool] = tentative.previous;
    } else {
      delete entry[tentative.pool];
      if (!Object.keys(entry).length) this.cooldowns.delete(tentative.accountId);
    }
    this.service.notifyChange();
  }

  private dropChain(agentId: string, keepTentative = false): void {
    const chain = this.chains.get(agentId);
    if (chain) this.releaseChain(agentId, chain, undefined, keepTentative);
  }

  /** Releases a specific failure chain without dropping a newer replacement chain. */
  private releaseChain(agentId: string, chain: Chain, ownerGen?: number, keepTentative = false): void {
    if (ownerGen !== undefined && chain.ownerGen !== ownerGen) return;
    if (!keepTentative) this.clearTentativeCooldown(chain.tentative);
    if (this.chains.get(agentId) === chain) this.chains.delete(agentId);
  }

  /** Clears active cooldowns for one account (or all accounts when omitted). */
  clearCooldown(accountId?: string, clearRedirects = true): boolean {
    const clearedRedirect = clearRedirects && this.pending.clearFailedRedirects(accountId);
    if (!accountId) {
      if (!this.cooldowns.size && !clearedRedirect) return false;
      this.cooldowns.clear();
      this.service.notifyChange();
      return true;
    }
    const removed = this.cooldowns.delete(accountId) || clearedRedirect;
    if (removed) this.service.notifyChange();
    return removed;
  }

  /** Automatically clears cooldowns that fresh account status proves have resolved. */
  reconcileStatus(accountId: string, status: AccountSummary["status"], quota: QuotaGroup[] | null, identityChanged = false): void {
    if (identityChanged || status === "signed-out") this.pending.clearFailedRedirects(accountId);
    const entry = this.cooldowns.get(accountId) ?? {};
    let changed = false;
    if (entry.unknown) {
      const baseline = entry.unknown.baseline;
      const reset = status === "signed-in" && baseline && [...quotaSnapshot(quota)].some(([key, now]) => {
        const old = baseline.get(key);
        return old && ((Date.now() >= old.reset && now.reset > old.reset + 60_000) ||
          (old.fraction !== null && now.fraction !== null && now.fraction >= old.fraction + 0.05 - Number.EPSILON));
      });
      if (status === "signed-out" || identityChanged || reset) {
        delete entry.unknown;
        changed = true;
      }
    }
    if (status === "signed-in" && entry.all?.reason === "auth") {
      delete entry.all;
      changed = true;
    }
    for (const pool of ["gemini", "argon", "third-party"] as const) {
      if (status === "signed-in" && entry[pool]?.reason === "quota" && !exhausted(quota, pool) && poolRemainingScore(quota, pool) > 0.01) {
        delete entry[pool];
        changed = true;
      }
    }
    if (!Object.keys(entry).length) this.cooldowns.delete(accountId);
    if (changed) this.service.notifyChange();
  }

  private cancelRetry(agentId: string): void {
    const timer = this.retryTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(agentId);
    }
  }

  invalidatePreemptive(agentId: string): void {
    this.onReloadOpen.delete(agentId);
    this.turnGen.set(agentId, ++this.sequence);
    this.cancelRetry(agentId);
  }

  /** Cancels any pending automatic retry and resets the failure chain for an agent (e.g. manual switch). */
  cancelAgent(agentId: string): void {
    this.invalidatePreemptive(agentId);
    this.dropChain(agentId);
  }

  /** Cancels all pending automatic retries, active failure chains, and in-flight handlers (e.g. fallback turned off). */
  cancelAllRetries(): void {
    this.fallbackEpoch += 1;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const chain of this.chains.values()) this.clearTentativeCooldown(chain.tentative);
    this.chains.clear();
  }

  private cancellation(agentId: string) {
    // Reserve an identity even for an agent first observed at turn.after.
    if (!this.turnGen.has(agentId)) this.turnGen.set(agentId, ++this.sequence);
    const gen = this.turnGen.get(agentId);
    const epoch = this.fallbackEpoch;
    return () =>
      this.disposed ||
      this.turnGen.get(agentId) !== gen ||
      this.fallbackEpoch !== epoch ||
      !this.service.fallbackSettings().enabled;
  }

  register(server: PluginServerContext, registerSessionHooks?: () => Array<() => void | Promise<void>>): () => Promise<void> {
    const removers: Array<() => void | Promise<void>> = [
      this.service.onStatusUpdated(({ accountId, status, quota, identityChanged }) => {
        this.reconcileStatus(accountId, status, quota, identityChanged);
      }),
      server.addHook("agent.open.before", async ({ request }) => {
        if (request.purpose === "history" || !isAntigravityProvider(request.provider)) return;
        const own = this.onReloadOpen.get(request.agentId);
        if (own && own === pendingSwitchFromMetadata(request.metadata)?.requestId) {
          this.onReloadOpen.delete(request.agentId);
          return;
        }
        this.invalidatePreemptive(request.agentId);
      }),
      server.addHook("agent.turn.before", async ({ agent, turnId }) => {
        if (!isAntigravityProvider(agent.provider)) return;
        this.invalidatePreemptive(agent.id);
        this.activeTurns.add(agent.id);
        if (turnId) this.latestTurn.set(agent.id, turnId);
        else this.latestTurn.delete(agent.id);
        const chain = this.chains.get(agent.id);
        if (chain) {
          if (chain.resumeState === "sending" || chain.resumeState === "sent") {
            chain.resumeState = "running";
          } else {
            // A fresh user-initiated turn cancels any previous failure chain and tentative cooldown.
            this.dropChain(agent.id);
          }
        }
      }),
      server.addHook("agent.archive.after", async ({ agent }) => {
        this.cancelRetry(agent.id);
        this.activeTurns.delete(agent.id);
        this.onReloadOpen.delete(agent.id);
        this.turnGen.delete(agent.id);
        this.latestTurn.delete(agent.id);
        this.dropChain(agent.id);
      }),
      // Invalidate old work on entry; confirm and attribute the finished turn
      // before its failure handler can open another provider session.
      ...(registerSessionHooks?.() ?? []),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
        if (!isAntigravityProvider(agent.provider)) return;
        const latestTurn = this.latestTurn.get(agent.id);
        if (turnId && latestTurn && turnId !== latestTurn) return;
        const resumeInFlight = this.chains.get(agent.id)?.resumeState;
        const hadActiveTurn =
          this.activeTurns.delete(agent.id) || resumeInFlight === "sending" || resumeInFlight === "sent";
        // Out-of-turn failures (no turnId and no active turn) must never invalidate an in-flight
        // failure handler, cancel an armed retry timer, or send `Continue.` to resume an old task.
        if (outcome.kind === "failed" && !turnId && !hadActiveTurn) {
          const errorText = `${outcome.error.code ?? ""} ${outcome.error.message}`;
          const outOfTurnReason = classify(outcome.error.message, outcome.error.code);
          if (!isAccountScoped(outOfTurnReason) && !(outOfTurnReason === "transient" && (QUOTA.test(errorText) || CAPACITY.test(errorText)))) {
            return;
          }
          const epochAtFailure = this.fallbackEpoch;
          const recordOutOfTurnCooldown = async (forcedAccountId?: string) => {
            await this.service.init();
            if (!this.service.fallbackSettings().enabled || this.disposed || this.fallbackEpoch !== epochAtFailure) return;
            const accountId = forcedAccountId ?? this.pending.effectiveAccountId(agent.id, agent.metadata, paseo);
            const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            const model = snapshot?.agent.model ?? ("model" in agent && typeof agent.model === "string" ? agent.model : null);
            await this.service.refreshOne(accountId, { skipPlan: true, timeoutMs: 10_000 }).catch(() => undefined);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            const verified = await this.verifyFailureReason(accountId, model, outOfTurnReason, errorText);
            if (this.disposed || !this.service.fallbackSettings().enabled || this.fallbackEpoch !== epochAtFailure) return;
            if (!isAccountScoped(verified.reason)) return;
            this.applyAccountCooldown(accountId, model, verified);
          };
          const report = (error: unknown) => {
            console.error(`antigravity-accounts: out-of-turn cooldown for ${agent.id} failed`, error);
          };
          if (this.pending.deferFailure(agent.id, (id) => { this.enqueueBackground(agent.id, () => recordOutOfTurnCooldown(id), report); })) return;
          this.enqueueBackground(agent.id, () => recordOutOfTurnCooldown(), report);
          return;
        }
        this.invalidatePreemptive(agent.id);
        if (outcome.kind !== "failed") {
          // A completed turn confirms any tentative cooldown; a canceled turn clears it.
          this.dropChain(agent.id, outcome.kind === "completed");
          return;
        }
        if (turnId) this.latestTurn.set(agent.id, turnId);
        const failedTurnStale = this.cancellation(agent.id);
        const ownerGen = this.turnGen.get(agent.id)!;
        const failedTurnId = turnId ?? this.latestTurn.get(agent.id) ?? null;
        const processFailure = async (forcedAccountId: string | undefined, deferred: boolean, historical = false) => {
          await this.service.init();
          const settings = this.service.fallbackSettings();
          if (!settings.enabled || this.disposed || (!deferred && failedTurnStale())) return;
          const accountId = forcedAccountId ?? this.pending.effectiveAccountId(agent.id, agent.metadata, paseo);
          const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
          if (this.disposed || !this.service.fallbackSettings().enabled || (!deferred && failedTurnStale())) return;
          const model = snapshot?.agent.model ?? ("model" in agent && typeof agent.model === "string" ? agent.model : null);
          const metadata = snapshot?.agent.metadata ?? agent.metadata;
          const queued = pendingSwitchFromMetadata(metadata);
          await this.handleFailure(
            paseo,
            agent.id,
            accountId,
            model,
            outcome.error,
            settings.retries,
            settings.strategy,
            queued?.requestId === runtimeAccountFromMetadata(metadata)?.consumedRequestId ? null : queued,
            snapshot?.agent.model ?? null,
            failedTurnStale, failedTurnId, deferred, historical, ownerGen,
          );
        };
        const report = (error: unknown) => {
          console.error(`antigravity-accounts: fallback for ${agent.id} failed`, error);
        };
        // Dispatch asynchronously on the shared per-agent queue (after hooks' recordTurn) so this
        // notification hook returns immediately and never hits Paseo's 30s hook timeout.
        if (this.pending.deferFailure(agent.id, (id, historical) => { this.enqueueBackground(agent.id, () => processFailure(id, true, historical), report); })) return;
        this.enqueueBackground(agent.id, () => processFailure(undefined, false), report);
      }),
    ];
    return async () => {
      await Promise.allSettled(removers.map((remove) => Promise.resolve().then(() => remove())));
    };
  }

  /**
   * Resolves the quota pools drawn by `model`. `agy acp` ignores settings.json orchestrator roles
   * and always uses the Orchestrator model's built-in roles, so Orchestrator models always use the
   * built-in unknown-roles pool specification.
   */
  private poolSpec(model: string | null | undefined): ResolvedPoolSpec {
    if (!model?.trim()) {
      return { pools: [], explicitPools: [], isOrchestrator: false, unknownOrchestratorRole: false };
    }
    if (!isOrchestratorModel(model)) {
      const pool = quotaPoolForModel(model);
      return { pools: [pool], explicitPools: [pool], isOrchestrator: false, unknownOrchestratorRole: false };
    }
    const name = model.trim().toLowerCase().replace(/^antigravity\//, "");
    if (/(?:^|[-_])(neon|carbon|hydrogen|flash)(?:$|[-_])/.test(name)) {
      return {
        pools: ["gemini", "third-party"],
        explicitPools: ["gemini"],
        isOrchestrator: true,
        unknownOrchestratorRole: true,
      };
    }
    if (/(?:^|[-_])argon(?:$|[-_])/.test(name)) {
      return {
        pools: ["argon", "third-party"],
        explicitPools: ["argon"],
        isOrchestrator: true,
        unknownOrchestratorRole: true,
      };
    }
    return {
      pools: ["gemini", "third-party"],
      explicitPools: [],
      isOrchestrator: true,
      unknownOrchestratorRole: true,
    };
  }

  private emailOfAccount(
    id: string,
    snapshotById?: ReadonlyMap<string, AccountSummary>,
    options?: { includeSignedOut?: boolean },
  ): string | null {
    const summary = snapshotById?.get(id);
    if (summary && (options?.includeSignedOut || summary.status !== "signed-out")) {
      const fromSummary = normalizeAccountEmail(summary.email);
      if (fromSummary) return fromSummary;
    }
    return this.service.normalizedEmailOf(id, options);
  }

  /**
   * Collects last-known normalized emails for the failing/current/already-tried side of fallback
   * routing (ignoring signed-out status so an auth-failed account still excludes duplicate slots).
   */
  private collectExcludedEmails(
    currentId: string | undefined,
    tried: ReadonlySet<string>,
    snapshotById?: ReadonlyMap<string, AccountSummary>,
  ): Set<string> {
    const excluded = new Set<string>();
    const add = (id: string) => {
      const email = this.emailOfAccount(id, snapshotById, { includeSignedOut: true });
      if (email) excluded.add(email);
    };
    if (currentId) add(currentId);
    for (const id of tried) add(id);
    return excluded;
  }

  private matchesExcludedEmail(account: AccountSummary, excludedEmails: ReadonlySet<string>): boolean {
    if (excludedEmails.size === 0 || account.status === "signed-out") return false;
    const email = normalizeAccountEmail(account.email) ?? this.service.normalizedEmailOf(account.id);
    return email !== null && excludedEmails.has(email);
  }

  /**
   * Combined quota + cooldown gating for launching/switching onto `accountId` under `spec`.
   * - Explicit role pools block if ANY explicit pool is cooling down or exhausted.
   * - Unknown agy default roles inspect every candidate pool (preferring pools present in the account's
   *   quota groups or currently cooling down) and combine exhaustion + cooldown per pool: the account is
   *   blocked iff NO candidate pool remains both non-exhausted and non-cooling.
   */
  private gatingProblem(
    accountId: string,
    quota: readonly QuotaGroup[] | null,
    spec: ResolvedPoolSpec,
  ): { kind: "cooldown" | "exhausted"; reason: FailureKind } | null {
    if (!spec.pools.length) {
      const cooling = this.activeCooldown(accountId, null);
      if (cooling) return { kind: "cooldown", reason: cooling.reason };
      if (quota && observedPoolsExhausted(quota).allExhausted) {
        return { kind: "exhausted", reason: "quota" };
      }
      return null;
    }
    if (!spec.isOrchestrator) {
      const pool = spec.pools[0]!;
      const cooling = this.activeCooldown(accountId, pool);
      if (cooling) return { kind: "cooldown", reason: cooling.reason };
      if (exhausted(quota, pool)) return { kind: "exhausted", reason: "quota" };
      return null;
    }
    const unknownCooling = this.activeCooldown(accountId, "unknown");
    if (unknownCooling) return { kind: "cooldown", reason: unknownCooling.reason };
    for (const pool of spec.explicitPools) {
      const cooling = this.activeCooldown(accountId, pool);
      if (cooling) return { kind: "cooldown", reason: cooling.reason };
      if (exhausted(quota, pool)) return { kind: "exhausted", reason: "quota" };
    }
    if (spec.unknownOrchestratorRole) {
      const observedPools = quota
        ? spec.pools.filter((pool) => groupForPool(quota, pool) !== null || this.activeCooldown(accountId, pool) !== null)
        : spec.pools;
      const checkPools = observedPools.length > 0 ? observedPools : spec.pools;
      let firstCooldown: CooldownEntry | null = null;
      let anyExhausted = false;
      let anyAvailable = false;
      for (const pool of checkPools) {
        const cooling = this.activeCooldown(accountId, pool);
        const drained = exhausted(quota, pool);
        if (cooling) firstCooldown ??= cooling;
        if (drained) anyExhausted = true;
        if (!cooling && !drained) anyAvailable = true;
      }
      if (!anyAvailable) {
        if (anyExhausted) return { kind: "exhausted", reason: "quota" };
        if (firstCooldown) return { kind: "cooldown", reason: firstCooldown.reason };
      }
    }
    return null;
  }

  /** Effective remaining fraction (0..1, or -1 if unknown) for scoring and proactive switches. */
  private scoreForSpec(accountId: string, quota: readonly QuotaGroup[] | null, spec: ResolvedPoolSpec): number {
    if (!spec.pools.length) return poolRemainingScore(quota, null);
    if (!spec.isOrchestrator) return poolRemainingScore(quota, spec.pools[0]!);
    if (spec.explicitPools.length > 0) {
      const scores = spec.explicitPools.map((pool) => poolRemainingScore(quota, pool));
      if (scores.every((s) => s < 0)) return -1;
      const known = scores.filter((s) => s >= 0);
      return Math.min(...known);
    }
    // Both roles use agy's unknown default: score only by currently usable (non-cooling, non-exhausted) candidate pools
    // so a cooling or exhausted pool with high remaining quota cannot inflate an account's rank.
    const usablePools = spec.pools.filter(
      (pool) => this.activeCooldown(accountId, pool) === null && !exhausted(quota, pool),
    );
    const targetPools = usablePools.length > 0 ? usablePools : spec.pools;
    return Math.max(...targetPools.map((pool) => poolRemainingScore(quota, pool)));
  }

  private soonestResetForSpec(accountId: string, quota: readonly QuotaGroup[] | null, spec: ResolvedPoolSpec): number {
    if (!spec.pools.length) return poolSoonestReset(quota, null);
    if (!spec.isOrchestrator) return poolSoonestReset(quota, spec.pools[0]!);
    if (spec.explicitPools.length > 0) {
      return Math.min(...spec.explicitPools.map((pool) => poolSoonestReset(quota, pool)));
    }
    const usable = spec.pools.filter(
      (pool) => this.activeCooldown(accountId, pool) === null && !exhausted(quota, pool),
    );
    if (usable.length === 0) return Infinity;
    return Math.min(...usable.map((pool) => poolSoonestReset(quota, pool)));
  }

  private displayPoolForSpec(spec: ResolvedPoolSpec): QuotaPool {
    if (!spec.pools.length) return "gemini";
    if (!spec.isOrchestrator) return spec.pools[0]!;
    if (spec.explicitPools.length === 1 && !spec.unknownOrchestratorRole) return spec.explicitPools[0]!;
    return "unknown";
  }

  /** Cross-checks text classification against authoritative fresh account status and quota. */
  private async verifyFailureReason(
    accountId: string,
    model: string | null | undefined,
    initial: FailureKind,
    errorText = "",
  ): Promise<{ reason: FailureKind; exhaustedPools: ModelQuotaPool[]; isOrchestrator: boolean }> {
    const status = this.service.knownStatus(accountId);
    const quota = this.service.knownQuota(accountId);
    const { pools, explicitPools, isOrchestrator, unknownOrchestratorRole } = this.poolSpec(model);

    const checkQuota =
      initial === "quota" || (initial === "transient" && (QUOTA.test(errorText) || CAPACITY.test(errorText)));
    if (checkQuota && status === "signed-in" && quota && pools.length > 0) {
      const exhaustedPools = pools.filter((pool) => exhausted(quota, pool));
      if (initial === "transient") {
        // Only upgrade an explicit capacity/transient 429 to quota when it can be attributed to a known
        // active role pool, or when ALL candidate pools for an unknown-role Orchestrator are exhausted.
        if (!unknownOrchestratorRole) {
          if (exhaustedPools.length > 0) return { reason: "quota", exhaustedPools, isOrchestrator };
        } else {
          const explicitExhausted = explicitPools.filter((pool) => exhausted(quota, pool));
          if (explicitExhausted.length > 0) {
            return { reason: "quota", exhaustedPools: explicitExhausted, isOrchestrator };
          }
          const presentPools = pools.filter((pool) => groupForPool(quota, pool) !== null);
          const checkPools = presentPools.length > 0 ? presentPools : pools;
          if (checkPools.every((pool) => exhausted(quota, pool))) {
            return { reason: "quota", exhaustedPools, isOrchestrator };
          }
        }
      } else {
        if (exhaustedPools.length > 0) {
          return { reason: "quota", exhaustedPools, isOrchestrator };
        }
        // Never downgrade Orchestrator 429s to transient when an underlying default role pool is unknown.
        if (isOrchestrator && unknownOrchestratorRole) {
          return { reason: "quota", exhaustedPools: [], isOrchestrator };
        }
        const allHealthy = pools.every((pool) => !exhausted(quota, pool) && poolRemainingScore(quota, pool) > 0.05);
        if (allHealthy) {
          return { reason: "transient", exhaustedPools: [], isOrchestrator };
        }
      }
    }

    if (initial === "auth") {
      if (status === "signed-out") {
        return { reason: "auth", exhaustedPools: [], isOrchestrator };
      }
      const hasToken = accountId === SYSTEM_ACCOUNT_ID || (await this.service.hasSignInFile(accountId));
      if (!hasToken) {
        return { reason: "auth", exhaustedPools: [], isOrchestrator };
      }
      if (status === "signed-in") {
        return { reason: "error", exhaustedPools: [], isOrchestrator };
      }
      // Probe returned an error/timeout while a token still exists: avoid locking the whole account for 6h.
      return { reason: "transient", exhaustedPools: [], isOrchestrator };
    }

    return { reason: initial, exhaustedPools: [], isOrchestrator };
  }

  private applyAccountCooldown(
    accountId: string,
    model: string | null,
    verified: { reason: FailureKind; exhaustedPools: ModelQuotaPool[]; isOrchestrator: boolean },
  ): void {
    if (verified.reason === "auth") {
      this.setCooldown(accountId, "all", Date.now() + 6 * 3_600_000, "auth");
      return;
    }
    const knownQuota = this.service.knownQuota(accountId);
    if (verified.reason === "quota" && verified.exhaustedPools.length > 0) {
      for (const pool of verified.exhaustedPools) {
        const until = resetOfExhausted(knownQuota, pool) ?? Date.now() + (knownQuota ? 30 * 60_000 : 10 * 60_000);
        this.setCooldown(accountId, pool, until, "quota");
      }
      return;
    }
    const pool: QuotaPool =
      verified.isOrchestrator || !model?.trim() ? "unknown" : quotaPoolForModel(model);
    const until =
      verified.reason === "quota"
        ? ((pool !== "unknown" ? resetOfExhausted(knownQuota, pool) : null) ??
            Date.now() + (knownQuota ? 30 * 60_000 : 10 * 60_000))
        : Date.now() + 10 * 60_000;
    this.setCooldown(accountId, pool, until, verified.reason);
  }

  /** Chooses a higher-quota account while creating or opening a session. */
  async lowQuotaTarget(accountId: string, model?: string | null, excluded: ReadonlySet<string> = new Set()): Promise<string | null> {
    if (!model?.trim()) return null;
    const deadline = Date.now() + 1500;
    const order = () => JSON.stringify(orderedAccountIds(this.service.store.readonlyData()));
    const remaining = (id: string) => this.remainingQuota(id, model);
    for (let attempt = 0; attempt < 2; attempt++) {
      const settings = this.service.fallbackSettings();
      const score = remaining(accountId);
      if (!settings.enabled || settings.preemptiveThreshold <= 0 || score < 0 || score > settings.preemptiveThreshold) return null;
      const orderBefore = order();
      const next = await this.pickHealthyNext(accountId, new Set([accountId, ...excluded]), model, settings.strategy, {
        minScore: score + 0.05, requireKnownQuota: true, budgetMs: deadline - Date.now(),
      });
      const latest = this.service.fallbackSettings();
      if (latest.strategy !== settings.strategy || order() !== orderBefore) continue;
      const current = remaining(accountId);
      if (!next || !latest.enabled || latest.preemptiveThreshold <= 0 || current < 0 ||
          current > latest.preemptiveThreshold || remaining(next) <= current + 0.05 || !this.isEligible(next, model)) return null;
      return next;
    }
    return null;
  }

  remainingQuota(accountId: string, model?: string | null) {
    const spec = this.poolSpec(model);
    return this.scoreForSpec(accountId, this.service.knownQuota(accountId), spec);
  }

  supportsModel(accountId: string, model?: string | null): boolean {
    return !model?.trim() || this.models?.supportsModel(accountId, model) !== false;
  }

  isEligible(accountId: string, model?: string | null): boolean {
    if (accountId === SYSTEM_ACCOUNT_ID && this.service.isSystemHidden?.()) return false;
    if (this.service.isRemoving?.(accountId) || this.service.lastProbeTimedOut?.(accountId)) return false;
    const account = this.service.store.get(accountId);
    const enabled = accountId === SYSTEM_ACCOUNT_ID ? this.service.store.readonlyData().systemFallbackEnabled :
      account?.unsafeDetail === null && account.fallbackEnabled && !this.service.isUnsafe?.(accountId);
    const hasModel = Boolean(model && model.trim());
    const spec = this.poolSpec(model);
    const quota = this.service.knownQuota(accountId);
    return enabled === true && this.service.knownStatus(accountId) !== "signed-out" &&
      this.gatingProblem(accountId, quota, spec) === null &&
      (!hasModel || this.models?.supportsModel(accountId, model) !== false);
  }

  private async handleFailure(
    paseo: PaseoApi,
    agentId: string,
    current: string,
    model: string | null,
    error: { message: string; code?: string },
    retries: number,
    strategy: FallbackStrategy,
    userPending: ReturnType<typeof pendingSwitchFromMetadata>,
    expectedModel: string | null,
    failedTurnStale: () => boolean,
    failedTurnId: string | null,
    deferred: boolean,
    historical: boolean,
    ownerGen: number,
  ): Promise<void> {
    const stale = () =>
      historical ||
      failedTurnStale() ||
      !this.service.fallbackSettings().enabled ||
      (failedTurnId !== null && this.latestTurn.get(agentId) !== failedTurnId);
    const errorText = `${error.code ?? ""} ${error.message}`;
    const initialReason = classify(error.message, error.code);
    const pool = quotaPoolForModel(model);
    const fromLabel = this.service.labelOf(current);
    const message = error.message.slice(0, 400);
    // The failure may have changed the quota; refresh first and verify classification against live state.
    await this.service.refreshOne(current, { skipPlan: true, timeoutMs: 10_000 }).catch(() => undefined);
    const verified = await this.verifyFailureReason(current, model, initialReason, errorText);
    const reason = verified.reason;
    const accountScoped = isAccountScoped(reason);
    if (this.disposed || !this.service.fallbackSettings().enabled || (stale() && (!deferred || !accountScoped))) return;
    const existing = this.chains.get(agentId);
    let chain: Chain;
    if (!stale() && existing) {
      if (existing.resumeState !== "idle") {
        chain = existing;
        chain.resumeState = "idle";
        chain.ownerGen = ownerGen;
      } else {
        this.clearTentativeCooldown(existing.tentative);
        chain = { attempts: 0, tried: new Set<string>(), ownerGen, resumeState: "idle" };
      }
      this.chains.set(agentId, chain);
      chain.tried.add(current);
    } else if (!stale()) {
      chain = { attempts: 0, tried: new Set<string>([current]), ownerGen, resumeState: "idle" };
      this.chains.set(agentId, chain);
    } else {
      chain = { attempts: 0, tried: new Set<string>(), ownerGen, resumeState: "idle" };
    }

    const maxRetries = !accountScoped && chain.probedFallback ? 0 : retries;
    if (!stale() && !accountScoped && chain.attempts < maxRetries) {
      chain.attempts += 1;
      const attempt = chain.attempts;
      await this.note(paseo, agentId, { event: "retry", reason, from: fromLabel, to: null, attempt, retries, message });
      if (stale()) {
        this.releaseChain(agentId, chain, ownerGen);
        return;
      }
      this.scheduleRetry(agentId, attempt * 5000, () => this.resume(paseo, agentId, stale, chain, ownerGen));
      return;
    }

    // If a fallback probe account also fails with a non-account error, treat it as a session failure:
    // release any tentative cooldown on the first account and stop instead of burning more accounts.
    if (!accountScoped && chain.probedFallback) {
      this.releaseChain(agentId, chain, ownerGen);
      if (!stale()) {
        await this.note(paseo, agentId, {
          event: "exhausted",
          reason,
          from: fromLabel,
          to: null,
          attempt: chain.attempts,
          retries,
          message,
          sessionFailure: true,
        });
      }
      return;
    }

    const abortTentative = () => {
      if (chain.tentative || chain.probedFallback) this.releaseChain(agentId, chain, ownerGen);
    };
    if (accountScoped) {
      this.applyAccountCooldown(current, model, verified);
    } else {
      const cooldownPool: QuotaPool = verified.isOrchestrator || !model?.trim() ? "unknown" : pool;
      const until =
        reason === "transient" && initialReason === "quota"
          ? Date.now() + 3 * 60_000
          : Date.now() + 10 * 60_000;
      chain.probedFallback = true;
      chain.tentative = this.setTentativeCooldown(current, cooldownPool, until, reason);
    }
    if (stale()) {
      abortTentative();
      return;
    }

    // Keep trying candidates when one fails to open (e.g. an account that lacks the agent's model).
    let preferred: string | null = null;
    if (userPending?.source === "user" && userPending.accountId !== current &&
        !this.pending.isRequestInvalid(agentId, userPending.requestId)) {
      const id = userPending.accountId;
      if (!await this.healthOf(id, model) && (!model?.trim() || this.models?.supportsModel(id, model) !== false)) preferred = id;
      else {
        chain.tried.add(id);
        console.warn(`antigravity-accounts: queued account ${id} is unavailable for ${agentId}; trying fallback candidates`);
      }
    }
    let lastDecision: RoutingDecision | undefined;
    for (;;) {
      let next: string | null = preferred;
      let probeTimedOut = false;
      if (!next) {
        const picked = await this.pickHealthyNextDetailed(current, chain.tried, model, strategy);
        next = picked.id;
        probeTimedOut = picked.timedOut;
        lastDecision = picked.decision;
      }
      preferred = null;
      if (stale()) {
        abortTentative();
        return;
      }
      if (!next) {
        this.releaseChain(agentId, chain, ownerGen);
        await this.note(paseo, agentId, {
          event: "exhausted",
          reason,
          from: fromLabel,
          to: null,
          attempt: chain.attempts,
          retries,
          message,
          ...(probeTimedOut ? { probeTimedOut: true } : {}),
          ...(lastDecision ? { decision: lastDecision } : {}),
        });
        return;
      }
      chain.tried.add(next);
      const continueOn = async (obsolete: () => boolean) => {
        if (obsolete()) {
          abortTentative();
          return;
        }
        chain.attempts = 0;
        await this.note(paseo, agentId, {
          event: "switch", reason, from: fromLabel, to: this.service.labelOf(next),
          attempt: 0, retries, message,
          ...(lastDecision ? { decision: lastDecision } : {}),
        });
        if (!obsolete()) await this.resume(paseo, agentId, obsolete, chain, ownerGen);
        else abortTentative();
      };
      let own: string | undefined;
      try {
        const outcome = await switchAgentAccount(paseo, this.service, this.pending, {
          agentId, accountId: next, source: "fallback", when: "now", expectedFrom: current, expectedModel,
          shouldAbort: stale, requireNotRunning: true,
          onReloadStart: requestId => {
            own = requestId;
            this.onReloadOpen.set(agentId, requestId);
          },
        });
        if (stale() || outcome.result !== "switched") {
          abortTentative();
          return;
        }
      } catch (switchError) {
        if (stale()) {
          abortTentative();
          return;
        }
        console.warn(
          `antigravity-accounts: fallback candidate ${next} could not take ${agentId}:`,
          switchError instanceof Error ? switchError.message : String(switchError),
        );
        continue;
      } finally {
        if (this.onReloadOpen.get(agentId) === own) this.onReloadOpen.delete(agentId);
      }
      await continueOn(stale);
      return;
    }
  }

  /**
   * Synchronous best-account pick from already-loaded account state (used for UI default preview).
   */
  pickBestSync(
    accounts: readonly AccountSummary[],
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
  ): string | null {
    const hasModel = Boolean(model && model.trim());
    const lowFloor = resetLowQuotaFloor(this.service.fallbackSettings().preemptiveThreshold);
    const candidates: Array<{
      id: string;
      orderIndex: number;
      score: number;
      soonestReset: number;
      partiallyExhausted: boolean;
      lowQuota: boolean;
    }> = [];
    for (let index = 0; index < accounts.length; index += 1) {
      const account = accounts[index]!;
      if (
        !account.usable ||
        !account.fallbackEnabled ||
        account.status === "signed-out" ||
        this.service.isRemoving?.(account.id) ||
        this.service.lastProbeTimedOut?.(account.id) ||
        isProbeTimedOut(account)
      ) {
        continue;
      }
      const spec = this.poolSpec(model);
      if (this.gatingProblem(account.id, account.quota, spec) !== null) continue;
      if (hasModel && this.models?.supportsModel(account.id, model) === false) continue;
      const score = this.scoreForSpec(account.id, account.quota, spec);
      candidates.push({
        id: account.id,
        orderIndex: index,
        score,
        soonestReset: this.soonestResetForSpec(account.id, account.quota, spec),
        partiallyExhausted: !hasModel && observedPoolsExhausted(account.quota).anyExhausted,
        lowQuota: !hasModel ? observedPoolsLowQuota(account.quota, lowFloor) : score >= 0 && score <= lowFloor,
      });
    }
    if (!candidates.length) return null;
    if (strategy === "quota") {
      candidates.sort(
        (a, b) =>
          Number(a.partiallyExhausted) - Number(b.partiallyExhausted) ||
          b.score - a.score ||
          a.orderIndex - b.orderIndex,
      );
    } else if (strategy === "reset") {
      candidates.sort((a, b) => {
        if (a.partiallyExhausted !== b.partiallyExhausted) {
          return Number(a.partiallyExhausted) - Number(b.partiallyExhausted);
        }
        if (a.lowQuota !== b.lowQuota) {
          return Number(a.lowQuota) - Number(b.lowQuota);
        }
        if (a.lowQuota) {
          return b.score - a.score || a.soonestReset - b.soonestReset || a.orderIndex - b.orderIndex;
        }
        return a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex;
      });
    } else {
      candidates.sort(
        (a, b) =>
          Number(a.partiallyExhausted) - Number(b.partiallyExhausted) ||
          a.orderIndex - b.orderIndex,
      );
    }
    return candidates[0]!.id;
  }

  /** Explains why each account was selected or excluded for a model using current snapshots. */
  async previewRouting(
    model?: string | null,
    workspaceId?: string | null,
  ): Promise<RoutingDecision> {
    await this.service.init();
    const state = await this.service.state();
    const strategy = state.fallback.strategy;
    const lowFloor = resetLowQuotaFloor(state.fallback.preemptiveThreshold);
    const hasModel = Boolean(model && model.trim());
    const wsDefault = this.service.workspaceDefaultFor(workspaceId);
    const effectiveDefault = wsDefault ?? state.defaultAccountId;
    const ordered = state.accounts;
    const orderedById = new Map(ordered.map((account) => [account.id, account]));
    const spec = this.poolSpec(model);
    const candidates: RoutingCandidate[] = [];
    const eligible: Array<{
      id: string;
      orderIndex: number;
      score: number;
      soonestReset: number;
      partiallyExhausted: boolean;
      lowQuota: boolean;
    }> = [];

    for (let index = 0; index < ordered.length; index += 1) {
      const account = ordered[index]!;
      const known = this.service.knownQuota(account.id);
      const rawScore = this.scoreForSpec(account.id, known, spec);
      const score = rawScore >= 0 ? rawScore : null;
      const gate = this.gatingProblem(account.id, known, spec);
      let reason: RoutingExclusionReason = "eligible";
      if (!account.usable || this.service.isRemoving?.(account.id)) reason = "unusable";
      else if (account.status === "signed-out") reason = "signed-out";
      else if (this.service.lastProbeTimedOut?.(account.id) || isProbeTimedOut(account)) reason = "probe-timeout";
      else if (!account.fallbackEnabled && effectiveDefault === "auto") reason = "fallback-disabled";
      else if (gate?.kind === "cooldown") reason = "cooldown";
      else if (hasModel && this.models?.supportsModel(account.id, model) === false) reason = "unsupported-model";
      else if (gate?.kind === "exhausted") reason = "exhausted";

      candidates.push({
        accountId: account.id,
        label: account.label,
        score,
        checkedAt: account.checkedAt,
        reason,
      });
      if (reason === "eligible") {
        eligible.push({
          id: account.id,
          orderIndex: index,
          score: rawScore,
          soonestReset: this.soonestResetForSpec(account.id, known, spec),
          partiallyExhausted: !hasModel && observedPoolsExhausted(known).anyExhausted,
          lowQuota: !hasModel ? observedPoolsLowQuota(known, lowFloor) : rawScore >= 0 && rawScore <= lowFloor,
        });
      }
    }

    let chosenId: string | null = null;
    if (effectiveDefault !== "auto") {
      const direct = candidates.find((c) => c.accountId === effectiveDefault);
      if (direct?.reason === "eligible") {
        chosenId = direct.accountId;
      } else {
        // Designated default is unavailable: reuse the same-email exclusion rule used by fallback routing.
        const excludedEmails = this.collectExcludedEmails(effectiveDefault, new Set(), orderedById);
        if (excludedEmails.size > 0) {
          const sameEmailIds = new Set<string>();
          for (const candidate of candidates) {
            if (candidate.accountId === effectiveDefault || candidate.reason !== "eligible") continue;
            const acc = orderedById.get(candidate.accountId);
            if (acc && this.matchesExcludedEmail(acc, excludedEmails)) {
              candidate.reason = "same-email";
              sameEmailIds.add(candidate.accountId);
            }
          }
          if (sameEmailIds.size > 0) {
            for (let i = eligible.length - 1; i >= 0; i -= 1) {
              if (sameEmailIds.has(eligible[i]!.id)) eligible.splice(i, 1);
            }
          }
        }
      }
    }
    if (!chosenId && eligible.length > 0) {
      if (strategy === "quota") {
        eligible.sort(
          (a, b) =>
            Number(a.partiallyExhausted) - Number(b.partiallyExhausted) ||
            b.score - a.score ||
            a.orderIndex - b.orderIndex,
        );
      } else if (strategy === "reset") {
        eligible.sort((a, b) => {
          if (a.partiallyExhausted !== b.partiallyExhausted) {
            return Number(a.partiallyExhausted) - Number(b.partiallyExhausted);
          }
          if (a.lowQuota !== b.lowQuota) {
            return Number(a.lowQuota) - Number(b.lowQuota);
          }
          if (a.lowQuota) {
            return b.score - a.score || a.soonestReset - b.soonestReset || a.orderIndex - b.orderIndex;
          }
          return a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex;
        });
      } else {
        eligible.sort(
          (a, b) =>
            Number(a.partiallyExhausted) - Number(b.partiallyExhausted) ||
            a.orderIndex - b.orderIndex,
        );
      }
      chosenId = eligible[0]!.id;
    }
    const chosenLabel = chosenId ? this.service.labelOf(chosenId) : null;
    return {
      model: hasModel ? model!.trim() : null,
      pool: hasModel ? this.displayPoolForSpec(spec) : "gemini",
      strategy,
      chosenId,
      chosenLabel,
      timedOut: false,
      candidates,
    };
  }

  /**
   * Picks the best eligible account from an ordered list using shared eligibility rules,
   * short bounded probes for unknown profiles (never risking hook timeouts), and optional score bounds.
   * When the probe budget expires, falls back to the in-memory account snapshot so already-known
   * healthy candidates are still evaluated instead of being discarded en masse.
   */
  private async selectFromOrderedDetailed(
    ordered: readonly AccountSummary[],
    tried: ReadonlySet<string>,
    model: string | null | undefined,
    strategy: FallbackStrategy,
    options?: {
      minScore?: number;
      requireKnownQuota?: boolean;
      budgetMs?: number;
      currentId?: string;
      allAccounts?: readonly AccountSummary[];
    },
    initialRevision?: number,
  ): Promise<{ id: string | null; timedOut: boolean; decision: RoutingDecision }> {
    const hasModel = Boolean(model && model.trim());
    const minScore = options?.minScore;
    const requireKnownQuota = options?.requireKnownQuota === true;
    const totalBudget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + totalBudget;
    // Reserve a small tail window so already-known candidates still get verified when probes run slow.
    const probeDeadline = Date.now() + Math.max(0, totalBudget - Math.min(1200, Math.floor(totalBudget * 0.2)));
    let timedOut = false;
    let lastAccounts = ordered;
    let lastRevision = initialRevision;
    const reasons = new Map<string, RoutingExclusionReason>();
    const spec = this.poolSpec(model);

    const initialById = new Map((options?.allAccounts ?? ordered).map((account) => [account.id, account]));
    const excludedEmails = this.collectExcludedEmails(options?.currentId, tried, initialById);
    const hasExcludedEmail = (account: AccountSummary): boolean => this.matchesExcludedEmail(account, excludedEmails);

    const freshAccounts = async (): Promise<readonly AccountSummary[]> => {
      const remaining = deadline - Date.now();
      if (remaining > 150) {
        const fresh = await awaitWithin(this.service.state(), remaining);
        if (fresh) {
          lastAccounts = fresh.accounts;
          lastRevision = fresh.revision;
          return lastAccounts;
        }
      }
      // At or near the deadline, read the latest synchronous in-memory snapshot instead of discarding all candidates.
      const live = this.service.cachedAccountsSnapshot();
      if (live.length > 0) {
        lastAccounts = live;
        lastRevision = this.service.currentRevision();
        return lastAccounts;
      }
      if (lastRevision !== undefined && this.service.currentRevision() === lastRevision) return lastAccounts;
      return lastAccounts;
    };
    const probe = async (accountId: string, remaining: number): Promise<boolean> => {
      const timeoutMs = Math.min(4500, remaining);
      const request = this.service.refreshOne(accountId, { skipPlan: true, timeoutMs });
      const res = await awaitWithin(request.then(() => true), timeoutMs).catch(() => undefined);
      // Treat both outer awaitWithin expiry and inner CLI timeout (which resolves refreshOne with error status) as probe timeout.
      if (res === undefined || this.service.lastProbeTimedOut?.(accountId)) {
        timedOut = true;
        return false;
      }
      return true;
    };

    const isFreshUnsupported = (accountId: string): boolean => {
      if (!hasModel || !this.models) return false;
      if (this.models.supportsModel(accountId, model) !== false) return false;
      // Only pre-filter negative catalog results while the catalog is still within TTL so upgraded accounts can re-probe.
      return this.models.isCatalogFresh ? this.models.isCatalogFresh(accountId) : true;
    };

    const eligibleBeforeProbe: AccountSummary[] = [];
    for (const account of ordered) {
      if (options?.currentId && account.id === options.currentId) {
        reasons.set(account.id, "current");
        continue;
      }
      if (tried.has(account.id)) {
        reasons.set(account.id, "tried");
        continue;
      }
      if (!account.usable || this.service.isRemoving?.(account.id)) {
        reasons.set(account.id, "unusable");
        continue;
      }
      if (account.status === "signed-out") {
        reasons.set(account.id, "signed-out");
        continue;
      }
      if (!account.fallbackEnabled) {
        reasons.set(account.id, "fallback-disabled");
        continue;
      }
      if (this.gatingProblem(account.id, null, spec)?.kind === "cooldown") {
        reasons.set(account.id, "cooldown");
        continue;
      }
      if (isFreshUnsupported(account.id)) {
        reasons.set(account.id, "unsupported-model");
        continue;
      }
      if (hasExcludedEmail(account)) {
        reasons.set(account.id, "same-email");
        continue;
      }
      eligibleBeforeProbe.push(account);
    }

    const buildDecision = (chosenId: string | null, snapshotAccounts: readonly AccountSummary[]): RoutingDecision => {
      const byId = new Map(snapshotAccounts.map((a) => [a.id, a]));
      const candidates: RoutingCandidate[] = ordered.map((orig) => {
        const fresh = byId.get(orig.id) ?? orig;
        const known = this.service.knownQuota(fresh.id);
        const rawScore = this.scoreForSpec(fresh.id, known, spec);
        return {
          accountId: fresh.id,
          label: fresh.label,
          score: rawScore >= 0 ? rawScore : null,
          checkedAt: fresh.checkedAt,
          reason: reasons.get(fresh.id) ?? "eligible",
        };
      });
      return {
        model: hasModel ? model!.trim() : null,
        pool: hasModel ? this.displayPoolForSpec(spec) : "gemini",
        strategy,
        chosenId,
        chosenLabel: chosenId ? this.service.labelOf(chosenId) : null,
        timedOut,
        candidates,
      };
    };

    if (!eligibleBeforeProbe.length) {
      return { id: null, timedOut: false, decision: buildDecision(null, ordered) };
    }

    const evaluate = (account: AccountSummary, orderIndex: number) => {
      if (!account.usable || this.service.isRemoving?.(account.id)) {
        reasons.set(account.id, "unusable");
        return null;
      }
      if (account.status === "signed-out") {
        reasons.set(account.id, "signed-out");
        return null;
      }
      if (!account.fallbackEnabled) {
        reasons.set(account.id, "fallback-disabled");
        return null;
      }
      const known = this.service.knownQuota(account.id);
      const gate = this.gatingProblem(account.id, known, spec);
      if (gate?.kind === "cooldown") {
        reasons.set(account.id, "cooldown");
        return null;
      }
      if (isFreshUnsupported(account.id)) {
        reasons.set(account.id, "unsupported-model");
        return null;
      }
      if (hasExcludedEmail(account)) {
        reasons.set(account.id, "same-email");
        return null;
      }
      if (gate?.kind === "exhausted") {
        reasons.set(account.id, "exhausted");
        return null;
      }
      if (this.service.lastProbeTimedOut?.(account.id)) {
        timedOut = true;
        reasons.set(account.id, "probe-timeout");
        return null;
      }
      const score = this.scoreForSpec(account.id, known, spec);
      if (requireKnownQuota && score < 0) {
        reasons.set(account.id, "unknown-quota");
        return null;
      }
      if (minScore !== undefined && (score < 0 || score <= minScore)) {
        reasons.set(account.id, score < 0 ? "unknown-quota" : "low-score");
        return null;
      }
      reasons.set(account.id, "eligible");
      const lowFloor = resetLowQuotaFloor(this.service.fallbackSettings().preemptiveThreshold);
      return {
        id: account.id,
        orderIndex,
        score,
        soonestReset: this.soonestResetForSpec(account.id, known, spec),
        partiallyExhausted: !hasModel && observedPoolsExhausted(known).anyExhausted,
        lowQuota: !hasModel ? observedPoolsLowQuota(known, lowFloor) : score >= 0 && score <= lowFloor,
      };
    };

    const verifyCandidate = async (id: string): Promise<boolean> => {
      if (id !== SYSTEM_ACCOUNT_ID) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          timedOut = true;
          reasons.set(id, "probe-timeout");
          return false;
        }
        const hasToken = await awaitWithin(this.service.hasSignInFile(id), remaining);
        if (hasToken === undefined) {
          timedOut = true;
          reasons.set(id, "probe-timeout");
          return false;
        }
        if (!hasToken) {
          reasons.set(id, "signed-out");
          return false;
        }
      }
      if (!hasModel || !this.models) return true;
      const fresh = this.models.isCatalogFresh ? this.models.isCatalogFresh(id) : true;
      const known = this.models.supportsModel(id, model);
      if (known !== null && fresh) {
        if (!known) reasons.set(id, "unsupported-model");
        return known;
      }
      const remaining = deadline - Date.now();
      if (!this.models.ensureModelSupport || remaining <= 0) {
        return known !== false;
      }
      const supported = await awaitWithin(
        this.models.ensureModelSupport(id, model).catch(() => null),
        Math.min(4000, remaining),
      );
      if (supported === false) {
        reasons.set(id, "unsupported-model");
        return false;
      }
      return true;
    };

    // Priority order can short-circuit as soon as the first eligible non-partially-exhausted candidate checks out.
    if (strategy === "order") {
      let fallbackPartial: { id: string; accounts: readonly AccountSummary[] } | null = null;
      for (let index = 0; index < eligibleBeforeProbe.length; index += 1) {
        const account = eligibleBeforeProbe[index]!;
        if (account.status === "unknown" && account.id !== SYSTEM_ACCOUNT_ID) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            const hasToken = await awaitWithin(this.service.hasSignInFile(account.id), remaining);
            if (hasToken === false) {
              reasons.set(account.id, "signed-out");
              continue;
            }
          }
        }
        const needsProbe =
          (account.status === "unknown" && (account.id !== SYSTEM_ACCOUNT_ID || requireKnownQuota)) ||
          Boolean(this.service.lastProbeTimedOut?.(account.id)) ||
          hasExpiredReset(this.service.knownQuota(account.id));
        let candidateTimedOut = false;
        if (needsProbe) {
          const remaining = probeDeadline - Date.now();
          if (remaining > 50) {
            candidateTimedOut = !(await probe(account.id, remaining));
          } else {
            timedOut = true;
            candidateTimedOut = true;
          }
        }
        const accounts = await freshAccounts();
        const fresh = accounts.find((entry) => entry.id === account.id);
        if (!fresh) continue;
        if ((candidateTimedOut && fresh.status === "unknown") || this.service.lastProbeTimedOut?.(account.id)) {
          // Skip any candidate with a live or cached CLI timeout so known-healthy accounts always win until a probe succeeds.
          timedOut = true;
          reasons.set(account.id, "probe-timeout");
          continue;
        }
        const picked = evaluate(fresh, index);
        if (picked && (await verifyCandidate(picked.id))) {
          if (picked.partiallyExhausted) {
            if (!fallbackPartial) fallbackPartial = { id: picked.id, accounts };
            continue;
          }
          return { id: picked.id, timedOut, decision: buildDecision(picked.id, accounts) };
        }
      }
      if (fallbackPartial) {
        return {
          id: fallbackPartial.id,
          timedOut,
          decision: buildDecision(fallbackPartial.id, fallbackPartial.accounts),
        };
      }
      return { id: null, timedOut, decision: buildDecision(null, lastAccounts) };
    }

    // For quota/reset strategies, probe unknown, previously timed-out, expired-window, or stale low-quota profiles with bounded concurrency.
    const lowFloor = resetLowQuotaFloor(this.service.fallbackSettings().preemptiveThreshold);
    const isStaleLowQuota = (account: AccountSummary): boolean => {
      if (account.status !== "signed-in" || !account.checkedAt) return false;
      const checkedMs = Date.parse(account.checkedAt);
      if (!Number.isFinite(checkedMs) || Date.now() - checkedMs < STALE_LOW_QUOTA_MS) return false;
      const known = this.service.knownQuota(account.id);
      if (!known) return false;
      const probeThreshold = Math.max(lowFloor, STALE_LOW_QUOTA_THRESHOLD);
      if (!hasModel) return observedPoolsLowQuota(known, probeThreshold);
      const s = this.scoreForSpec(account.id, known, spec);
      return s >= 0 && s <= probeThreshold;
    };
    const rawToProbe = eligibleBeforeProbe.filter(
      (account) =>
        (account.status === "unknown" && (account.id !== SYSTEM_ACCOUNT_ID || requireKnownQuota)) ||
        Boolean(this.service.lastProbeTimedOut?.(account.id)) ||
        hasExpiredReset(this.service.knownQuota(account.id)) ||
        isStaleLowQuota(account),
    );
    const toProbe: AccountSummary[] = [];
    const skippedUnsigned = new Set<string>();
    for (const account of rawToProbe) {
      if (account.status === "unknown" && account.id !== SYSTEM_ACCOUNT_ID) {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          const hasToken = await awaitWithin(this.service.hasSignInFile(account.id), remaining);
          if (hasToken === false) {
            reasons.set(account.id, "signed-out");
            skippedUnsigned.add(account.id);
            continue;
          }
        }
      }
      toProbe.push(account);
    }
    const toProbeIds = new Set(toProbe.map((account) => account.id));
    const hasKnownHealthy = eligibleBeforeProbe.some(
      (account) =>
        account.status === "signed-in" &&
        !toProbeIds.has(account.id) &&
        !skippedUnsigned.has(account.id) &&
        this.gatingProblem(account.id, this.service.knownQuota(account.id), spec) === null &&
        !this.service.lastProbeTimedOut?.(account.id),
    );
    const effectiveProbeDeadline = hasKnownHealthy ? Math.min(probeDeadline, Date.now() + 3500) : probeDeadline;
    const timedOutProbes = new Set<string>();
    if (toProbe.length > 0) {
      let cursor = 0;
      const worker = async () => {
        while (cursor < toProbe.length) {
          const remaining = effectiveProbeDeadline - Date.now();
          if (remaining <= 50) {
            timedOut = true;
            while (cursor < toProbe.length) {
              timedOutProbes.add(toProbe[cursor++]!.id);
            }
            break;
          }
          const next = toProbe[cursor++]!;
          const ok = await probe(next.id, remaining);
          if (!ok) timedOutProbes.add(next.id);
        }
      };
      const concurrency = Math.min(3, toProbe.length);
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    const accounts = await freshAccounts();
    const freshById = new Map(accounts.map((entry) => [entry.id, entry]));
    const candidates: Array<{
      id: string;
      orderIndex: number;
      score: number;
      soonestReset: number;
      partiallyExhausted: boolean;
      lowQuota: boolean;
    }> = [];
    for (let index = 0; index < eligibleBeforeProbe.length; index += 1) {
      const fresh = freshById.get(eligibleBeforeProbe[index]!.id);
      if (!fresh || skippedUnsigned.has(fresh.id)) continue;
      if (timedOutProbes.has(fresh.id) && (fresh.status === "unknown" || this.service.lastProbeTimedOut?.(fresh.id))) {
        reasons.set(fresh.id, "probe-timeout");
        continue;
      }
      const evaluated = evaluate(fresh, index);
      if (evaluated) candidates.push(evaluated);
    }

    if (!candidates.length) return { id: null, timedOut, decision: buildDecision(null, accounts) };
    if (strategy === "quota") {
      candidates.sort(
        (a, b) =>
          Number(a.partiallyExhausted) - Number(b.partiallyExhausted) ||
          b.score - a.score ||
          a.orderIndex - b.orderIndex,
      );
    } else if (strategy === "reset") {
      candidates.sort((a, b) => {
        if (a.partiallyExhausted !== b.partiallyExhausted) {
          return Number(a.partiallyExhausted) - Number(b.partiallyExhausted);
        }
        if (a.lowQuota !== b.lowQuota) {
          return Number(a.lowQuota) - Number(b.lowQuota);
        }
        if (a.lowQuota) {
          return b.score - a.score || a.soonestReset - b.soonestReset || a.orderIndex - b.orderIndex;
        }
        return a.soonestReset - b.soonestReset || b.score - a.score || a.orderIndex - b.orderIndex;
      });
    }
    for (const candidate of candidates) {
      if (await verifyCandidate(candidate.id)) {
        return { id: candidate.id, timedOut, decision: buildDecision(candidate.id, accounts) };
      }
    }
    return { id: null, timedOut, decision: buildDecision(null, accounts) };
  }

  /**
   * Picks the best eligible account across all accounts for a new agent (Auto routing mode).
   */
  async pickBest(
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { budgetMs?: number; tried?: ReadonlySet<string> },
  ): Promise<string | null> {
    const budget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + budget;
    const state = await awaitWithin(this.service.state(), budget);
    const accounts = state?.accounts ?? this.service.cachedAccountsSnapshot();
    if (!accounts.length) return null;
    const picked = await this.selectFromOrderedDetailed(
      accounts,
      options?.tried ?? new Set(),
      model,
      strategy,
      { budgetMs: Math.max(0, deadline - Date.now()) },
      state?.revision ?? this.service.currentRevision(),
    );
    return picked.id;
  }

  /**
   * The next account after `current` that can take work for `model`, respecting `fallbackEnabled`,
   * cooldowns for the model's quota pool, model support, and the configured selection strategy.
   */
  async pickNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number },
  ): Promise<string | null> {
    const detailed = await this.pickNextDetailed(current, tried, model, strategy, options);
    return detailed.id;
  }

  private async pickNextDetailed(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy: FallbackStrategy = this.service.fallbackSettings().strategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number },
  ): Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }> {
    const budget = options?.budgetMs ?? 8000;
    const deadline = Date.now() + budget;
    const state = await awaitWithin(this.service.state(), budget);
    const accounts = state?.accounts ?? this.service.cachedAccountsSnapshot();
    if (!accounts.length) return { id: null, timedOut: true };
    const index = accounts.findIndex((account) => account.id === current);
    const ordered = index < 0 ? accounts : [...accounts.slice(index + 1), ...accounts.slice(0, index)];
    return this.selectFromOrderedDetailed(
      ordered,
      tried,
      model,
      strategy,
      { ...options, currentId: current, allAccounts: accounts, budgetMs: Math.max(0, deadline - Date.now()) },
      state?.revision ?? this.service.currentRevision(),
    );
  }

  private async pickHealthyDetailed(
    model: string | null | undefined,
    tried: ReadonlySet<string>,
    budgetMs: number,
    pick: (rejected: ReadonlySet<string>, remaining: number) => Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }>,
  ): Promise<{ id: string | null; timedOut: boolean; decision?: RoutingDecision }> {
    const deadline = Date.now() + budgetMs;
    const rejected = new Set(tried);
    let anyTimedOut = false;
    let lastDecision: RoutingDecision | undefined;
    while (Date.now() < deadline + 50) {
      const remaining = Math.max(0, deadline - Date.now());
      const res = await pick(rejected, remaining);
      if (res.timedOut) anyTimedOut = true;
      if (res.decision) lastDecision = res.decision;
      const id = res.id;
      if (!id || rejected.has(id)) break;
      rejected.add(id);
      try {
        this.service.assertAccountOpenable(id);
      } catch {
        continue;
      }
      // Respect strict caller budgets (e.g. short 200ms checks) while keeping a brief grace window for normal 8s budgets.
      const left = deadline - Date.now();
      const verifyMs = budgetMs >= 1000 ? Math.max(800, left) : left;
      const reason = verifyMs > 0 ? await awaitWithin(this.healthOf(id, model), verifyMs) : undefined;
      if (reason === undefined) {
        anyTimedOut = true;
        if (lastDecision) {
          lastDecision = {
            ...lastDecision,
            chosenId: null,
            chosenLabel: null,
            timedOut: true,
            candidates: lastDecision.candidates.map((c) =>
              c.accountId === id ? { ...c, reason: "probe-timeout" } : c,
            ),
          };
        }
        continue;
      }
      if (reason === null && this.isEligible(id, model)) {
        return {
          id,
          timedOut: anyTimedOut,
          decision: lastDecision ? { ...lastDecision, timedOut: anyTimedOut } : undefined,
        };
      }
      if (lastDecision && lastDecision.chosenId === id) {
        const mappedReason: RoutingExclusionReason =
          reason === "quota"
            ? "exhausted"
            : reason === "auth"
              ? "signed-out"
              : "unusable";
        lastDecision = {
          ...lastDecision,
          chosenId: null,
          chosenLabel: null,
          timedOut: anyTimedOut,
          candidates: lastDecision.candidates.map((c) =>
            c.accountId === id ? { ...c, reason: mappedReason } : c,
          ),
        };
      }
    }
    return {
      id: null,
      timedOut: anyTimedOut,
      decision: lastDecision
        ? { ...lastDecision, chosenId: null, chosenLabel: null, timedOut: anyTimedOut }
        : undefined,
    };
  }

  async pickHealthyBest(model?: string | null, tried: ReadonlySet<string> = new Set(), options?: { budgetMs?: number }) {
    const res = await this.pickHealthyDetailed(model, tried, options?.budgetMs ?? 8000, async (rejected, budgetMs) => {
      const deadline = Date.now() + budgetMs;
      const state = await awaitWithin(this.service.state(), budgetMs);
      const accounts = state?.accounts ?? this.service.cachedAccountsSnapshot();
      if (!accounts.length) return { id: null, timedOut: true };
      return this.selectFromOrderedDetailed(
        accounts,
        rejected,
        model,
        this.service.fallbackSettings().strategy,
        { budgetMs: Math.max(0, deadline - Date.now()) },
        state?.revision ?? this.service.currentRevision(),
      );
    });
    return res.id;
  }

  async pickHealthyNext(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy?: FallbackStrategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number },
  ) {
    const res = await this.pickHealthyNextDetailed(current, tried, model, strategy, options);
    return res.id;
  }

  private pickHealthyNextDetailed(
    current: string,
    tried: ReadonlySet<string>,
    model?: string | null,
    strategy?: FallbackStrategy,
    options?: { minScore?: number; requireKnownQuota?: boolean; budgetMs?: number },
  ) {
    return this.pickHealthyDetailed(model, tried, options?.budgetMs ?? 8000, (rejected, budgetMs) =>
      this.pickNextDetailed(current, rejected, model, strategy, { ...options, budgetMs }),
    );
  }

  /**
   * Why an account cannot take a session right now, or null. Uses only what is already known:
   * a missing sign-in file, a signed-out or unsafe account, an exhausted quota, or a cooldown.
   */
  async healthOf(accountId: string, model?: string | null): Promise<FailureKind | null> {
    if (this.service.isRemoving?.(accountId)) return "auth";
    const spec = this.poolSpec(model);
    const hasModel = Boolean(model && model.trim());
    const state = await this.service.state();
    const account = state.accounts.find((entry) => entry.id === accountId);
    if (!account || !account.usable || account.status === "signed-out") return "auth";
    const knownQuota = this.service.knownQuota(accountId);
    const gate = this.gatingProblem(accountId, knownQuota, spec);
    if (gate) return gate.reason;
    if (account.kind === "profile" && !(await this.service.hasSignInFile(accountId))) return "auth";
    if (hasModel && this.models?.supportsModel(accountId, model) === false) return "error";
    return null;
  }

  noteOpen(paseo: PaseoApi, agentId: string, from: string, to: string, reason: FailureKind) {
    return this.note(paseo, agentId, {
      event: "switch", reason, from: this.service.labelOf(from), to: this.service.labelOf(to),
      attempt: 0, retries: this.service.fallbackSettings().retries, message: "",
    });
  }

  /** Sends the resume prompt unless the agent is already busy, archived, or fallback was turned off. */
  private async resume(
    paseo: PaseoApi,
    agentId: string,
    stale: () => boolean,
    chain: Chain,
    ownerGen: number,
  ): Promise<void> {
    const release = () => this.releaseChain(agentId, chain, ownerGen);
    if (stale() || !this.service.fallbackSettings().enabled) {
      release();
      return;
    }
    const handle = paseo.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    if (
      stale() ||
      !this.service.fallbackSettings().enabled ||
      !snapshot ||
      snapshot.agent.archivedAt ||
      snapshot.agent.activeTurn ||
      snapshot.agent.status === "running" ||
      snapshot.agent.status === "initializing"
    ) {
      release();
      return;
    }
    chain.resumeState = "sending";
    try {
      if (stale() || !this.service.fallbackSettings().enabled) {
        chain.resumeState = "idle";
        release();
        return;
      }
      await handle.send(RESUME_PROMPT);
      if (chain.resumeState === "sending") chain.resumeState = "sent";
    } catch (error) {
      if (chain.resumeState === "sending") {
        chain.resumeState = "idle";
        release();
      }
      throw error;
    }
  }

  private async note(paseo: PaseoApi, agentId: string, event: FallbackEvent): Promise<void> {
    await paseo.agents
      .ref(agentId)
      .timeline.append({
        type: "plugin",
        id: `fallback-${Date.now()}-${++this.noteSeq}`,
        kind: FALLBACK_TIMELINE_KIND,
        version: 1,
        data: event,
      })
      .catch((error: unknown) => console.error("antigravity-accounts: could not add the fallback note", error));
  }

  private scheduleRetry(agentId: string, ms: number, task: () => Promise<void>): void {
    this.cancelRetry(agentId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(agentId);
      void task().catch((error: unknown) => console.error("antigravity-accounts: retry failed", error));
    }, ms);
    this.retryTimers.set(agentId, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.activeTurns.clear();
    this.turnGen.clear();
    this.latestTurn.clear();
    this.onReloadOpen.clear();
    this.chains.clear();
  }
}
