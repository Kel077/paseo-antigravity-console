import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  AUTO_ACCOUNT_ID,
  SYSTEM_ACCOUNT_ID,
  groupForPool,
  isProbeTimedOut,
  type AccountCooldown,
  type AccountSummary,
  type AccountsState,
  type BackgroundRefreshMode,
  type ConsoleThemeId,
  type DefaultAccountId,
  type FallbackSettings,
  type FallbackStrategy,
  type HiddenUi,
  type ModelQuotaPool,
  type QuotaGroup,
  type QuotaRecoveryEvent,
  type SavedFiles,
  type SignInPhase,
  type SignInStatus,
} from "../shared/contracts";
import {
  agyVersion,
  probeAccount,
  probeAccountIdentity,
  readAccountEmailObservation,
  readPlan,
  redactDetail,
  type AccountIdentityProbe,
  type AccountPlan,
} from "./agy";
import { AccountHistory } from "./accountHistory";
import { ActiveEmailReader, normalizeEmail } from "./activeEmail";
import { dataDir, displayPath, resolveAgy } from "./paths";
import {
  deleteSignIn,
  ensureProfile,
  profileSignInFingerprint,
  recoverSavedFiles,
  recoveryFolder,
  removeProfile,
  savedFiles,
  scanAfterSignIn,
  systemSignInFingerprint,
} from "./profile";
import { RETRYABLE_INPUT_PREFIX, SignInManager } from "./signin";
import { AccountStore, orderedAccountIds, type StoreData, type StoredAccount } from "./store";

const statusFile = () => path.join(dataDir(), "status.json");

/** Normalizes an account email (trimmed, lower-cased) for duplicate detection and fallback deduplication. */
export function normalizeAccountEmail(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * While the System sign-in is visible and signed in, returns the id of the first profile account
 * (in list order) whose normalized email matches the System sign-in's email and is not signed out.
 */
export function findSystemDuplicateOf(
  accounts: readonly AccountSummary[],
  systemHidden: boolean,
): string | null {
  if (systemHidden) return null;
  const system = accounts.find((account) => account.id === SYSTEM_ACCOUNT_ID);
  if (!system || system.status !== "signed-in") return null;
  const systemEmail = normalizeAccountEmail(system.email);
  if (!systemEmail) return null;
  for (const account of accounts) {
    if (account.kind !== "profile" || account.status === "signed-out") continue;
    if (normalizeAccountEmail(account.email) === systemEmail) return account.id;
  }
  return null;
}

export interface QuotaProbeOptions {
  skipPlan?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowUnsafe?: boolean;
}

export interface RefreshOneOptions {
  forcePlan?: boolean;
  skipPlan?: boolean;
  timeoutMs?: number;
  allowUnsafe?: boolean;
}

export class AccountWaitTimeout extends Error {
  readonly retryable = true;
  constructor() { super("Account selection timed out during launch."); }
}

function abortError(signal: AbortSignal) {
  const reason = "reason" in signal ? signal.reason : undefined;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error("Account selection was aborted."), { name: "AbortError" });
}

export function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

/** Stop waiting without cancelling a shared operation needed by other callers. */
export async function waitForSignal<T>(task: Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  if (!signal && timeoutMs === undefined) return task;
  let timer: NodeJS.Timeout | undefined;
  let aborted: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    if (signal) {
      aborted = () => reject(abortError(signal));
      if (signal.aborted) aborted();
      else signal.addEventListener("abort", aborted, { once: true });
    }
    if (timeoutMs !== undefined) timer = setTimeout(() => reject(new AccountWaitTimeout()), timeoutMs);
  });
  try {
    const value = await Promise.race([stop, task]);
    checkSignal(signal);
    return value;
  } finally {
    clearTimeout(timer);
    if (aborted) signal?.removeEventListener("abort", aborted);
  }
}

interface RuntimeStatus {
  status: AccountSummary["status"];
  statusDetail: string | null;
  checkedAt: string | null;
  quota: QuotaGroup[] | null;
  /** Identity verified for this quota probe; absent in legacy status caches. */
  quotaEmail?: string | null;
  /** The plan agy reported, and when it was last asked. */
  plan: AccountPlan | null;
  planCheckedAt: string | null;
}

function usageTimedOut(status: RuntimeStatus | undefined) {
  return isProbeTimedOut(status);
}

function mergeCredentialFiles(existing: readonly string[], discovered: readonly string[]): string[] {
  return [...new Set([...existing, ...discovered])].sort((a, b) => a.localeCompare(b));
}

/**
 * Compares two isolated per-invocation observations of the system account (before and after a
 * profile sign-in attempt). Never trusts stale persisted `systemEmail` or historical log caches.
 * Returns an unsafe reason string when the system sign-in changed, was cleared, or could not be
 * freshly confirmed; returns null when the system sign-in is confirmed unchanged.
 */
export function evaluateSystemIdentityChange(
  before: AccountIdentityProbe,
  after: AccountIdentityProbe,
): string | null {
  if (after.status === "error") {
    return "Could not confirm that the system sign-in remained unchanged (system probe failed or timed out). Check the system sign-in before trying again.";
  }
  if (before.status === "error") {
    return "Could not verify the system sign-in baseline before sign-in completed. Check the system sign-in before trying again.";
  }
  if (before.status === "signed-out") {
    if (after.status === "signed-out") return null;
    return "The system sign-in changed while this account was signing in. Check the system sign-in before trying again.";
  }
  if (after.status === "signed-out") {
    return "The system sign-in was cleared while this account was signing in. Check the system sign-in before trying again.";
  }
  // Both before and after are signed-in: require matching non-empty emails so a silent account switch cannot pass.
  if (!before.email || !after.email) {
    return "Could not confirm the system account email before or after sign-in. Check the system sign-in before trying again.";
  }
  if (after.email !== before.email) {
    return "The system sign-in changed while this account was signing in. Check the system sign-in before trying again.";
  }
  return null;
}

const UNKNOWN: RuntimeStatus = {
  status: "unknown",
  statusDetail: null,
  checkedAt: null,
  quota: null,
  plan: null,
  planCheckedAt: null,
};

/** Plans rarely change: ask again after this long, or sooner while none is known. */
const PLAN_MAX_AGE_MS = 6 * 60 * 60_000;
const PLAN_RETRY_MS = 30 * 60_000;
const REFRESH_CONCURRENCY = 3;
const CHANGE_DEBOUNCE_MS = 100;

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]!);
    }
  });
  await Promise.all(workers);
}

export interface StatusUpdateEvent {
  accountId: string;
  status: AccountSummary["status"];
  quota: QuotaGroup[] | null;
  signedInChanged: boolean;
  identityChanged?: boolean;
}

/** Owns the account list, sign-in state, and change notifications. */
export class AccountService {
  constructor(private readonly usageHistory?: AccountHistory, private readonly activeEmail = new ActiveEmailReader()) {}
  private usageLog?: { at: number; result: ReturnType<typeof readAccountEmailObservation> };
  private credentialSeenAt = -1;
  readonly store = new AccountStore();
  readonly signIns = new SignInManager();
  private readonly runtime = new Map<string, RuntimeStatus>();
  private readonly probing = new Map<
    string,
    { epoch: number; task: Promise<void>; usageReady: Promise<void>; forcePlanRequested: boolean }
  >();
  private readonly epochs = new Map<string, number>();
  private readonly authOperations = new Map<string, Promise<unknown>>();
  private readonly probeSeq = new Map<string, number>();
  private readonly appliedProbeSeq = new Map<string, number>();
  private readonly statusWaiters = new Map<string, Set<() => void>>();
  private readonly emailWrites = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(revision: number) => void>();
  private readonly statusListeners = new Set<(event: StatusUpdateEvent) => void>();
  private readonly signInStatuses = new Map<string, SignInStatus>();
  private readonly signInBaselines = new Map<string, AccountIdentityProbe>();
  private readonly activeVerifications = new Set<string>();
  private readonly removing = new Set<string>();
  /** Last known normalized email per account, retained when a probe discovers signed-out so fallback still knows which email failed. */
  private readonly lastKnownEmails = new Map<string, string>();
  /** In-memory isolation overlay so isolation takes effect immediately even if persisting accounts.json fails. */
  private readonly memoryUnsafe = new Map<string, string>();
  /** In-memory overlay of discovered credential files pending confirmed persistence to accounts.json. */
  private readonly memoryCredentials = new Map<string, Set<string>>();
  /** Visible, retryable persistence errors when recording credentials or isolation state failed. */
  private readonly pendingPersistenceErrors = new Map<string, string>();
  private readonly exhaustedPools = new Map<string, Set<ModelQuotaPool>>();
  private readonly recentRecoveries: QuotaRecoveryEvent[] = [];
  private activeRefreshAll: Promise<void> | null = null;
  private activeSingleRefreshes = 0;
  private activeProbeSlots = 0;
  private readonly probeSlotQueue: Array<() => void> = [];
  private disposed = false;
  private cooldownProvider: (accountId: string) => AccountCooldown[] = () => [];
  private modelProvider: (accountId: string) => string[] | null = () => null;
  private defaultResolver: (accounts: readonly AccountSummary[], strategy: FallbackStrategy) => string | null = () => null;
  /** Starts from the clock so it keeps increasing across daemon and plugin restarts. */
  private revision = Date.now();
  private agyPath: string | null = null;
  private agyVersionValue: string | null = null;
  private agyChecked = false;

  private initialized: Promise<void> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private statusDirty = false;
  private notifyTimer: NodeJS.Timeout | null = null;
  private pendingFlushTimer: NodeJS.Timeout | null = null;
  private pendingFlushAttempts = 0;
  private statusWriting: Promise<void> = Promise.resolve();
  private statusWriteSeq = 0;

  private async withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeProbeSlots >= REFRESH_CONCURRENCY) {
      await new Promise<void>((resolve) => this.probeSlotQueue.push(resolve));
    }
    this.activeProbeSlots += 1;
    try {
      return await fn();
    } finally {
      this.activeProbeSlots -= 1;
      const next = this.probeSlotQueue.shift();
      if (next) next();
    }
  }

  private isUnsafeAccount(accountId: string): boolean {
    if (accountId === SYSTEM_ACCOUNT_ID) return false;
    return Boolean(this.memoryUnsafe.get(accountId) ?? this.store.get(accountId)?.unsafeDetail);
  }

  /** True when a profile account has been isolated after credential leakage or failed verification. */
  isUnsafe(accountId: string): boolean {
    return this.isUnsafeAccount(accountId);
  }

  /** True while an account is inside the serialized removal sequence; prevents concurrent profile recreation. */
  isRemoving(accountId: string): boolean {
    return this.removing.has(accountId);
  }

  /**
   * First profile account (list order) that is usable and not signed out, or null when none qualifies.
   * Single source of truth for `canHideSystem`, hiding default reassignment, and automatic restore.
   * Deliberately ignores transient `removing` state so pre-removal checks cannot flip `systemHidden`.
   */
  firstEligibleProfileId(data: Readonly<StoreData> = this.store.readonlyData()): string | null {
    const accountsById = new Map(data.accounts.map((account) => [account.id, account]));
    for (const id of orderedAccountIds(data, { includeHiddenSystem: true })) {
      if (id === SYSTEM_ACCOUNT_ID) continue;
      const account = accountsById.get(id);
      if (!account) continue;
      const unsafeDetail = this.memoryUnsafe.get(id) ?? account.unsafeDetail;
      if (unsafeDetail !== null) continue;
      const status = this.runtime.get(id)?.status ?? "unknown";
      if (status === "signed-out") continue;
      return id;
    }
    return null;
  }

  /** True when at least one profile account is usable and not signed out. */
  canHideSystem(data: Readonly<StoreData> = this.store.readonlyData()): boolean {
    return this.firstEligibleProfileId(data) !== null;
  }

  /** True when System sign-in is hidden and at least one eligible profile keeps the list non-empty. */
  isSystemHidden(data: Readonly<StoreData> = this.store.readonlyData()): boolean {
    return data.systemHidden && this.canHideSystem(data);
  }

  /**
   * Single source of truth for the System sign-in's current email (and matching cached quota/plan
   * when the terminal keyring switched logins since the last probe). Shared by display,
   * `systemDuplicateOf`, and fallback `same-email` deduplication.
   */
  private systemDisplayState(
    data: Readonly<StoreData>,
    rawSystem = false,
  ): { email: string | null; quota: QuotaGroup[] | null; plan: string | null; checkedAt: string | null } {
    const system = this.runtime.get(SYSTEM_ACCOUNT_ID) ?? UNKNOWN;
    if (!rawSystem && system.status !== "signed-out") {
      const active = this.usageHistory?.emailAt(Date.now()) ?? null;
      if (active) {
        this.lastKnownEmails.set(SYSTEM_ACCOUNT_ID, active);
        if (active !== data.systemEmail?.toLowerCase()) {
          const snapshot = this.usageHistory?.quotaFor(active) ?? null;
          return {
            email: active,
            quota: snapshot?.quota ?? null,
            plan: snapshot?.plan ?? null,
            checkedAt: snapshot ? new Date(snapshot.checkedAt).toISOString() : null,
          };
        }
      }
    }
    return {
      email: data.systemEmail,
      quota: system.quota,
      plan: system.plan?.name ?? null,
      checkedAt: system.checkedAt,
    };
  }

  /**
   * Normalized email for `accountId` from the single authoritative source.
   * When `includeSignedOut` is true, returns the last known normalized email even if the account
   * was probed as signed-out (used for the failing/current/tried side of `same-email` exclusion).
   */
  normalizedEmailOf(accountId: string, options?: { includeSignedOut?: boolean }): string | null {
    const data = this.store.readonlyData();
    const status = this.runtime.get(accountId)?.status;
    if (accountId === SYSTEM_ACCOUNT_ID) {
      if (!options?.includeSignedOut && status === "signed-out") return null;
      const live = normalizeAccountEmail(this.systemDisplayState(data).email);
      if (live) return live;
      if (options?.includeSignedOut) {
        return (
          this.lastKnownEmails.get(SYSTEM_ACCOUNT_ID) ??
          normalizeAccountEmail(this.usageHistory?.emailAt(Date.now())) ??
          null
        );
      }
      return null;
    }
    if (!options?.includeSignedOut && status === "signed-out") return null;
    const stored = normalizeAccountEmail(this.store.get(accountId)?.email);
    if (stored) return stored;
    if (options?.includeSignedOut) {
      return (
        this.lastKnownEmails.get(accountId) ??
        normalizeAccountEmail(this.runtime.get(accountId)?.quotaEmail) ??
        normalizeAccountEmail(this.usageHistory?.forSlot(accountId, Date.now())) ??
        null
      );
    }
    return null;
  }

  /**
   * Keeps `systemHidden` and `defaultAccountId` consistent inside a store write whenever a profile
   * is removed, signed out, or marked unsafe.
   */
  private reconcileSystemHiddenInStore(
    data: StoreData,
    options?: { invalidatedDefaultId?: string },
  ): boolean {
    const replacement = this.firstEligibleProfileId(data);
    let restored = false;
    if (data.systemHidden && !replacement) {
      data.systemHidden = false;
      restored = true;
    }
    if (options?.invalidatedDefaultId && data.defaultAccountId === options.invalidatedDefaultId) {
      data.defaultAccountId = data.systemHidden && replacement ? replacement : SYSTEM_ACCOUNT_ID;
    }
    return restored;
  }

  /** True when the latest runtime probe for `accountId` ended in a CLI/usage timeout. */
  lastProbeTimedOut(accountId: string): boolean {
    return usageTimedOut(this.runtime.get(accountId));
  }

  private rememberCredentials(accountId: string, files?: readonly string[]): void {
    if (!files || files.length === 0) return;
    let set = this.memoryCredentials.get(accountId);
    if (!set) {
      set = new Set();
      this.memoryCredentials.set(accountId, set);
    }
    for (const file of files) set.add(file);
  }

  private clearPersistedCredentials(accountId: string, persisted: readonly string[]): void {
    const set = this.memoryCredentials.get(accountId);
    if (!set) return;
    for (const file of persisted) set.delete(file);
    if (set.size === 0) this.memoryCredentials.delete(accountId);
  }

  /** Union of persisted and pending in-memory credential paths for safe recovery, removal, and sign-out. */
  effectiveCredentialFiles(accountId: string): string[] {
    const stored = this.store.get(accountId)?.credentialFiles ?? [];
    const pending = this.memoryCredentials.get(accountId);
    return pending && pending.size > 0 ? mergeCredentialFiles(stored, [...pending]) : [...stored];
  }

  private recordPersistenceError(accountId: string, error: unknown): boolean {
    const detail = redactDetail(error instanceof Error ? error.message : String(error)).slice(0, 200);
    const label = this.labelOf(accountId);
    const message = `Could not save sign-in isolation or credential index for ${label} (${detail}). Retrying automatically while keeping in-memory protection active.`;
    const changed = this.pendingPersistenceErrors.get(accountId) !== message;
    this.pendingPersistenceErrors.set(accountId, message);
    if (changed) {
      console.error(`antigravity-accounts: failed to persist account safety metadata for ${accountId}:`, error);
    }
    return changed;
  }

  private schedulePendingStateFlush(): void {
    if (this.disposed || this.pendingFlushTimer) return;
    if (this.memoryCredentials.size === 0 && this.pendingPersistenceErrors.size === 0) return;
    const delays = [5_000, 30_000, 60_000];
    const delay = delays[Math.min(this.pendingFlushAttempts, delays.length - 1)]!;
    this.pendingFlushTimer = setTimeout(() => {
      this.pendingFlushTimer = null;
      void this.flushPendingAccountState();
    }, delay);
    this.pendingFlushTimer.unref?.();
  }

  /**
   * Retries persisting any pending in-memory credential paths or isolation records to accounts.json.
   * Serializes per-account via `changeProfileAuth` and reads pending state ONLY after acquiring the
   * lock so a delayed retry can never overwrite a completed re-sign-in, sign-out, or account removal.
   */
  async flushPendingAccountState(targetAccountId?: string): Promise<void> {
    if (this.disposed || this.store.readOnlyReason()) return;
    const dirtyIds = targetAccountId
      ? this.memoryCredentials.has(targetAccountId) || this.pendingPersistenceErrors.has(targetAccountId)
        ? [targetAccountId]
        : []
      : [...new Set([...this.memoryCredentials.keys(), ...this.pendingPersistenceErrors.keys()])];
    if (dirtyIds.length === 0) return;

    let anyFailed = false;
    let anyErrorChanged = false;
    let anySucceeded = false;

    for (const accountId of dirtyIds) {
      await this.changeProfileAuth(accountId, async () => {
        if (this.disposed || this.store.readOnlyReason()) return;
        if (!this.memoryCredentials.has(accountId) && !this.pendingPersistenceErrors.has(accountId)) return;
        const snapshotCreds = [...(this.memoryCredentials.get(accountId) ?? [])];
        const snapshotUnsafe = this.memoryUnsafe.get(accountId);
        if (snapshotCreds.length === 0 && !snapshotUnsafe) {
          this.pendingPersistenceErrors.delete(accountId);
          return;
        }
        try {
          await this.store.update((data) => {
            const entry = data.accounts.find((candidate) => candidate.id === accountId);
            if (!entry) return;
            if (snapshotCreds.length > 0) {
              entry.credentialFiles = mergeCredentialFiles(entry.credentialFiles, snapshotCreds);
            }
            if (snapshotUnsafe) {
              entry.unsafeDetail = snapshotUnsafe;
              this.reconcileSystemHiddenInStore(data, { invalidatedDefaultId: accountId });
            }
          });
          this.clearPersistedCredentials(accountId, snapshotCreds);
          this.pendingPersistenceErrors.delete(accountId);
          anySucceeded = true;
        } catch (error) {
          anyFailed = true;
          if (this.recordPersistenceError(accountId, error)) anyErrorChanged = true;
        }
      });
    }

    if (anyFailed) {
      this.pendingFlushAttempts += 1;
      this.schedulePendingStateFlush();
      if (anyErrorChanged || anySucceeded) this.changed();
      return;
    }
    if (anySucceeded) {
      this.pendingFlushAttempts = 0;
      this.changed();
      if (this.memoryCredentials.size > 0) this.schedulePendingStateFlush();
    }
  }

  /** Persists unsafe/credential state while the caller already holds `changeProfileAuth(accountId)`. */
  private async persistUnsafeLocked(
    accountId: string,
    unsafeDetail: string,
    ownCredentials?: readonly string[],
  ): Promise<void> {
    this.memoryUnsafe.set(accountId, unsafeDetail);
    this.rememberCredentials(accountId, ownCredentials);
    this.changed();
    if (this.disposed) return;
    const credsSnapshot = this.effectiveCredentialFiles(accountId);
    try {
      await this.store.update((data) => {
        const entry = data.accounts.find((candidate) => candidate.id === accountId);
        if (entry) {
          if (credsSnapshot.length > 0) {
            entry.credentialFiles = mergeCredentialFiles(entry.credentialFiles, credsSnapshot);
          }
          entry.unsafeDetail = unsafeDetail;
        }
        this.reconcileSystemHiddenInStore(data, { invalidatedDefaultId: accountId });
      });
      this.clearPersistedCredentials(accountId, credsSnapshot);
      this.pendingPersistenceErrors.delete(accountId);
      this.pendingFlushAttempts = 0;
      this.changed();
      if (this.memoryCredentials.size > 0) this.schedulePendingStateFlush();
    } catch (error) {
      // Keep in-memory unsafeDetail + credential protection active and surface the failure visibly for backoff retry.
      const errorChanged = this.recordPersistenceError(accountId, error);
      this.schedulePendingStateFlush();
      if (errorChanged) this.changed();
    }
  }

  private async markAccountUnsafe(
    accountId: string,
    unsafeDetail: string,
    ownCredentials?: readonly string[],
  ): Promise<void> {
    this.memoryUnsafe.set(accountId, unsafeDetail);
    this.rememberCredentials(accountId, ownCredentials);
    this.changed();
    if (this.disposed) return;
    await this.changeProfileAuth(accountId, async () => {
      // Re-check live state inside the lock so a completed sign-out or successful re-sign-in is never clobbered.
      const currentUnsafe = this.memoryUnsafe.get(accountId);
      if (!currentUnsafe) return;
      await this.persistUnsafeLocked(accountId, currentUnsafe);
    });
  }

  /**
   * Probes the system account with its own exclusive per-invocation temporary log file (never
   * reading historical logs, emailCache, or interfering with concurrent verifications via shared epochs).
   */
  private async probeSystemIdentity(): Promise<AccountIdentityProbe> {
    if (this.disposed) return { status: "error", email: null };
    const agy = await this.agy();
    if (!agy) return { status: "error", email: null };
    return probeAccountIdentity(agy, SYSTEM_ACCOUNT_ID, 12_000);
  }

  /**
   * Re-probes the system account in isolation and compares against the pre-submit baseline.
   * Concurrent verifications each own their own probe result and never invalidate each other.
   */
  private async verifySystemIdentityAfterSignIn(
    systemBefore: AccountIdentityProbe,
  ): Promise<string | null> {
    if (this.disposed) return null;
    const systemAfter = await this.probeSystemIdentity();
    if (this.disposed) return null;
    return evaluateSystemIdentityChange(systemBefore, systemAfter);
  }

  private trackQuotaRecovery(accountId: string, quota: QuotaGroup[] | null): void {
    const prev = this.exhaustedPools.get(accountId) ?? new Set<ModelQuotaPool>();
    const next = new Set<ModelQuotaPool>();
    const now = Date.now();
    if (quota) {
      for (const pool of ["gemini", "argon", "third-party"] as const) {
        const group = groupForPool(quota, pool);
        if (!group) continue;
        const isExhausted = group.buckets.some((bucket) => {
          if (bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction > 0.001) return false;
          const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
          if (Number.isFinite(resetAt) && resetAt <= now) return false;
          return true;
        });
        if (isExhausted) {
          next.add(pool);
        } else if (prev.has(pool)) {
          const recoveredAt = new Date(now).toISOString();
          this.recentRecoveries.push({
            accountId,
            label: this.labelOf(accountId),
            pool,
            recoveredAt,
          });
          while (this.recentRecoveries.length > 10) this.recentRecoveries.shift();
        }
      }
    }
    this.exhaustedPools.set(accountId, next);
  }

  private prunedRecoveries(): QuotaRecoveryEvent[] {
    const cutoff = Date.now() - 15 * 60_000;
    while (this.recentRecoveries.length > 0 && Date.parse(this.recentRecoveries[0]!.recoveredAt) < cutoff) {
      this.recentRecoveries.shift();
    }
    return [...this.recentRecoveries];
  }

  /** Loads the account list and the last known statuses, so a restart shows quota at once. */
  init(): Promise<void> {
    this.initialized ??= (async () => {
      await this.store.load();
      try {
        const raw = JSON.parse(await fs.readFile(statusFile(), "utf8")) as Record<string, RuntimeStatus>;
        for (const [id, status] of Object.entries(raw)) {
          // Older caches have no plan fields.
          if (id === SYSTEM_ACCOUNT_ID || this.store.get(id)) this.runtime.set(id, { ...UNKNOWN, ...status });
        }
      } catch {
        // No cache yet.
      }
      const loadedData = this.store.readonlyData();
      const loadedSystemEmail = normalizeAccountEmail(loadedData.systemEmail);
      if (loadedSystemEmail) this.lastKnownEmails.set(SYSTEM_ACCOUNT_ID, loadedSystemEmail);
      for (const account of loadedData.accounts) {
        const normalized = normalizeAccountEmail(account.email);
        if (normalized) this.lastKnownEmails.set(account.id, normalized);
      }
      if (this.store.readonlyData().systemHidden && !this.canHideSystem() && this.store.isWritable()) {
        await this.store
          .update((data) => {
            this.reconcileSystemHiddenInStore(data);
          })
          .catch((error: unknown) => {
            console.warn("antigravity-accounts: could not persist systemHidden restore during init", error);
          });
      }
      if (this.usageHistory) {
        this.usageHistory.refresh();
        for (const acc of this.buildAccountsSnapshot({ includeHiddenSystem: true, rawSystem: true })) {
          const runtime = this.runtime.get(acc.id);
          const email = runtime?.quotaEmail === undefined ? acc.email : runtime.quotaEmail;
          const checkedAt = Date.parse(acc.checkedAt ?? "");
          if (acc.status === "signed-in" && email && Number.isFinite(checkedAt)) {
            this.usageHistory.record(acc.id, email, checkedAt, { quota: acc.quota ?? [], plan: acc.plan, checkedAt });
          } else if (acc.kind === "profile" && acc.email) {
            this.usageHistory.record(acc.id, acc.email, Date.now());
          }
        }
      }
    })();
    return this.initialized;
  }

  /** Sample at the turn/refresh boundary; a delayed hook still resolves its original timestamp. */
  async syncUsageIdentity(at = Date.now()): Promise<void> {
    if (!this.usageHistory) return;
    await this.init();
    const history = this.usageHistory;
    const previous = history.emailAt(at);
    history.refresh();
    const active = await this.activeEmail.observe(at);
    if (this.disposed) return;
    if (active.email) {
      this.credentialSeenAt = Math.max(this.credentialSeenAt, active.sinceMs);
      history.record(SYSTEM_ACCOUNT_ID, active.email, active.sinceMs);
    } else if (this.runtime.get(SYSTEM_ACCOUNT_ID)?.status !== "signed-out") {
      if (this.usageLog?.at !== active.sinceMs) {
        this.usageLog = { at: active.sinceMs, result: readAccountEmailObservation(SYSTEM_ACCOUNT_ID) };
      }
      const log = await this.usageLog.result;
      if (this.disposed) return;
      if (log) history.record(SYSTEM_ACCOUNT_ID, log.email, log.sinceMs);
      if (!history.emailAt(at)) history.record(SYSTEM_ACCOUNT_ID, this.store.readonlyData().systemEmail, at);
    }
    if (history.emailAt(at) !== previous) this.changed();
  }

  currentUsageAccounts(at: number) {
    const system = this.runtime.get(SYSTEM_ACCOUNT_ID);
    const signedOut = system?.status === "signed-out" && Date.parse(system.checkedAt ?? "") >= this.credentialSeenAt;
    const activeEmail = signedOut ? null : this.usageHistory?.emailAt(at) ?? null;
    if (activeEmail) return { activeEmail, quotaEmail: activeEmail };
    const data = this.store.readonlyData();
    const id = data.defaultAccountId === AUTO_ACCOUNT_ID
      ? this.defaultResolver(this.cachedAccountsSnapshot(), data.fallback.strategy) : data.defaultAccountId;
    const quotaEmail = id && id !== SYSTEM_ACCOUNT_ID ? this.usageHistory?.forSlot(id, at) ?? null : null;
    return { activeEmail, quotaEmail };
  }

  private bumpEpoch(accountId: string): number {
    const next = (this.epochs.get(accountId) ?? 0) + 1;
    this.epochs.set(accountId, next);
    return next;
  }

  private epochOf(accountId: string): number {
    return this.epochs.get(accountId) ?? 0;
  }

  private exists(accountId: string): boolean {
    return accountId === SYSTEM_ACCOUNT_ID || Boolean(this.store.get(accountId));
  }

  /** Serialize authorization and removal, including authorizations opened by another client. */
  private changeProfileAuth<T>(accountId: string, change: () => Promise<T>): Promise<T> {
    const previous = this.authOperations.get(accountId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      // A quota probe can refresh a token on disk. Finish any existing probe before changing it.
      await this.probing.get(accountId)?.task;
      return change();
    });
    this.authOperations.set(accountId, operation);
    return operation.finally(() => {
      if (this.authOperations.get(accountId) === operation) this.authOperations.delete(accountId);
    });
  }

  private setRuntime(accountId: string, status: RuntimeStatus): void {
    this.runtime.set(accountId, status);
    this.statusDirty = true;
  }

  private deleteRuntime(accountId: string): void {
    if (this.runtime.delete(accountId)) {
      this.statusDirty = true;
    }
  }

  private saveStatuses(): void {
    if (this.disposed || !this.statusDirty || this.store.readOnlyReason() || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.flushStatuses();
    }, 1000);
  }

  private flushStatuses(allowDuringDispose = false): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if ((this.disposed && !allowDuringDispose) || !this.statusDirty || this.store.readOnlyReason()) return;
    this.statusDirty = false;
    const body = JSON.stringify(Object.fromEntries(this.runtime), null, 1);
    const file = statusFile();
    const seq = ++this.statusWriteSeq;
    const temp = `${file}.${process.pid}.${Date.now()}.${seq}.tmp`;
    this.statusWriting = this.statusWriting
      .then(async () => {
        if (this.disposed && !allowDuringDispose) return;
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, body, { mode: 0o600 });
        await fs.rename(temp, file);
      })
      .catch(async (error: unknown) => {
        await fs.rm(temp, { force: true }).catch(() => undefined);
        console.error("antigravity-accounts: could not save statuses", error);
      });
  }

  setCooldownProvider(provider: (accountId: string) => AccountCooldown[]): void {
    this.cooldownProvider = provider;
  }

  setModelProvider(provider: (accountId: string) => string[] | null): void {
    this.modelProvider = provider;
  }

  setDefaultResolver(resolver: (accounts: readonly AccountSummary[], strategy: FallbackStrategy) => string | null): void {
    this.defaultResolver = resolver;
  }

  onChange(listener: (revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatusUpdated(listener: (event: StatusUpdateEvent) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  currentRevision(): number {
    return this.revision;
  }

  /** Publishes a revision bump (e.g. when a cooldown is set or cleared). */
  notifyChange(): void {
    this.changed();
  }

  private emitRevision(): void {
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    if (this.disposed) return;
    for (const listener of this.listeners) {
      try {
        listener(this.revision);
      } catch (error) {
        console.error("antigravity-accounts: change listener failed", error);
      }
    }
  }

  private changed(): void {
    if (this.disposed) return;
    this.revision += 1;
    this.saveStatuses();
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.emitRevision();
    }, CHANGE_DEBOUNCE_MS);
  }

  private emitStatus(event: StatusUpdateEvent): void {
    for (const listener of this.statusListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("antigravity-accounts: status listener failed", error);
      }
    }
  }

  async agy(force = false): Promise<string | null> {
    if (!this.agyChecked || force || !this.agyPath) {
      const previous = this.agyPath;
      this.agyPath = await resolveAgy();
      this.agyChecked = true;
      if (this.agyPath && (this.agyPath !== previous || !this.agyVersionValue)) {
        this.agyVersionValue = await agyVersion(this.agyPath).catch(() => null);
      }
    }
    return this.agyPath;
  }

  async requireAgy(): Promise<string> {
    const agy = await this.agy();
    if (!agy) throw new Error("agy was not found on this host. Install the Antigravity CLI first.");
    return agy;
  }

  /** Throws unless the id names an existing account. */
  requireAccount(accountId: string): StoredAccount | null {
    if (accountId === SYSTEM_ACCOUNT_ID) return null;
    const account = this.store.get(accountId);
    if (!account) throw new Error("That Antigravity account no longer exists.");
    return account;
  }

  requireProfileAccount(accountId: string): StoredAccount {
    const account = this.requireAccount(accountId);
    if (!account) throw new Error("The system sign-in is managed by agy itself.");
    return account;
  }

  labelOf(accountId: string): string {
    if (accountId === SYSTEM_ACCOUNT_ID) return this.store.readonlyData().systemLabel;
    return this.store.get(accountId)?.label ?? accountId;
  }

  assertAccountOpenable(accountId: string): void {
    if (accountId !== SYSTEM_ACCOUNT_ID) this.store.assertWritable();
  }

  /** Ensures a profile account's HOME and mirrored settings.json. */
  async ensureAccountProfile(accountId: string): Promise<string | null> {
    if (accountId === SYSTEM_ACCOUNT_ID) return null;
    if (this.removing.has(accountId)) {
      throw new Error("That Antigravity account is being removed.");
    }
    await this.store.load();
    this.assertAccountOpenable(accountId);
    const account = this.store.get(accountId);
    if (!account) return null;
    return ensureProfile(accountId);
  }

  /** Re-syncs settings.json into every existing profile (e.g. after global Orchestrator settings change). */
  async syncAllProfiles(): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    const accounts = this.store.readonlyData().accounts;
    await Promise.all(
      accounts.map((account) => {
        if (this.removing.has(account.id)) return Promise.resolve();
        return this.ensureAccountProfile(account.id).catch((error: unknown) => {
          console.error(`antigravity-accounts: could not sync settings for ${account.id}`, error);
        });
      }),
    );
  }

  /** Re-checks sign-in and quota for one account. Concurrent calls of the same epoch share one probe. */
  refreshOne(accountId: string, options?: RefreshOneOptions): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const auth = this.authOperations.get(accountId);
    return auth
      ? auth.catch(() => undefined).then(() => this.refreshOne(accountId, options))
      : this.probeOne(accountId, options);
  }

  private probeOne(accountId: string, options?: RefreshOneOptions): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const epoch = this.epochOf(accountId);
    const running = this.probing.get(accountId);
    if (running && running.epoch === epoch) {
      if (options?.forcePlan) running.forcePlanRequested = true;
      return running.task;
    }
    const seq = (this.probeSeq.get(accountId) ?? 0) + 1;
    this.probeSeq.set(accountId, seq);
    const current = () =>
      !this.disposed &&
      this.exists(accountId) &&
      this.epochOf(accountId) === epoch &&
      this.probeSeq.get(accountId) === seq &&
      seq >= (this.appliedProbeSeq.get(accountId) ?? 0);
    const apply = (status: RuntimeStatus) => {
      this.appliedProbeSeq.set(accountId, seq);
      this.setRuntime(accountId, status);
      if (status.status === "signed-in" || status.status === "signed-out") {
        for (const wake of this.statusWaiters.get(accountId) ?? []) wake();
      }
      mutated = true;
    };
    let finishUsage!: () => void;
    const usageReady = new Promise<void>(resolve => { finishUsage = resolve; });
    let mutated = false;
    const state = { epoch, task: Promise.resolve(), usageReady, forcePlanRequested: Boolean(options?.forcePlan) };
    const task = (async () => {
      await this.store.load();
      if (this.disposed || this.store.readOnlyReason()) return;
      if (!this.exists(accountId)) return;
      // Never run agy against an isolated/unsafe profile during background or manual probes.
      if (this.isUnsafeAccount(accountId) && !options?.allowUnsafe) return;
      const agy = await this.agy();
      const checkedAt = new Date().toISOString();
      const previous = this.runtime.get(accountId) ?? UNKNOWN;
      if (!agy) {
        if (!current()) return;
        apply({
          ...previous,
          status: "error",
          statusDetail: "agy was not found on this host",
          checkedAt,
          quota: null,
        });
        return;
      }
      if (accountId !== SYSTEM_ACCOUNT_ID) {
        if (!current()) return;
        await this.ensureAccountProfile(accountId);
      }
      let probeStartedAt = Date.now();
      let beforeEmail: string | null = null;
      const result =
        accountId !== SYSTEM_ACCOUNT_ID && !(await this.hasSignInFile(accountId))
          ? ({ kind: "signed-out", detail: "No independent sign-in was found for this account." } as const)
          : await this.withProbeSlot(async () => {
              probeStartedAt = Date.now();
              if (this.usageHistory && accountId === SYSTEM_ACCOUNT_ID) beforeEmail = (await this.activeEmail.observe(probeStartedAt)).email;
              return probeAccount(agy, accountId, options?.timeoutMs);
            });
      if (!current()) return;
      const nextStatus = {
        ...previous,
        status: result.kind,
        statusDetail: result.kind === "signed-in" ? null : result.detail,
        checkedAt: new Date().toISOString(),
        quota: result.kind === "signed-in" ? result.quota : null,
        quotaEmail: null,
      };
      apply(nextStatus);
      if (result.kind === "signed-in") {
        this.trackQuotaRecovery(accountId, nextStatus.quota);
      }
      finishUsage();
      const active = result.kind === "signed-in" && this.usageHistory && accountId === SYSTEM_ACCOUNT_ID
        ? await this.activeEmail.observe() : null;
      const probeEmail = result.kind === "signed-in" ? normalizeEmail(result.email) : null;
      const log = result.kind === "signed-in" && !probeEmail && !active?.email
        ? await readAccountEmailObservation(accountId) : null;
      this.usageHistory?.refresh();
      if (log && current()) this.usageHistory?.record(accountId, log.email, log.sinceMs);
      const email = result.kind === "signed-in"
        ? probeEmail ?? active?.email ?? this.usageHistory?.forSlot(accountId, Date.now()) ?? normalizeEmail(log?.email) : null;
      // A keyring change during a probe cannot move the first login's quota onto the second.
      const atStart = beforeEmail ?? this.usageHistory?.forSlot(accountId, probeStartedAt);
      const uncertainQuota = (active?.email && active.email !== beforeEmail) || (atStart && atStart !== email);
      const quotaEmail = probeEmail ?? (uncertainQuota ? null : email);
      // A prior probe may already be inside the store's atomic rename.
      // Compare with the committed email before deciding this probe has nothing to update.
      await this.emailWrites.get(accountId)?.catch(() => undefined);
      if (!current()) return;
      const knownEmail =
        accountId === SYSTEM_ACCOUNT_ID ? this.store.readonlyData().systemEmail : (this.store.get(accountId)?.email ?? null);
      let { plan, planCheckedAt } = previous;
      const previousEmail = previous.quotaEmail ?? normalizeEmail(knownEmail);
      const otherAccount = email !== null && previousEmail !== null && email !== previousEmail;
      const canReadPlan = !probeEmail || !active?.email || probeEmail === active.email;
      if (otherAccount || !canReadPlan) { plan = null; planCheckedAt = null; }
      if (result.kind === "signed-out") {
        plan = null;
        planCheckedAt = null;
      } else if (result.kind === "signed-in" && canReadPlan && (!options?.skipPlan || state.forcePlanRequested)) {
        // Another Google account signed in here: the old plan no longer applies.
        const age = planCheckedAt ? Date.now() - Date.parse(planCheckedAt) : Infinity;
        const shouldCheckPlan =
          otherAccount ||
          state.forcePlanRequested ||
          age > (plan ? PLAN_MAX_AGE_MS : PLAN_RETRY_MS);
        if (shouldCheckPlan) {
          const read = await this.withProbeSlot(() => readPlan(agy, accountId)).catch(() => null);
          if (!current()) return;
          if (read) {
            plan = read;
            planCheckedAt = new Date().toISOString();
          } else {
            plan = otherAccount ? null : plan;
            // When the user explicitly refreshed and plan is still missing, do not lock out another manual retry.
            planCheckedAt = state.forcePlanRequested && !plan ? null : new Date().toISOString();
          }
        }
      }
      if (!current()) return;
      if (this.runtime.get(accountId) !== nextStatus) return;
      apply({ ...nextStatus, plan, planCheckedAt, quotaEmail });
      if (this.usageHistory && result.kind === "signed-in") {
        const quotaAt = Date.parse(nextStatus.checkedAt);
        if (quotaEmail) this.usageHistory.record(accountId, quotaEmail, probeStartedAt,
          { quota: result.quota, plan: plan?.name ?? null, checkedAt: quotaAt });
        if (active?.email) this.usageHistory.record(accountId, active.email, active.sinceMs);
      }
      if (result.kind === "signed-in" && email) {
        this.lastKnownEmails.set(accountId, email);
      } else if (result.kind === "signed-out") {
        const prevKnown = normalizeAccountEmail(knownEmail) ?? normalizeAccountEmail(previous.quotaEmail);
        if (prevKnown) this.lastKnownEmails.set(accountId, prevKnown);
      }
      const shouldRestoreSystem =
        result.kind === "signed-out" &&
        accountId !== SYSTEM_ACCOUNT_ID &&
        this.store.readonlyData().systemHidden &&
        !this.canHideSystem();
      if ((result.kind === "signed-in" && email && email !== knownEmail) ||
          (result.kind === "signed-out" && accountId !== SYSTEM_ACCOUNT_ID && knownEmail !== null) ||
          shouldRestoreSystem) {
        const write = this.store.update((data) => {
          if (!current()) return;
          if (accountId === SYSTEM_ACCOUNT_ID) data.systemEmail = email;
          else {
            const account = data.accounts.find((entry) => entry.id === accountId);
            if (account) account.email = email;
            if (result.kind === "signed-out") {
              this.reconcileSystemHiddenInStore(data);
            }
          }
        });
        this.emailWrites.set(accountId, write);
        try {
          await write;
        } finally {
          if (this.emailWrites.get(accountId) === write) this.emailWrites.delete(accountId);
        }
      }
      if (!current()) return;
      this.emitStatus({
        accountId,
        status: result.kind,
        quota: nextStatus.quota,
        signedInChanged: previous.status !== result.kind,
        identityChanged: email !== null && knownEmail !== null && email !== knownEmail,
      });
    })()
      .catch((error: unknown) => {
        if (!current()) return;
        apply({
          ...(this.runtime.get(accountId) ?? UNKNOWN),
          status: "error",
          statusDetail: redactDetail(error instanceof Error ? error.message : String(error)).slice(0, 300),
          checkedAt: new Date().toISOString(),
          quota: null,
        });
      })
      .finally(() => {
        finishUsage();
        if (this.probing.get(accountId)?.task === task) this.probing.delete(accountId);
        if (mutated && current() && !this.store.readOnlyReason()) this.changed();
      });
    state.task = task;
    this.probing.set(accountId, state);
    return task;
  }

  async refreshAll(options?: { forcePlan?: boolean }): Promise<void> {
    if (this.disposed) return;
    if (this.activeRefreshAll) {
      await this.activeRefreshAll;
      return;
    }
    const run = (async () => {
      await this.agy(true);
      const ids = orderedAccountIds(this.store.readonlyData()).filter((id) => !this.isUnsafeAccount(id));
      await runPool(ids, REFRESH_CONCURRENCY, (id) => this.refreshOne(id, options));
    })();
    this.activeRefreshAll = run;
    this.changed();
    try {
      await run;
    } finally {
      if (this.activeRefreshAll === run) {
        this.activeRefreshAll = null;
        this.changed();
      }
    }
  }

  /** Kicks off refreshAll in the background without blocking an RPC past daemon timeouts. */
  startRefreshAll(options?: { forcePlan?: boolean }): void {
    if (this.disposed || this.activeRefreshAll) return;
    void this.refreshAll(options).catch((error) => {
      console.error("antigravity-accounts: background refreshAll failed", error);
    });
  }

  /** Kicks off a single-account refresh in the background while tracking refreshing state. */
  startRefreshOne(accountId: string, options?: RefreshOneOptions): void {
    if (this.disposed) return;
    this.activeSingleRefreshes += 1;
    this.changed();
    void this.refreshOne(accountId, options)
      .catch((error) => {
        console.error(`antigravity-accounts: background refreshOne(${accountId}) failed`, error);
      })
      .finally(() => {
        this.activeSingleRefreshes = Math.max(0, this.activeSingleRefreshes - 1);
        this.changed();
      });
  }

  isRefreshing(): boolean {
    return this.activeRefreshAll !== null || this.activeSingleRefreshes > 0;
  }

  /** Last known status without probing. */
  knownStatus(accountId: string): AccountSummary["status"] {
    return this.runtime.get(accountId)?.status ?? "unknown";
  }

  /** Last known quota, probing first when nothing is known yet. */
  async quotaFor(accountId: string, maxAgeMs: number, options?: QuotaProbeOptions): Promise<RuntimeStatus & { timedOut?: boolean }> {
    checkSignal(options?.signal);
    if (this.isUnsafeAccount(accountId) && !options?.allowUnsafe) {
      const unsafe = this.store.get(accountId)?.unsafeDetail ?? "Account disabled";
      return { ...(this.runtime.get(accountId) ?? UNKNOWN), status: "error", statusDetail: unsafe };
    }
    const current = this.runtime.get(accountId);
    const age = current?.checkedAt ? Date.now() - Date.parse(current.checkedAt) : Infinity;
    if (this.probing.has(accountId) || !current || age > maxAgeMs || usageTimedOut(current)) {
      const { skipPlan, timeoutMs, signal } = options ?? {};
      const startedAt = Date.now();
      const startAppliedSeq = this.appliedProbeSeq.get(accountId) ?? 0;
      const freshAuth = () => {
        const latest = this.runtime.get(accountId);
        return latest && (latest.status === "signed-in" || latest.status === "signed-out") &&
          ((this.appliedProbeSeq.get(accountId) ?? 0) > startAppliedSeq ||
            (latest !== current && Date.parse(latest.checkedAt ?? "") >= startedAt)) ? latest : undefined;
      };
      let wake!: () => void;
      const updated = new Promise<void>(resolve => { wake = () => { if (freshAuth()) resolve(); }; });
      const waiters = this.statusWaiters.get(accountId) ?? new Set();
      this.statusWaiters.set(accountId, waiters);
      waiters.add(wake);
      try {
        const task = this.refreshOne(accountId, { skipPlan, timeoutMs });
        let probe = this.probing.get(accountId);
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
        do {
          const ready = (skipPlan ? probe?.usageReady : probe?.task) ?? task;
          await waitForSignal(Promise.race([ready, updated]), signal, deadline === undefined ? undefined : deadline - Date.now());
          if (freshAuth()) break;
          const latest = this.probing.get(accountId);
          if (latest === probe) break;
          probe = latest;
        } while (probe);
      } catch (error) {
        checkSignal(signal);
        if (!(error instanceof AccountWaitTimeout)) throw error;
        const latest = freshAuth();
        if (latest) return latest;
        return { ...(this.runtime.get(accountId) ?? UNKNOWN), timedOut: true };
      } finally {
        waiters.delete(wake);
        if (!waiters.size) this.statusWaiters.delete(accountId);
      }
    }
    checkSignal(options?.signal);
    const result = this.runtime.get(accountId) ?? UNKNOWN;
    return usageTimedOut(result) ? { ...result, timedOut: true } : result;
  }

  private buildAccountsSnapshot(options?: { includeHiddenSystem?: boolean; rawSystem?: boolean }): AccountSummary[] {
    const data = this.store.readonlyData();
    const systemHidden = this.isSystemHidden(data);
    const includeSystem = options?.includeHiddenSystem === true || !systemHidden;
    const defaultExists =
      data.defaultAccountId === AUTO_ACCOUNT_ID ||
      (!systemHidden && data.defaultAccountId === SYSTEM_ACCOUNT_ID) ||
      data.accounts.some((account) => account.id === data.defaultAccountId);
    const defaultAccountId: DefaultAccountId = defaultExists
      ? (data.defaultAccountId as DefaultAccountId)
      : systemHidden
        ? (this.firstEligibleProfileId(data) ?? AUTO_ACCOUNT_ID)
        : SYSTEM_ACCOUNT_ID;
    const byId = new Map<string, AccountSummary>();

    if (includeSystem) {
      const system = this.runtime.get(SYSTEM_ACCOUNT_ID) ?? UNKNOWN;
      const systemDisplay = this.systemDisplayState(data, options?.rawSystem === true);
      byId.set(SYSTEM_ACCOUNT_ID, {
        id: SYSTEM_ACCOUNT_ID,
        label: data.systemLabel,
        kind: "system",
        isDefaultForNewAgents: defaultAccountId === SYSTEM_ACCOUNT_ID,
        status: system.status,
        email: systemDisplay.email,
        plan: systemDisplay.plan,
        statusDetail: system.statusDetail,
        checkedAt: systemDisplay.checkedAt,
        quota: systemDisplay.quota,
        createdAt: null,
        usable: true,
        fallbackEnabled: data.systemFallbackEnabled,
        cooldowns: this.cooldownProvider(SYSTEM_ACCOUNT_ID),
        note: data.systemNote,
        supportedModels: this.modelProvider(SYSTEM_ACCOUNT_ID),
      });
    }

    for (const account of data.accounts) {
      const status = this.runtime.get(account.id) ?? UNKNOWN;
      const unsafeDetail = this.memoryUnsafe.get(account.id) ?? account.unsafeDetail;
      byId.set(account.id, {
        id: account.id,
        label: account.label,
        kind: "profile",
        isDefaultForNewAgents: defaultAccountId === account.id,
        status: status.status,
        email: status.status === "signed-out" ? null : account.email,
        plan: status.plan?.name ?? null,
        statusDetail: unsafeDetail ?? status.statusDetail,
        checkedAt: status.checkedAt,
        quota: status.quota,
        createdAt: account.createdAt,
        usable: unsafeDetail === null,
        fallbackEnabled: account.fallbackEnabled,
        cooldowns: this.cooldownProvider(account.id),
        note: account.note,
        supportedModels: this.modelProvider(account.id),
      });
    }

    return orderedAccountIds(data, { includeHiddenSystem: includeSystem })
      .map((id) => byId.get(id))
      .filter((entry): entry is AccountSummary => Boolean(entry));
  }

  /** Synchronous in-memory accounts snapshot for time-bounded routing when a probe budget expires. */
  cachedAccountsSnapshot(): AccountSummary[] {
    return this.buildAccountsSnapshot();
  }

  async state(): Promise<AccountsState> {
    await this.init();
    if (this.pendingPersistenceErrors.size > 0 || this.memoryCredentials.size > 0) {
      this.schedulePendingStateFlush();
    }
    const agy = await this.agy();
    const data = this.store.readonlyData();
    const problems: string[] = [];
    const readOnly = this.store.readOnlyReason();
    if (readOnly) problems.push(readOnly);
    if (!agy) problems.push("agy was not found on this host. Install the Antigravity CLI, then refresh.");
    for (const persistenceError of this.pendingPersistenceErrors.values()) {
      problems.push(persistenceError);
    }
    const canHideSystem = this.canHideSystem(data);
    const systemHidden = data.systemHidden && canHideSystem;
    const defaultExists =
      data.defaultAccountId === AUTO_ACCOUNT_ID ||
      (!systemHidden && data.defaultAccountId === SYSTEM_ACCOUNT_ID) ||
      data.accounts.some((account) => account.id === data.defaultAccountId);
    const defaultAccountId: DefaultAccountId = defaultExists
      ? (data.defaultAccountId as DefaultAccountId)
      : systemHidden
        ? (this.firstEligibleProfileId(data) ?? AUTO_ACCOUNT_ID)
        : SYSTEM_ACCOUNT_ID;

    const accounts = this.cachedAccountsSnapshot();

    const resolvedDefaultAccountId =
      defaultAccountId === AUTO_ACCOUNT_ID
        ? this.defaultResolver(accounts, data.fallback.strategy)
        : defaultAccountId;

    return {
      accounts,
      defaultAccountId,
      resolvedDefaultAccountId,
      agyPath: agy,
      agyVersion: this.agyVersionValue,
      problems,
      fallback: { ...data.fallback },
      backgroundRefresh: data.backgroundRefresh,
      consoleTheme: data.consoleTheme,
      hiddenUi: { ...data.hiddenUi },
      systemHidden,
      canHideSystem,
      systemDuplicateOf: findSystemDuplicateOf(accounts, systemHidden),
      workspaceDefaults: { ...data.workspaceDefaults },
      refreshing: this.isRefreshing(),
      recentRecoveries: this.prunedRecoveries(),
      revision: this.revision,
    };
  }

  workspaceDefaultFor(workspaceId: string | null | undefined): DefaultAccountId | null {
    if (!workspaceId) return null;
    const configured = this.store.readonlyData().workspaceDefaults[workspaceId];
    if (!configured) return null;
    if (configured === AUTO_ACCOUNT_ID) return configured;
    if (configured === SYSTEM_ACCOUNT_ID) return this.isSystemHidden() ? null : configured;
    return this.store.get(configured) ? configured : null;
  }

  hasWorkspaceDefaults(): boolean {
    const map = this.store.readonlyData().workspaceDefaults;
    return Object.keys(map).length > 0;
  }

  async setWorkspaceDefault(workspaceId: string, accountId: DefaultAccountId | null): Promise<void> {
    await this.init();
    this.store.assertWritable();
    const key = workspaceId.trim();
    if (!key) throw new Error("Workspace id is required.");
    if (accountId && accountId !== AUTO_ACCOUNT_ID) {
      const account = this.requireAccount(accountId);
      if (account?.unsafeDetail) throw new Error(account.unsafeDetail);
    }
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID && this.isSystemHidden(data)) {
        throw new Error("System sign-in is hidden. Restore it in Settings before selecting it.");
      }
      if (accountId === null) delete data.workspaceDefaults[key];
      else data.workspaceDefaults[key] = accountId;
    });
    this.changed();
  }

  fallbackSettings(): FallbackSettings {
    return { ...this.store.readonlyData().fallback };
  }

  backgroundRefreshMode(): BackgroundRefreshMode {
    return this.store.readonlyData().backgroundRefresh;
  }

  async setBackgroundRefresh(mode: BackgroundRefreshMode): Promise<boolean> {
    await this.store.load();
    this.store.assertWritable();
    const switched = await this.store.update((data) => {
      if (data.backgroundRefresh === mode) return false;
      data.backgroundRefresh = mode;
      return true;
    });
    if (switched) this.changed();
    return switched;
  }

  consoleTheme(): ConsoleThemeId {
    return this.store.readonlyData().consoleTheme;
  }

  async setConsoleTheme(theme: ConsoleThemeId): Promise<boolean> {
    await this.store.load();
    this.store.assertWritable();
    // Compare inside the write queue: a switch still being written is not in readonlyData() yet, so an
    // earlier check would drop a quick switch back to the original theme.
    const switched = await this.store.update((data) => {
      if (data.consoleTheme === theme) return false;
      data.consoleTheme = theme;
      return true;
    });
    if (switched) this.changed();
    return switched;
  }

  async setHiddenUi(patch: Partial<HiddenUi>): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    const changed = await this.store.update((data) => {
      const next: HiddenUi = { ...data.hiddenUi };
      let mutated = false;
      for (const key of ["account", "context", "sidebarUsage", "speed", "nativeContext"] as const) {
        const value = patch[key];
        if (value !== undefined && next[key] !== value) {
          next[key] = value;
          mutated = true;
        }
      }
      if (!mutated) return false;
      data.hiddenUi = next;
      return true;
    });
    if (changed) this.changed();
  }

  async setSystemHidden(
    hidden: boolean,
    options?: { force?: boolean; checkActiveAgents?: () => Promise<number> },
  ): Promise<void> {
    await this.init();
    this.store.assertWritable();
    if (!hidden) {
      const changed = await this.store.update((data) => {
        if (!data.systemHidden) return false;
        data.systemHidden = false;
        return true;
      });
      if (changed) this.changed();
      return;
    }
    if (!this.canHideSystem()) {
      throw new Error("Sign in to at least one profile account before hiding System sign-in.");
    }
    if (this.store.readonlyData().systemHidden) return;
    if (!options?.force && options?.checkActiveAgents) {
      const activeCount = await options.checkActiveAgents();
      if (activeCount > 0) {
        throw new Error(
          `Cannot hide System sign-in while ${activeCount} active agent(s) still use or are switching to it. Migrate them first or confirm hiding anyway.`,
        );
      }
    }
    await this.store.update((data) => {
      const replacement = this.firstEligibleProfileId(data);
      if (!replacement) {
        throw new Error("Sign in to at least one profile account before hiding System sign-in.");
      }
      data.systemHidden = true;
      if (data.defaultAccountId === SYSTEM_ACCOUNT_ID) {
        data.defaultAccountId = replacement;
      }
      for (const [wsId, target] of Object.entries(data.workspaceDefaults)) {
        if (target === SYSTEM_ACCOUNT_ID) delete data.workspaceDefaults[wsId];
      }
    });
    this.changed();
  }

  async setFallback(patch: Partial<FallbackSettings>): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    await this.store.update((data) => {
      data.fallback = { ...data.fallback, ...patch };
    });
    this.changed();
  }

  /** A profile must have its own real OAuth credential before it can be used. */
  async hasSignInFile(accountId: string): Promise<boolean> {
    return (await profileSignInFingerprint(accountId)) !== null;
  }

  /** Last known quota groups, without probing. */
  knownQuota(accountId: string): QuotaGroup[] | null {
    return this.runtime.get(accountId)?.quota ?? null;
  }

  async create(label: string): Promise<AccountSummary> {
    await this.store.load();
    this.store.assertWritable();
    const id = this.store.newAccountId();
    await this.store.update((data) => {
      data.accounts.push({
        id,
        label,
        createdAt: new Date().toISOString(),
        email: null,
        credentialFiles: [],
        unsafeDetail: null,
        fallbackEnabled: true,
        note: null,
      });
      const order = orderedAccountIds(data, { includeHiddenSystem: true });
      if (!order.includes(id)) order.push(id);
      data.order = order;
    });
    await this.ensureAccountProfile(id);
    this.setRuntime(id, { ...UNKNOWN, status: "signed-out", statusDetail: "Not signed in yet" });
    this.changed();
    const created = (await this.state()).accounts.find((account) => account.id === id);
    if (!created) throw new Error("The new account could not be read back.");
    return created;
  }

  async rename(accountId: string, label: string): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    this.requireAccount(accountId);
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID) data.systemLabel = label;
      else {
        const account = data.accounts.find((entry) => entry.id === accountId);
        if (account) account.label = label;
      }
    });
    this.changed();
  }

  async move(accountId: string, direction: "up" | "down"): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    this.requireAccount(accountId);
    await this.store.update((data) => {
      const visible = orderedAccountIds(data);
      const index = visible.indexOf(accountId);
      if (index < 0) return;
      const target = direction === "up" ? index - 1 : index + 1;
      if (target < 0 || target >= visible.length) return;
      const swapped = visible[target]!;
      visible[target] = visible[index]!;
      visible[index] = swapped;
      if (data.systemHidden) {
        const full = orderedAccountIds(data, { includeHiddenSystem: true });
        let cursor = 0;
        data.order = full.map((id) => (id === SYSTEM_ACCOUNT_ID ? id : visible[cursor++]!));
      } else {
        data.order = visible;
      }
    });
    this.changed();
  }

  async setAccountOptions(
    accountId: string,
    patch: { fallbackEnabled?: boolean; note?: string | null },
  ): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    this.requireAccount(accountId);
    const normalizedNote =
      patch.note === undefined ? undefined : patch.note && patch.note.trim().length > 0 ? patch.note.trim() : null;
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID) {
        if (patch.fallbackEnabled !== undefined) data.systemFallbackEnabled = patch.fallbackEnabled;
        if (normalizedNote !== undefined) data.systemNote = normalizedNote;
        return;
      }
      const entry = data.accounts.find((candidate) => candidate.id === accountId);
      if (!entry) return;
      if (patch.fallbackEnabled !== undefined) entry.fallbackEnabled = patch.fallbackEnabled;
      if (normalizedNote !== undefined) entry.note = normalizedNote;
    });
    this.changed();
  }

  async setDefault(accountId: DefaultAccountId): Promise<void> {
    await this.init();
    this.store.assertWritable();
    if (accountId !== AUTO_ACCOUNT_ID) {
      const account = this.requireAccount(accountId);
      if (account?.unsafeDetail) throw new Error(account.unsafeDetail);
    }
    await this.store.update((data) => {
      if (accountId === SYSTEM_ACCOUNT_ID && this.isSystemHidden(data)) {
        throw new Error("System sign-in is hidden. Restore it in Settings before selecting it.");
      }
      data.defaultAccountId = accountId;
    });
    this.changed();
  }

  /** What removing or recovering a profile account would move out of its home folder, and to where. */
  async savedFiles(accountId: string, options?: { forRemoval?: boolean }): Promise<SavedFiles> {
    const account = this.requireProfileAccount(accountId);
    return {
      items: await savedFiles(accountId, {
        includeRealSharedCliDirs: options?.forRemoval === true,
        credentialFiles: this.effectiveCredentialFiles(accountId),
      }),
      folder: displayPath(await recoveryFolder(account.label)),
    };
  }

  /** Recovers files agents saved in a profile HOME into ~/Antigravity Console without deleting the account. */
  async recoverSavedFiles(accountId: string): Promise<SavedFiles | null> {
    await this.store.load();
    this.store.assertWritable();
    await this.flushPendingAccountState(accountId);
    const account = this.requireProfileAccount(accountId);
    const preserved = await recoverSavedFiles(accountId, account.label, this.effectiveCredentialFiles(accountId));
    return preserved
      ? {
          items: preserved.items,
          folder: displayPath(preserved.folder),
          ...(preserved.copied.length ? { copied: preserved.copied } : {}),
        }
      : null;
  }

  /** Removes a profile account. Returns where its saved files went, or null when it had none. */
  remove(
    accountId: string,
    options?: { force?: boolean; activeAgentCount?: number; checkActiveAgents?: () => Promise<number> },
  ): Promise<SavedFiles | null> {
    return this.changeProfileAuth(accountId, async () => {
      await this.store.load();
      this.store.assertWritable();
      const account = this.requireProfileAccount(accountId);
      this.removing.add(accountId);
      try {
        if (!options?.force) {
          const activeCount = options?.checkActiveAgents
            ? await options.checkActiveAgents()
            : (options?.activeAgentCount ?? 0);
          if (activeCount > 0) {
            throw new Error(
              `Cannot remove "${account.label}" while ${activeCount} active agent(s) still use it. Migrate them first or confirm force removal.`,
            );
          }
        }
        this.bumpEpoch(accountId);
        this.signIns.cancelForAccount(accountId);
        const preserved = await removeProfile(accountId, account.label, this.effectiveCredentialFiles(accountId));
        await this.store.update((data) => {
          data.accounts = data.accounts.filter((entry) => entry.id !== accountId);
          data.order = data.order.filter((id) => id !== accountId);
          this.reconcileSystemHiddenInStore(data, { invalidatedDefaultId: accountId });
          for (const [wsId, target] of Object.entries(data.workspaceDefaults)) {
            if (target === accountId) delete data.workspaceDefaults[wsId];
          }
        });
        this.deleteRuntime(accountId);
        this.lastKnownEmails.delete(accountId);
        this.memoryUnsafe.delete(accountId);
        this.memoryCredentials.delete(accountId);
        this.pendingPersistenceErrors.delete(accountId);
        this.exhaustedPools.delete(accountId);
        this.changed();
        return preserved
          ? {
              items: preserved.items,
              folder: displayPath(preserved.folder),
              ...(preserved.copied.length ? { copied: preserved.copied } : {}),
            }
          : null;
      } finally {
        this.removing.delete(accountId);
      }
    });
  }

  signOut(accountId: string): Promise<void> {
    return this.changeProfileAuth(accountId, async () => {
      await this.store.load();
      this.store.assertWritable();
      const account = this.requireProfileAccount(accountId);
      this.bumpEpoch(accountId);
      this.signIns.cancelForAccount(accountId);
      await deleteSignIn(accountId, this.effectiveCredentialFiles(accountId));
      await this.store.update((data) => {
        const entry = data.accounts.find((candidate) => candidate.id === accountId);
        if (entry) {
          entry.credentialFiles = [];
          entry.email = null;
          entry.unsafeDetail = null;
        }
        // Commit runtime signed-out synchronously inside the serialized store write so concurrent
        // sign-outs of the last two profiles observe each other and reliably persist systemHidden=false.
        this.setRuntime(accountId, { ...UNKNOWN, status: "signed-out", statusDetail: "Signed out" });
        this.reconcileSystemHiddenInStore(data);
      });
      this.lastKnownEmails.delete(accountId);
      this.memoryUnsafe.delete(accountId);
      this.memoryCredentials.delete(accountId);
      this.pendingPersistenceErrors.delete(accountId);
      this.emitStatus({ accountId, status: "signed-out", quota: null, signedInChanged: true });
      this.changed();
    });
  }

  /** Starts sign-in synchronously within a strict 22s end-to-end budget (including auth-lock wait). */
  async startSignIn(accountId: string): Promise<{ loginId: string; url: string; expiresAt: string }> {
    const deadline = Date.now() + 22_000;
    const loginId = randomUUID();
    const task = this.changeProfileAuth(accountId, async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 1000) throw new Error("Starting sign-in timed out while waiting for another operation on this account.");
      await this.store.load();
      this.store.assertWritable();
      this.requireProfileAccount(accountId);
      const agy = await this.requireAgy();
      await this.ensureAccountProfile(accountId);
      const left = deadline - Date.now();
      if (left <= 1000) throw new Error("Starting sign-in timed out before launching agy.");
      return this.signIns.start(agy, accountId, { loginId, timeoutMs: left });
    });
    try {
      return await waitForSignal(task, undefined, Math.max(1000, deadline - Date.now()));
    } catch (error) {
      this.signIns.cancel(loginId);
      if (error instanceof AccountWaitTimeout) {
        throw new Error("Starting sign-in timed out while waiting for the account. Try again.");
      }
      throw error;
    }
  }

  /**
   * Starts sign-in asynchronously and returns the operation id immediately BEFORE queueing behind
   * per-account auth locks, in-flight probes, or CLI startup so slow hosts never hit the 30s RPC cap.
   */
  async startSignInAsync(accountId: string): Promise<SignInStatus> {
    await this.store.load();
    this.store.assertWritable();
    this.requireProfileAccount(accountId);
    const loginId = randomUUID();
    const initial: SignInStatus = {
      loginId,
      accountId,
      phase: "starting",
      url: null,
      expiresAt: null,
      error: null,
      retryable: false,
    };
    this.recordSignInStatus(initial);
    const isCancelled = () => this.disposed || this.signInStatuses.get(loginId)?.phase === "cancelled";
    void this.changeProfileAuth(accountId, async () => {
      if (isCancelled()) return;
      await this.store.load();
      this.store.assertWritable();
      this.requireProfileAccount(accountId);
      const agy = await this.requireAgy();
      if (isCancelled()) return;
      await this.ensureAccountProfile(accountId);
      if (isCancelled()) return;
      const started = await this.signIns.start(agy, accountId, { loginId, timeoutMs: 45_000 });
      if (isCancelled()) {
        this.signIns.cancel(loginId);
        return;
      }
      this.recordSignInStatus({
        loginId,
        accountId,
        phase: "waiting",
        url: started.url,
        expiresAt: started.expiresAt,
        error: null,
        retryable: false,
      });
    }).catch((error: unknown) => {
      if (isCancelled()) return;
      const safeMessage = redactDetail(error instanceof Error ? error.message : String(error)).slice(0, 300);
      this.recordSignInStatus({
        loginId,
        accountId,
        phase: "failed",
        url: null,
        expiresAt: null,
        error: safeMessage || "Could not start sign-in.",
        retryable: false,
      });
    });
    return initial;
  }

  private recordSignInStatus(status: SignInStatus): void {
    this.signInStatuses.set(status.loginId, status);
    while (this.signInStatuses.size > 30) {
      const oldest = this.signInStatuses.keys().next().value;
      if (oldest) this.signInStatuses.delete(oldest);
      else break;
    }
    this.changed();
  }

  getSignInStatus(loginId: string): SignInStatus | null {
    return this.signInStatuses.get(loginId) ?? null;
  }

  /** Executes the complete sign-in verification pipeline with stage updates; defers plan lookup. */
  private async runSignInVerification(
    loginId: string,
    accountId: string,
    code: string,
    onCompleted?: (accountId: string) => void,
  ): Promise<void> {
    let terminalRecorded = false;
    const isCancelled = () => this.disposed || this.signInStatuses.get(loginId)?.phase === "cancelled";
    const setPhase = (phase: SignInPhase, error: string | null = null, retryable = false) => {
      if (isCancelled() && phase !== "cancelled") return;
      if (phase === "done" || phase === "failed" || phase === "cancelled") terminalRecorded = true;
      this.recordSignInStatus({ loginId, accountId, phase, error, retryable });
    };
    let submitted = false;
    let submittedAt: number | null = null;
    let isolationCompleted = false;
    let discoveredOwn: string[] = [];
    this.activeVerifications.add(loginId);
    try {
      return await this.changeProfileAuth(accountId, async () => {
        try {
          if (isCancelled()) return;
          await this.store.load();
          this.store.assertWritable();
          this.requireProfileAccount(accountId);
          const systemBefore = await this.probeSystemIdentity();
          this.signInBaselines.set(loginId, systemBefore);
          if (isCancelled()) return;
          if (systemBefore.status === "error" || (systemBefore.status === "signed-in" && !systemBefore.email)) {
            const msg =
              "Could not confirm the current system sign-in identity before submitting the code. Wait a moment and try submitting again.";
            setPhase("failed", msg, true);
            throw new Error(msg);
          }
          const systemTokenBefore = await systemSignInFingerprint();
          const tokenBefore = await profileSignInFingerprint(accountId);
          if (isCancelled()) return;
          setPhase("submitting");
          let outcome: Awaited<ReturnType<SignInManager["submit"]>>;
          try {
            outcome = await this.signIns.submit(loginId, code, {
              onCodeWritten: (at) => {
                submitted = true;
                submittedAt = at;
              },
            });
          } catch (error) {
            const message = redactDetail(error instanceof Error ? error.message : String(error)).slice(0, 300);
            const retryable = message.includes(RETRYABLE_INPUT_PREFIX);
            if (submitted && !retryable) {
              // Code was already written to agy stdin before cancellation or non-zero exit: ALWAYS run
              // isolation leak scan, register any discovered profile credentials, and verify fresh system identity.
              const scan = await scanAfterSignIn(accountId, submittedAt ?? Date.now() - 60_000, { systemTokenBefore });
              discoveredOwn = scan.own;
              this.rememberCredentials(accountId, scan.own);
              let unsafeDetail: string | null = null;
              if (scan.leaked.length > 0) {
                unsafeDetail =
                  "agy wrote sign-in data outside the account’s profile. Check the system sign-in before trying again.";
                console.error(`antigravity-accounts: sign-in for ${accountId} wrote ${scan.leaked.join(", ")}`);
              } else {
                unsafeDetail = await this.verifySystemIdentityAfterSignIn(systemBefore);
              }
              if (unsafeDetail) {
                this.memoryUnsafe.set(accountId, unsafeDetail);
                this.changed();
              }
              const creds = this.effectiveCredentialFiles(accountId);
              if (!this.disposed && (unsafeDetail || creds.length > 0)) {
                await this.store.update((data) => {
                  const entry = data.accounts.find((candidate) => candidate.id === accountId);
                  if (!entry) return;
                  if (creds.length > 0) {
                    entry.credentialFiles = mergeCredentialFiles(entry.credentialFiles, creds);
                  }
                  if (unsafeDetail) {
                    entry.unsafeDetail = unsafeDetail;
                    this.reconcileSystemHiddenInStore(data, { invalidatedDefaultId: accountId });
                  }
                });
                this.clearPersistedCredentials(accountId, creds);
                this.pendingPersistenceErrors.delete(accountId);
                this.changed();
                if (this.memoryCredentials.size > 0) this.schedulePendingStateFlush();
              }
              isolationCompleted = true;
              if (unsafeDetail) {
                if (isCancelled()) return;
                setPhase("failed", unsafeDetail, false);
                throw new Error(unsafeDetail);
              }
            }
            if (isCancelled()) return;
            setPhase("failed", message, retryable);
            throw error;
          }
          submitted = true;
          // Even if cancelled right after submit, still finish isolation checks so leaks never go undetected.
          if (!isCancelled()) setPhase("scanning");
          const tokenAfter = await profileSignInFingerprint(accountId);
          const scan = await scanAfterSignIn(accountId, outcome.submittedAt, { systemTokenBefore });
          discoveredOwn = scan.own;
          this.rememberCredentials(accountId, scan.own);
          this.bumpEpoch(accountId);

          let unsafeDetail: string | null = null;
          if (scan.leaked.length > 0) {
            unsafeDetail = "agy wrote sign-in data outside the account’s profile. Check the system sign-in before trying again.";
            console.error(`antigravity-accounts: sign-in for ${accountId} wrote ${scan.leaked.join(", ")}`);
          } else if (!tokenAfter || tokenAfter === tokenBefore) {
            unsafeDetail = "agy did not write a new independent credential. The account cannot be used.";
          } else if (!isCancelled()) {
            setPhase("probing");
            // Skip blocking ACP plan read during sign-in confirmation; refresh plan asynchronously after confirmation.
            await this.probeOne(accountId, { skipPlan: true, allowUnsafe: true });
          }

          const status = this.runtime.get(accountId);
          if (!unsafeDetail) {
            unsafeDetail = await this.verifySystemIdentityAfterSignIn(systemBefore);
          }
          if (unsafeDetail) {
            // Apply isolation in memory immediately so the account cannot be used even if disk persistence fails.
            this.memoryUnsafe.set(accountId, unsafeDetail);
          }
          if (this.disposed) return;
          const creds = this.effectiveCredentialFiles(accountId);
          await this.store.update((data) => {
            const entry = data.accounts.find((candidate) => candidate.id === accountId);
            if (!entry) return;
            if (creds.length > 0) {
              entry.credentialFiles = mergeCredentialFiles(entry.credentialFiles, creds);
            }
            entry.unsafeDetail = unsafeDetail;
            if (unsafeDetail) {
              this.reconcileSystemHiddenInStore(data, { invalidatedDefaultId: accountId });
            }
          });
          this.clearPersistedCredentials(accountId, creds);
          this.pendingPersistenceErrors.delete(accountId);
          if (this.memoryCredentials.size > 0) this.schedulePendingStateFlush();
          if (!unsafeDetail) {
            this.memoryUnsafe.delete(accountId);
          }
          isolationCompleted = true;
          this.changed();
          if (unsafeDetail) {
            setPhase("failed", unsafeDetail, false);
            throw new Error(unsafeDetail);
          }
          // If cancelled during scanning/probing, stop here after persisting isolation results without completing sign-in.
          if (isCancelled()) return;
          if (status?.status !== "signed-in") {
            const detail = status?.statusDetail ?? "agy did not confirm the sign-in";
            const message = outcome.exitedCleanly
              ? `agy accepted the code but the account still is not signed in: ${detail}`
              : `agy did not finish the sign-in: ${detail}`;
            setPhase("failed", message, false);
            throw new Error(message);
          }
          onCompleted?.(accountId);
          setPhase("done");
          // Fetch plan in the background after confirmation so sign-in returns quickly.
          void this.refreshOne(accountId, { forcePlan: true }).catch(() => undefined);
        } catch (error) {
          const safeMessage = redactDetail(error instanceof Error ? error.message : String(error)).slice(0, 300);
          // ALWAYS isolate the account while still holding changeProfileAuth(accountId) if OAuth was
          // submitted and isolation verification/persistence failed, even when cancelled mid-scan.
          if (submitted && !isolationCompleted) {
            const unsafeDetail =
              "Sign-in isolation verification could not be completed. Check the system sign-in before trying again.";
            await this.persistUnsafeLocked(accountId, unsafeDetail, discoveredOwn);
            if (isCancelled()) return;
            if (!terminalRecorded) setPhase("failed", `${unsafeDetail} (${safeMessage})`, false);
            throw error;
          }
          if (isCancelled()) return;
          if (!terminalRecorded) {
            setPhase("failed", safeMessage || "Sign-in verification failed.", false);
          }
          throw error;
        }
      });
    } finally {
      this.activeVerifications.delete(loginId);
      this.signInBaselines.delete(loginId);
    }
  }

  /** Completes a sign-in synchronously (legacy RPC). */
  async submitSignIn(loginId: string, code: string, onCompleted?: (accountId: string) => void): Promise<void> {
    await this.store.load();
    this.store.assertWritable();
    const accountId = this.signIns.accountOf(loginId);
    if (!accountId) throw new Error("This sign-in expired or was cancelled. Start again.");
    return this.runSignInVerification(loginId, accountId, code, onCompleted);
  }

  /** Validates input synchronously and starts asynchronous staged verification to avoid 30s RPC timeouts. */
  async submitSignInAsync(
    loginId: string,
    code: string,
    onCompleted?: (accountId: string) => void,
  ): Promise<SignInStatus> {
    await this.store.load();
    this.store.assertWritable();
    const existing = this.signInStatuses.get(loginId);
    if (
      existing &&
      (existing.phase === "submitting" ||
        existing.phase === "scanning" ||
        existing.phase === "probing" ||
        existing.phase === "done")
    ) {
      return existing;
    }
    const accountId = this.signIns.accountOf(loginId);
    if (!accountId) throw new Error("This sign-in expired or was cancelled. Start again.");
    // Validate input locally so bad pastes fail immediately without losing the pending session.
    this.signIns.validateInput(loginId, code);
    const initial: SignInStatus = {
      loginId,
      accountId,
      phase: "submitting",
      error: null,
      retryable: false,
    };
    this.recordSignInStatus(initial);
    void this.runSignInVerification(loginId, accountId, code, onCompleted).catch(() => undefined);
    return initial;
  }

  cancelSignIn(loginId: string): void {
    this.store.assertWritable();
    const existing = this.signInStatuses.get(loginId);
    const accountId = this.signIns.accountOf(loginId) ?? existing?.accountId;
    const startedAt = this.signIns.startedAtOf(loginId);
    const wasActive =
      this.signIns.isSubmitting(loginId) ||
      existing?.phase === "submitting" ||
      existing?.phase === "scanning" ||
      existing?.phase === "probing";
    const hasVerificationRunning = this.activeVerifications.has(loginId);
    this.signIns.cancel(loginId);
    if (accountId && existing?.phase !== "done") {
      this.recordSignInStatus({ loginId, accountId, phase: "cancelled", error: null, retryable: false });
      // When runSignInVerification is already running, it owns the post-submit isolation scan & catch-isolation;
      // only run a fallback scan here if a submit was active without verification owning it.
      if (wasActive && !hasVerificationRunning) {
        const since = startedAt ? startedAt - 5000 : Date.now() - 10 * 60_000;
        const savedBaseline = this.signInBaselines.get(loginId);
        this.signInBaselines.delete(loginId);
        let discoveredOwn: string[] = [];
        void scanAfterSignIn(accountId, since)
          .then(async (scan) => {
            if (this.disposed) return;
            discoveredOwn = scan.own;
            this.rememberCredentials(accountId, scan.own);
            let unsafeDetail: string | null = null;
            if (scan.leaked.length > 0) {
              unsafeDetail =
                "agy wrote sign-in data outside the account’s profile before sign-in was cancelled. Check the system sign-in before trying again.";
            } else if (savedBaseline) {
              unsafeDetail = await this.verifySystemIdentityAfterSignIn(savedBaseline);
            } else {
              const after = await this.probeSystemIdentity();
              const runtimeSignedIn = this.runtime.get(SYSTEM_ACCOUNT_ID)?.status === "signed-in";
              const knownEmail = this.store.readonlyData().systemEmail;
              if (after.status === "error") {
                unsafeDetail =
                  "Could not confirm that the system sign-in remained unchanged after cancel. Check the system sign-in before trying again.";
              } else if (runtimeSignedIn) {
                unsafeDetail = evaluateSystemIdentityChange(
                  { status: "signed-in", email: knownEmail },
                  after,
                );
              }
            }
            if (unsafeDetail) {
              await this.markAccountUnsafe(accountId, unsafeDetail, discoveredOwn);
            } else if (discoveredOwn.length > 0) {
              await this.changeProfileAuth(accountId, async () => {
                if (this.disposed) return;
                const creds = [...(this.memoryCredentials.get(accountId) ?? [])];
                if (creds.length === 0) return;
                await this.store.update((data) => {
                  const entry = data.accounts.find((candidate) => candidate.id === accountId);
                  if (entry) entry.credentialFiles = mergeCredentialFiles(entry.credentialFiles, creds);
                });
                this.clearPersistedCredentials(accountId, creds);
                this.pendingPersistenceErrors.delete(accountId);
                this.changed();
                if (this.memoryCredentials.size > 0) this.schedulePendingStateFlush();
              });
            }
          })
          .catch(async () => {
            if (!this.disposed) {
              await this.markAccountUnsafe(
                accountId,
                "Sign-in isolation verification after cancel could not be completed. Check the system sign-in before trying again.",
                discoveredOwn,
              );
            }
          });
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    if (this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = null;
    }
    if (this.saveTimer || this.statusDirty) this.flushStatuses(true);
    this.signIns.cancelAll();
    this.listeners.clear();
    this.statusListeners.clear();
    await this.statusWriting;
  }
}
