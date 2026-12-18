import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** The built-in provider this plugin works with. */
export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/**
 * Agent metadata key that names the account an Antigravity agent currently runs on.
 * Absent (or "default") means the system sign-in that `agy` uses on its own.
 */
export const ACCOUNT_METADATA_KEY = "antigravity-accounts.account";

/**
 * Agent metadata key that holds a queued account switch to be consumed on the next session open.
 * Stores `{ accountId, requestId, source }` (and reads legacy plain string values).
 * Keeping pending separate from ACCOUNT_METADATA_KEY ensures the effective account never diverges
 * from the live session if a switch is deferred, races with an open, or is interrupted by a restart.
 */
export const PENDING_ACCOUNT_METADATA_KEY = "antigravity-accounts.pendingAccount";

/**
 * Agent metadata key that records the confirmed live session account for a given configured
 * `ACCOUNT_METADATA_KEY` (`forAccount`). Writing only this key during open confirmation ensures
 * a background confirmation can never overwrite a concurrent external write to `ACCOUNT_METADATA_KEY`:
 * as soon as `ACCOUNT_METADATA_KEY !== forAccount`, the external write takes precedence automatically.
 */
export const RUNTIME_ACCOUNT_METADATA_KEY = "antigravity-accounts.runtimeAccount";

/**
 * Agent metadata key set at `agent.create.before` so the immediate initial `agent.open.before`
 * (which runs before Paseo registers the agent snapshot) knows the model chosen during creation.
 */
export const CREATED_MODEL_METADATA_KEY = "antigravity-accounts.createdModel";
export const CREATED_AUTO_METADATA_KEY = "antigravity-accounts.createdAuto";
export const CREATED_REDIRECT_METADATA_KEY = "antigravity-accounts.createdRedirect";
/** Set at `agent.create.before` when the account came from global fallback without workspaceId, so initial `agent.open.before` can apply a workspace default on Paseo 0.17.1-0.17.4. */
export const CREATED_DEFAULT_SOURCE_METADATA_KEY = "antigravity-accounts.createdDefaultSource";

/**
 * Agent metadata key holding the agent's own Paseo id (a string equal to the agent id).
 * Composer items only see `composer.agent.metadata`, not the agent id, so the daemon stamps it.
 * Writer: the daemon only (server/hooks.ts), for Antigravity agents, fire-and-forget from
 * `agent.create.after` and `agent.open.before`, plus once at plugin start for unarchived Antigravity
 * agents that are loaded (status other than "closed"); it writes only when the value is missing or
 * different. The host bumps an agent's `updatedAt` (its "last activity") on every metadata write,
 * so the startup pass must never touch closed agents: they get stamped when they are next opened.
 * Readers (composer items): a missing or non-string value means "not stamped yet": render nothing,
 * never guess an agent.
 */
export const AGENT_ID_METADATA_KEY = "antigravity-accounts.agentId";

/**
 * Screen param (string) that opens the console screen ("accounts") straight on one conversation's
 * bill. Writer: the composer bottom items' "Conversation bill ›" links, via
 * `openScreen({ screenId: "accounts", params: { [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: conversationId } })`
 * with the conversation id from `agentTelemetryRpc`; without a known id they open the screen with no params.
 * Reader: AccountsScreen passes it to UsageSection as `focusConversationId`; UsageSection opens the
 * conversation bill dialog for it once per distinct value (widest range "30d", no account or model
 * filter). Closing the dialog does not reopen it for the same value. Missing or empty: no dialog.
 */
export const ACCOUNTS_SCREEN_CONVERSATION_PARAM = "conversation";

export interface PendingSwitchRecord {
  accountId: string;
  requestId: string;
  source: "user" | "fallback";
}

export interface RuntimeAccountRecord {
  accountId: string;
  forAccount: string;
  consumedRequestId?: string | null;
  confirmedAt: number;
}

/** Id of the system sign-in (the keychain login `agy` uses without this plugin). */
export const SYSTEM_ACCOUNT_ID = "default";

/** Synthetic account id used in usage analytics for requests without an observed account attribution. */
export const UNATTRIBUTED_ACCOUNT_ID = "unattributed";

/** Virtual default choice that lets the plugin pick the best eligible account per new agent. */
export const AUTO_ACCOUNT_ID = "auto";

/** True when a provider string (`antigravity` or `antigravity/<model>`) is Antigravity. */
export function isAntigravityProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return provider.split("/")[0] === ANTIGRAVITY_PROVIDER_ID;
}

/**
 * True when an older Paseo host/SDK rejected `filter: { includeBackground: true }` due to missing
 * background-workspaces / background-agents capability or unsupported filter parameters.
 * Returns false for cancellations, aborts, or unrelated transport failures.
 */
export function isUnsupportedBackgroundFilterError(error: unknown): boolean {
  const failure = error as { name?: string; code?: unknown; message?: unknown } | null;
  const message = typeof failure?.message === "string" ? failure.message : String(error ?? "");
  if (failure?.name === "AbortError" || /\babort(?:ed)?\b|\bcancell?ed\b/i.test(message)) return false;
  if (failure?.code === -32602 || /^unsupported$/i.test(message)) return true;
  if (/update the host to use background (?:workspaces|agents)/i.test(message)) return true;
  return /includeBackground|\bfilter\b|background/i.test(message) &&
    /unknown|unrecognized|unsupported|not supported|unexpected|invalid|not allowed|not implemented|not available|update the host/i.test(message);
}

/** Reads the raw configured account id stored in `ACCOUNT_METADATA_KEY`; returns SYSTEM_ACCOUNT_ID when absent. */
export function configuredAccountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  const value = metadata?.[ACCOUNT_METADATA_KEY];
  return typeof value === "string" && value.length > 0 ? value : SYSTEM_ACCOUNT_ID;
}

/** Reads the confirmed runtime account record stored in `RUNTIME_ACCOUNT_METADATA_KEY`, if valid. */
export function runtimeAccountFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): RuntimeAccountRecord | null {
  const value = metadata?.[RUNTIME_ACCOUNT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.accountId !== "string" || !record.accountId) return null;
  if (typeof record.forAccount !== "string" || !record.forAccount) return null;
  const confirmedAt = typeof record.confirmedAt === "number" && Number.isFinite(record.confirmedAt) ? record.confirmedAt : 0;
  const consumedRequestId = typeof record.consumedRequestId === "string" && record.consumedRequestId ? record.consumedRequestId : null;
  return { accountId: record.accountId, forAccount: record.forAccount, consumedRequestId, confirmedAt };
}

/**
 * Reads the effective account id for an agent from metadata.
 * Honors a confirmed `RUNTIME_ACCOUNT_METADATA_KEY` only while `ACCOUNT_METADATA_KEY` still matches
 * `forAccount`, so any external write to `ACCOUNT_METADATA_KEY` takes precedence immediately.
 */
export function accountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string {
  const configured = configuredAccountIdFromMetadata(metadata);
  const runtime = runtimeAccountFromMetadata(metadata);
  if (runtime && runtime.forAccount === configured) return runtime.accountId;
  return configured;
}

/** Reads a queued pending switch record (supporting both structured objects and legacy plain strings). */
export function pendingSwitchFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): PendingSwitchRecord | null {
  const value = metadata?.[PENDING_ACCOUNT_METADATA_KEY];
  if (typeof value === "string" && value.length > 0) {
    return { accountId: value, requestId: `legacy:${value}`, source: "user" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.accountId !== "string" || !record.accountId) return null;
  const requestId = typeof record.requestId === "string" && record.requestId ? record.requestId : `legacy:${record.accountId}`;
  const source = record.source === "fallback" ? "fallback" : "user";
  return { accountId: record.accountId, requestId, source };
}

/** Reads a queued pending account id stored on an agent, or null when none is queued. */
export function pendingAccountIdFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): string | null {
  return pendingSwitchFromMetadata(metadata)?.accountId ?? null;
}

/** Quota pool a model draws from. */
export const quotaPoolSchema = z.enum(["gemini", "argon", "third-party", "unknown", "all"]);
export type QuotaPool = z.infer<typeof quotaPoolSchema>;
export type ModelQuotaPool = "gemini" | "argon" | "third-party";

/** Infers which agy quota pool a model id or label uses. */
export function quotaPoolForModel(model: string | null | undefined): ModelQuotaPool {
  const name = (model ?? "").trim().toLowerCase().replace(/^antigravity\//, "");
  if (name.startsWith("claude") || name.startsWith("gpt")) return "third-party";
  if (name.includes("argon")) return "argon";
  return "gemini";
}

/** True when a quota bucket represents a weekly limit window. */
export function isWeeklyQuotaBucket(windowName: string, bucketId: string): boolean {
  return windowName.trim().toLowerCase() === "weekly" || /weekly/i.test(bucketId);
}

/** Maps a group/bucket or model description to its canonical weekly pool key, when recognized. */
export function weeklyPoolKey(text: string): ModelQuotaPool | null {
  if (/claude|gpt|3p|third[ -]?party/i.test(text)) return "third-party";
  if (/argon/i.test(text)) return "argon";
  if (/gemini|orchestrator/i.test(text)) return "gemini";
  return null;
}

/** Resolves the weekly pool key for a quota bucket within `groupName`, preserving custom pool names. */
export function resolveWeeklyBucketPoolKey(groupName: string, bucketId: string): string {
  return weeklyPoolKey(`${groupName} ${bucketId}`) ?? (groupName || bucketId);
}

/**
 * Picks the primary QuotaGroup matching a model pool (`gemini`, `argon`, or `third-party`).
 * Shared between server routing and client UI so previews and enforcement never diverge.
 */
export function groupForPool(
  groups: readonly QuotaGroup[] | null | undefined,
  pool: ModelQuotaPool,
): QuotaGroup | null {
  if (!groups?.length) return null;
  if (pool === "third-party") {
    return (
      groups.find((group) => /claude|gpt|3p|third/i.test(group.name)) ??
      groups.find((group) => !/gemini|argon/i.test(group.name)) ??
      null
    );
  }
  if (pool === "argon") {
    return (
      groups.find((group) => /argon/i.test(group.name)) ??
      groups.find((group) => /gemini/i.test(group.name)) ??
      groups.find((group) => !/claude|gpt|3p|third/i.test(group.name)) ??
      null
    );
  }
  return (
    groups.find((group) => /gemini/i.test(group.name) && !/argon/i.test(group.name)) ??
    groups.find((group) => !/claude|gpt|3p|third|argon/i.test(group.name)) ??
    null
  );
}

/**
 * Whether `account` supports `model` based on its cached `agy models` list.
 * Returns `null` when unknown (no model specified or catalog not yet loaded).
 */
export function accountSupportsModel(
  account: { supportedModels: readonly string[] | null },
  model: string | null | undefined,
): boolean | null {
  if (!model || !account.supportedModels) return null;
  const normalize = (id: string) => id.trim().toLowerCase().replace(/^antigravity\//, "");
  const normalized = normalize(model);
  if (!normalized) return null;
  const alias = (value: string) => value.replace(/[()]/g, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const modelAlias = alias(normalized);
  return account.supportedModels.some((id) => {
    const candidate = normalize(id);
    return candidate === normalized || (modelAlias !== "" && alias(candidate) === modelAlias);
  });
}

export const accountIdSchema = z
  .string()
  .regex(/^(default|a[0-9a-f]{8})$/, "Unknown account id");

export const defaultAccountIdSchema = z.union([accountIdSchema, z.literal(AUTO_ACCOUNT_ID)]);
export type DefaultAccountId = z.infer<typeof defaultAccountIdSchema>;

export const accountLabelSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(40, "Use at most 40 characters");

export const accountNoteSchema = z.string().trim().max(80, "Use at most 80 characters");

export const quotaBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Provider period name, for example "weekly" or "5h". */
  window: z.string(),
  /** 0..1 of quota left; null when agy reports none. */
  remainingFraction: z.number().min(0).max(1).nullable(),
  /** ISO timestamp of the next reset, when reported. */
  resetTime: z.string().nullable(),
  disabled: z.boolean(),
});

export const quotaGroupSchema = z.object({
  name: z.string(),
  buckets: z.array(quotaBucketSchema),
});

export const accountStatusSchema = z.enum([
  /** agy answered with this account's quota. */
  "signed-in",
  /** agy asked to sign in. */
  "signed-out",
  /** Never checked yet. */
  "unknown",
  /** The last check failed for another reason; see statusDetail. */
  "error",
]);

export const failureReasonSchema = z.enum(["quota", "low-quota", "auth", "transient", "error"]);
export type FailureReason = z.infer<typeof failureReasonSchema>;

const createdRedirectSchema = z.object({
  from: accountIdSchema, to: accountIdSchema, reason: failureReasonSchema,
});

export function createdRedirectFromMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const parsed = createdRedirectSchema.safeParse(metadata?.[CREATED_REDIRECT_METADATA_KEY]);
  return parsed.success && parsed.data.from === configuredAccountIdFromMetadata(metadata) ? parsed.data : null;
}

export const accountCooldownSchema = z.object({
  pool: quotaPoolSchema,
  reason: failureReasonSchema,
  until: z.string(),
});
export type AccountCooldown = z.infer<typeof accountCooldownSchema>;

export const accountSummarySchema = z.object({
  id: accountIdSchema,
  label: z.string(),
  /** "system": agy's own keychain login. "profile": a login this plugin keeps in its own profile. */
  kind: z.enum(["system", "profile"]),
  /** New Antigravity agents get this account unless the composer picks another. */
  isDefaultForNewAgents: z.boolean(),
  status: accountStatusSchema,
  /** Google account email from agy's log, when known. */
  email: z.string().nullable(),
  /** The account's Google AI plan as agy names it, for example "Google AI Pro"; null until known. */
  plan: z.string().nullable(),
  /** Human-readable reason for status "error" or "signed-out", or a safety warning. */
  statusDetail: z.string().nullable(),
  /** ISO timestamp of the last status check. */
  checkedAt: z.string().nullable(),
  quota: z.array(quotaGroupSchema).nullable(),
  /** ISO timestamp; null for the system account. */
  createdAt: z.string().nullable(),
  /** False when the plugin found credentials stored outside the profile and refuses to launch it. */
  usable: z.boolean(),
  /** Whether automatic fallback may route turns onto this account. */
  fallbackEnabled: z.boolean(),
  /** Active fallback cooldowns on this account (by quota pool or whole account). */
  cooldowns: z.array(accountCooldownSchema),
  /** Optional short user note/tag (for example "Main", "Claude only", or "Backup Ultra"). */
  note: z.string().nullable(),
  /** Cached model IDs this account supports (`agy models`), or null when not yet queried. */
  supportedModels: z.array(z.string()).nullable(),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;
export type QuotaGroup = z.infer<typeof quotaGroupSchema>;
export type QuotaBucket = z.infer<typeof quotaBucketSchema>;

/** Strategy used when picking the next account for fallback (or smart routing). */
export const fallbackStrategySchema = z.enum(["order", "quota", "reset"]);
export type FallbackStrategy = z.infer<typeof fallbackStrategySchema>;

/** Controls which accounts are probed by background quota and model-catalog refresh timers. */
export const backgroundRefreshModeSchema = z.enum(["all", "active", "manual"]);
export type BackgroundRefreshMode = z.infer<typeof backgroundRefreshModeSchema>;

/** Visual theme of the console screen only; Paseo's own appearance is never changed. */
export const CONSOLE_THEME_IDS = ["host", "obsidian", "slate", "graphite-teal", "daylight"] as const;
export const consoleThemeIdSchema = z.enum(CONSOLE_THEME_IDS);
export type ConsoleThemeId = z.infer<typeof consoleThemeIdSchema>;
export const DEFAULT_CONSOLE_THEME: ConsoleThemeId = "host";

/**
 * Plugin UI the user chose to hide. Persisted in accounts.json; the daemon is the only writer
 * (server/store.ts fills every missing key from DEFAULT_HIDDEN_UI when loading an older file), clients
 * read it from AccountsState and never re-validate it.
 */
export const hiddenUiSchema = z
  .object({
    /** The account item in the composer toolbar (below the input) of running Antigravity agents. */
    account: z.boolean(),
    /** The context item in the composer toolbar of running Antigravity agents. */
    context: z.boolean(),
    /** The plugin's quota row in the sidebar footer (Paseo's own usage bar is unaffected). */
    sidebarUsage: z.boolean(),
    /** The generation speed (tok/s) item in the composer toolbar of running Antigravity agents. */
    speed: z.boolean(),
    /**
     * Hides the context item for agents whose provider already reports context usage to Paseo
     * (`native` in context.usage), since Paseo then shows its own meter. `context: true` hides it always.
     */
    nativeContext: z.boolean(),
  })
  .strict();
export type HiddenUi = z.infer<typeof hiddenUiSchema>;
export const DEFAULT_HIDDEN_UI: HiddenUi = {
  account: false,
  context: false,
  sidebarUsage: false,
  speed: false,
  nativeContext: true,
};

/** Automatic account fallback when an Antigravity turn fails. */
export const fallbackSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Retries on the same account for errors that may pass (network, 5xx, unknown) before moving on. */
  retries: z.number().int().min(0).max(3),
  /** order: list order; quota: highest remaining quota for the model's pool; reset: soonest reset with quota left. */
  strategy: fallbackStrategySchema,
  /** Proactive switch threshold (0 disables; e.g. 0.05 switches after a turn when remaining <= 5%). */
  preemptiveThreshold: z.number().min(0).max(0.5),
});

export type FallbackSettings = z.infer<typeof fallbackSettingsSchema>;

export const quotaRecoveryEventSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  pool: quotaPoolSchema,
  recoveredAt: z.string(),
});
export type QuotaRecoveryEvent = z.infer<typeof quotaRecoveryEventSchema>;

export const accountsStateSchema = z.object({
  /** Accounts in configured fallback priority order. */
  accounts: z.array(accountSummarySchema),
  /** Configured default for new agents: a specific account id, or "auto" for smart selection. */
  defaultAccountId: defaultAccountIdSchema,
  /** Concrete account id currently preferred, or null when "auto" has no eligible account. */
  resolvedDefaultAccountId: accountIdSchema.nullable(),
  /** Resolved agy executable, or null when it was not found. */
  agyPath: z.string().nullable(),
  agyVersion: z.string().nullable(),
  /** Host-level problems to show above the list, for example "agy was not found". */
  problems: z.array(z.string()),
  fallback: fallbackSettingsSchema,
  /** Background quota/model refresh scope: all accounts, active default only, or manual/on-demand only. */
  backgroundRefresh: backgroundRefreshModeSchema,
  /** Console screen theme, persisted by the daemon so every client shows the same look. */
  consoleTheme: consoleThemeIdSchema.default(DEFAULT_CONSOLE_THEME),
  /** Composer pills and sidebar row the user hid. Never null; see `hiddenUiSchema`. */
  hiddenUi: hiddenUiSchema,
  /**
   * True when the user hid the System sign-in slot (SYSTEM_ACCOUNT_ID). `accounts` then omits it and
   * no picker, Auto routing, fallback, pre-switch or refreshAll uses it. agy's own keychain login is
   * never touched, so the terminal `agy` CLI keeps working.
   */
  systemHidden: z.boolean(),
  /**
   * Whether hiding the System sign-in is allowed right now: at least one profile account that is
   * `usable` and not `signed-out`. Computed only by the daemon; clients use it as-is.
   */
  canHideSystem: z.boolean(),
  /**
   * While the System sign-in is visible and signed in: id of the first profile account (list order)
   * whose normalized email (trimmed, lower-cased) equals the System sign-in's email and is not
   * `signed-out`. Null otherwise (hidden, no email known, or no match).
   */
  systemDuplicateOf: accountIdSchema.nullable(),
  /** Optional per-workspace default account overrides keyed by workspaceId. */
  workspaceDefaults: z.record(z.string(), defaultAccountIdSchema).optional(),
  /** True while a background refreshAll run is currently in flight. */
  refreshing: z.boolean().optional(),
  /** Recently recovered accounts that transitioned from exhausted to available. */
  recentRecoveries: z.array(quotaRecoveryEventSchema).optional(),
  /** Increases on every change; clients can compare it with the watch event. */
  revision: z.number().int().nonnegative(),
});

export type AccountsState = z.infer<typeof accountsStateSchema>;

const empty = z.object({}).strict();

/** Lists accounts. `refresh: true` re-checks every account's sign-in and quota first (a few seconds). */
export const accountModelsRpc = defineRpc({
  name: "accounts.models",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: z.array(z.object({ value: z.string(), label: z.string(), efforts: z.array(z.string()) })),
});

export const listAccountsRpc = defineRpc({
  name: "accounts.list",
  input: z.object({ refresh: z.boolean().optional() }).strict(),
  output: accountsStateSchema,
});

/** Re-checks one account (or all when accountId is omitted) and returns the new state. */
export const refreshAccountsRpc = defineRpc({
  name: "accounts.refresh",
  input: z.object({ accountId: accountIdSchema.optional(), async: z.boolean().optional() }).strict(),
  output: accountsStateSchema,
});

/** Sets or clears the default Antigravity account for a specific workspace/project. */
export const setWorkspaceDefaultAccountRpc = defineRpc({
  name: "accounts.set-workspace-default",
  input: z
    .object({
      workspaceId: z.string().trim().min(1).max(200),
      accountId: defaultAccountIdSchema.nullable(),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Creates a profile account. It starts signed out; call signIn.start next. */
export const createAccountRpc = defineRpc({
  name: "accounts.create",
  input: z.object({ label: accountLabelSchema }).strict(),
  output: z.object({ account: accountSummarySchema, state: accountsStateSchema }),
});

/** Renames an account. The system account can be renamed too (display only). */
export const renameAccountRpc = defineRpc({
  name: "accounts.rename",
  input: z.object({ accountId: accountIdSchema, label: accountLabelSchema }).strict(),
  output: accountsStateSchema,
});

/** Chooses the account new Antigravity agents get (or "auto" for smart selection). */
export const setDefaultAccountRpc = defineRpc({
  name: "accounts.set-default",
  input: z.object({ accountId: defaultAccountIdSchema }).strict(),
  output: accountsStateSchema,
});

/** Moves an account up or down in the list and fallback priority order. */
export const moveAccountRpc = defineRpc({
  name: "accounts.move",
  input: z
    .object({
      accountId: accountIdSchema,
      direction: z.enum(["up", "down"]),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Updates per-account options: fallback eligibility and note/tag. */
export const setAccountOptionsRpc = defineRpc({
  name: "accounts.set-options",
  input: z
    .object({
      accountId: accountIdSchema,
      fallbackEnabled: z.boolean().optional(),
      /** Pass null (or empty string) to clear the account's note/tag. */
      note: accountNoteSchema.nullable().optional(),
    })
    .strict(),
  output: accountsStateSchema,
});

/** Clears active fallback cooldowns on an account (or all accounts when omitted). */
export const clearCooldownRpc = defineRpc({
  name: "accounts.clear-cooldown",
  input: z.object({ accountId: accountIdSchema.optional() }).strict(),
  output: accountsStateSchema,
});

/** The folder in the daemon user's home that receives a removed account's saved files. */
export const RECOVERY_FOLDER_NAME = "Antigravity Console";

/** Files agents saved in a profile account's home folder, and where removing or recovering puts them. */
export const savedFilesSchema = z.object({
  /** Files and folders, relative to the account's home folder. */
  items: z.array(z.string()),
  /** The folder they are (or would be) moved or copied to, with the home folder written as `~`. */
  folder: z.string(),
  /** Subset of `items` that were copied instead of moved (originals left in place, e.g. across volumes). */
  copied: z.array(z.string()).optional(),
});
export type SavedFiles = z.infer<typeof savedFilesSchema>;

/** Lists what removing or recovering a profile account would move out of its home folder. */
export const savedFilesRpc = defineRpc({
  name: "accounts.saved-files",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: savedFilesSchema,
});

/** Moves saved files out of a profile account's home folder without removing the account. */
export const recoverSavedFilesRpc = defineRpc({
  name: "accounts.recover-files",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: z.object({ moved: savedFilesSchema.nullable() }),
});

export const accountRemovalPreviewSchema = z.object({
  activeAgents: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullable(),
      running: z.boolean(),
    }),
  ),
  pendingInboundAgents: z.array(
    z.object({
      id: z.string(),
      title: z.string().nullable(),
    }),
  ),
  savedFiles: savedFilesSchema,
});
export type AccountRemovalPreview = z.infer<typeof accountRemovalPreviewSchema>;

/** Previews agents bound to an account and files that will be preserved before removal. */
export const accountRemovalPreviewRpc = defineRpc({
  name: "accounts.removal-preview",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: accountRemovalPreviewSchema,
});

/**
 * Deletes a profile account, its sign-in and agy's data for it. Files agents saved in its home
 * folder (including any non-symlink real conversation/brain directories) are moved to a folder
 * under ~/Antigravity Console first (`moved`, null when there were none). Shared symlinked
 * conversations are kept. Refuses removal while unarchived agents still use the account unless
 * `force: true` is passed. Fails for the system account.
 */
export const removeAccountRpc = defineRpc({
  name: "accounts.remove",
  input: z.object({ accountId: accountIdSchema, force: z.boolean().optional() }).strict(),
  output: z.object({ state: accountsStateSchema, moved: savedFilesSchema.nullable() }),
});

/** Deletes a profile account's stored sign-in but keeps the account. Fails for the system account. */
export const signOutAccountRpc = defineRpc({
  name: "accounts.sign-out",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: accountsStateSchema,
});

export const signInPhaseSchema = z.enum([
  "starting",
  "waiting",
  "submitting",
  "scanning",
  "probing",
  "done",
  "failed",
  "cancelled",
]);
export type SignInPhase = z.infer<typeof signInPhaseSchema>;

export const signInStatusSchema = z.object({
  loginId: z.string(),
  accountId: accountIdSchema,
  phase: signInPhaseSchema,
  url: z.string().url().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  error: z.string().nullable(),
  retryable: z.boolean(),
});
export type SignInStatus = z.infer<typeof signInStatusSchema>;

/**
 * Starts Google sign-in for a profile account. Returns the Google URL to open in a browser.
 * Google then shows a code (or lands on a page whose URL can be pasted); pass it to signIn.submit.
 * A pending sign-in expires after 10 minutes. Starting again cancels the previous one for that account.
 */
export const startSignInRpc = defineRpc({
  name: "sign-in.start",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: z.object({
    loginId: z.string(),
    url: z.string().url(),
    expiresAt: z.string(),
  }),
});

/**
 * Starts Google sign-in asynchronously and returns the operation id before queueing behind
 * per-account auth locks or CLI startup, preventing 30s daemon RPC timeouts on slow hosts.
 */
export const startSignInAsyncRpc = defineRpc({
  name: "sign-in.start-async",
  input: z.object({ accountId: accountIdSchema }).strict(),
  output: signInStatusSchema,
});

/** Sends the pasted code or landing-page URL. Resolves with the refreshed state once agy confirms. */
export const submitSignInRpc = defineRpc({
  name: "sign-in.submit",
  input: z
    .object({
      loginId: z.string().min(1),
      code: z.string().trim().min(1, "Paste the code").max(16384),
    })
    .strict(),
  output: accountsStateSchema,
});

/**
 * Starts asynchronous sign-in verification so slow OAuth/probe flows never trip Paseo's 30s RPC
 * timeout. Validates pasted input synchronously (throwing retryable errors immediately), then
 * progresses through submitting → scanning → probing → done/failed.
 */
export const submitSignInAsyncRpc = defineRpc({
  name: "sign-in.submit-async",
  input: z
    .object({
      loginId: z.string().min(1),
      code: z.string().trim().min(1, "Paste the code").max(16384),
    })
    .strict(),
  output: signInStatusSchema,
});

/** Polls the live stage of an asynchronous sign-in submission. */
export const getSignInStatusRpc = defineRpc({
  name: "sign-in.status",
  input: z.object({ loginId: z.string().min(1) }).strict(),
  output: signInStatusSchema.nullable(),
});

export const cancelSignInRpc = defineRpc({
  name: "sign-in.cancel",
  input: z.object({ loginId: z.string().min(1) }).strict(),
  output: empty,
});

/**
 * Moves an Antigravity agent to another account and keeps its conversation.
 * "now" reloads the session immediately (interrupts a running turn).
 * "after-turn" stores the pending choice so it takes effect on the next session open (or fallback).
 */
export const switchAgentAccountRpc = defineRpc({
  name: "agents.switch-account",
  input: z
    .object({
      agentId: z.string().min(1),
      accountId: accountIdSchema,
      when: z.enum(["now", "after-turn"]).default("now"),
    })
    .strict(),
  output: z.object({
    result: z.enum(["switched", "scheduled", "unchanged", "busy"]),
    accountLabel: z.string(),
  }),
});

/** Clears a queued pending account switch on an Antigravity agent. */
export const cancelPendingSwitchRpc = defineRpc({
  name: "agents.cancel-pending-switch",
  input: z.object({ agentId: z.string().min(1) }).strict(),
  output: z.object({ cancelled: z.boolean() }),
});

/** Moves multiple Antigravity agents from one account to another. */
export const migrateAccountAgentsRpc = defineRpc({
  name: "agents.migrate-account",
  input: z
    .object({
      fromAccountId: accountIdSchema,
      toAccountId: accountIdSchema,
      mode: z.enum(["idle-only", "after-turn", "now"]).default("after-turn"),
    })
    .strict(),
  output: z.object({
    switched: z.number().int().nonnegative(),
    scheduled: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failed: z.array(z.object({ agentId: z.string(), title: z.string().nullable(), error: z.string() })),
    targetLabel: z.string(),
  }),
});

/** Pushes `{ revision }` whenever the account list, a status, cooldown, or a default changes. */
export const watchAccountsSubscription = defineSubscription({
  name: "accounts.watch",
  input: empty,
  event: z.object({ revision: z.number().int().nonnegative() }),
});

/*
 * agy record facts these contracts rely on (verified on agy 1.5.x conversation DBs, 2026-12-10):
 * - `gen_metadata.data` root: 1 = chat call, 5 = error string (non-empty when the call failed).
 *   Chat call: 4 = usage (2 new input, 3 output = thinking + response, 5 cache reads, 7 response id,
 *   9 thinking, 10 response), 11 / 12 = time to first token / streaming time (Durations),
 *   14 = automatic retries, 19 = response model id, 21 = display label,
 *   9.10 = context window metadata (1 used, 4 compaction ceiling, 3.1[] = categories
 *   { 1 label, 4 tokens, 5[] = children { 1 label, 3 tokens } }).
 * - `steps`: step_type 14 USER_INPUT, 15 PLANNER_RESPONSE, 23 CHECKPOINT (compaction), 101 SYSTEM_MESSAGE,
 *   132 GENERIC (tool step). `steps.metadata`: 1 created, 7 finished, 8 completed (Timestamps),
 *   9 = usage of a CHECKPOINT's own model call (same field numbers as chat usage). Compaction calls
 *   have NO gen_metadata row; their usage exists only in the CHECKPOINT step's metadata 9.
 * - Speed (tok/s) is ALWAYS output / (first-token seconds + streaming seconds). agy's streaming time
 *   (11/12 above) starts at the first streamed chunk, but thinking and large tool-call arguments are
 *   produced before it: 2026-12-10 sample of 2126 calls had 23% with < 0.5 s streaming (e.g. 11,333
 *   output tokens in 0.30 s after 61.8 s to first token), so output / streaming seconds reached
 *   158,635 tok/s, while output / (first-token + streaming) stayed within 17–313 tok/s. Every speed
 *   field and every client-side speed ratio uses this one definition; a call or sum whose
 *   first-token + streaming seconds is 0 has no speed (null).
 * External-input validation owner for all of the above: the daemon (server/*). It decodes agy's
 * protobuf, drops records it cannot read, and emits only values that satisfy these schemas.
 * Clients trust the RPC output types and never re-validate or default them.
 */

export const sessionUsageSchema = z.object({
  /** Model calls in this conversation, compaction calls included. */
  requests: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  /** Output tokens (thinking + response), compaction calls included. */
  output: z.number().nonnegative(),
  cost: z.number().nonnegative(),
  pricedRequests: z.number().int().nonnegative(),
  /** Thinking tokens; already part of `output`, never add them to it again. */
  thinking: z.number().nonnegative(),
  /**
   * Compactions: compaction CHECKPOINT steps (summary or done-with-compaction status) that recorded their own
   * usage, so each one is also counted in requests/tokens/cost. A compaction step whose usage agy has not
   * written yet is not counted here (it still moves `lastCompactionAt` / `compactedSinceLastCall`), and a
   * CHECKPOINT that is not a compaction never counts, even when it has usage. Every RPC (context.usage,
   * telemetry.agent, stats.*) applies this same rule.
   */
  compactions: z.number().int().nonnegative(),
  /** Calls whose record carries an error. */
  errors: z.number().int().nonnegative(),
  /** Sum of automatic retries agy recorded. */
  retries: z.number().int().nonnegative(),
  /** Calls with timing (every call except compaction calls). Divide the two sums below by this. */
  timedRequests: z.number().int().nonnegative(),
  /** Seconds from request to first token, summed over timed calls. */
  firstTokenSeconds: z.number().nonnegative(),
  /** Seconds spent streaming output, summed over timed calls. */
  generationSeconds: z.number().nonnegative(),
});
export type SessionUsage = z.infer<typeof sessionUsageSchema>;

/** The latest model call that has timing (compaction calls never qualify). */
export const lastCallSchema = z.object({
  /** Epoch ms the call started (its step's created time). */
  at: z.number().nonnegative(),
  /** Epoch ms the call finished: `at` + first-token time + streaming time. */
  endAt: z.number().nonnegative(),
  /** Speed (see agy record facts): output / (first-token + streaming seconds); null when both are 0. */
  tps: z.number().nonnegative().nullable(),
  /** cached / (input + cached), 0..1; null when both are 0. */
  cacheHit: z.number().min(0).max(1).nullable(),
  /** Response model id agy recorded (for example "gemini-4-neon"); null when absent. */
  model: z.string().nullable(),
});
export type LastCall = z.infer<typeof lastCallSchema>;

export const contextUsageSchema = z.object({
  /** Tokens in the context window after the latest model call (new input + cache reads + output). */
  used: z.number().int().nonnegative(),
  /** Context window size; null when neither agy nor the model name tells it. */
  size: z.number().int().positive().nullable(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /**
   * Where `size` came from, in the daemon's order of preference:
   * "limit": agy's compaction ceiling for this session (chat 9.10.4); agy compacts near it.
   * "agy": the model window agy recorded (root 3.13.2.22). "model": inferred from the model name.
   */
  sizeSource: z.enum(["limit", "agy", "model"]).nullable(),
  /** ISO time of the latest model call's record. */
  updatedAt: z.string().nullable(),
  model: z.string().nullable(),
  /** Cumulative token & estimated API cost totals across all calls in this conversation. */
  session: sessionUsageSchema.nullable(),
  /** Latest timed call; null before the first one. */
  lastCall: lastCallSchema.nullable(),
  /**
   * Epoch ms the latest compaction CHECKPOINT started, whether or not agy has written its usage yet;
   * null when the conversation was never compacted.
   */
  lastCompactionAt: z.number().nonnegative().nullable(),
  /**
   * True when the latest compaction is newer than the latest timed call, so `used` still shows the
   * pre-compaction size until the next call.
   */
  compactedSinceLastCall: z.boolean(),
});

export type ContextUsage = z.infer<typeof contextUsageSchema>;

/** One timed model call, for the speed chart. */
export const callSampleSchema = z.object({
  /** Epoch ms the call started. */
  at: z.number().nonnegative(),
  /** Response model id; null when agy did not record it. */
  model: z.string().nullable(),
  /** Display label as agy shows it (for example "Gemini 4 Neon (High)"); falls back to the model id. */
  label: z.string(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /** Part of `output`. */
  thinking: z.number().nonnegative(),
  firstTokenSeconds: z.number().nonnegative(),
  generationSeconds: z.number().nonnegative(),
  /** Speed: output / (firstTokenSeconds + generationSeconds); null when both are 0. */
  tps: z.number().nonnegative().nullable(),
  /** cached / (input + cached), 0..1; null when both are 0. */
  cacheHit: z.number().min(0).max(1).nullable(),
});
export type CallSample = z.infer<typeof callSampleSchema>;

export const contextCategorySchema = z.object({
  /** agy's raw category label, for example "Chat Messages", "Tools", "Unspecified". Clients localize. */
  label: z.string(),
  tokens: z.number().nonnegative(),
  /** agy's raw child labels, for example "acp_system_prompt" (Paseo's injected system prompt). */
  children: z.array(z.object({ label: z.string(), tokens: z.number().nonnegative() })),
});
export type ContextCategory = z.infer<typeof contextCategorySchema>;

export const MAX_RECENT_CALLS = 20;

export const agentTelemetrySchema = z.object({
  conversationId: z.string(),
  /** ISO time of the newest record read. */
  updatedAt: z.string().nullable(),
  /** The last MAX_RECENT_CALLS timed calls of this conversation, oldest first. */
  recent: z.array(callSampleSchema).max(MAX_RECENT_CALLS),
  averages: z.object({
    /** Σ output / Σ (first-token + streaming seconds) over every timed call; null when that sum is 0. */
    tps: z.number().nonnegative().nullable(),
    /** Same ratio over `recent` only. */
    recentTps: z.number().nonnegative().nullable(),
    /** Highest per-call speed (same definition) in the conversation; null when no call has one. */
    peakTps: z.number().nonnegative().nullable(),
    /** Σ first-token seconds / timed calls; null without timed calls. */
    firstTokenSeconds: z.number().nonnegative().nullable(),
    /** Session cached / (input + cached); null when both are 0. */
    cacheHit: z.number().min(0).max(1).nullable(),
  }),
  session: sessionUsageSchema,
  /**
   * Calls of this conversation grouped by response model (compaction calls count under the model of
   * the closest preceding call, or the following one when none precedes), most requests first.
   */
  byModel: z.array(
    z.object({
      model: z.string().nullable(),
      label: z.string(),
      requests: z.number().int().nonnegative(),
      tokens: z.number().nonnegative(),
      cost: z.number().nonnegative(),
      pricedRequests: z.number().int().nonnegative(),
    }),
  ),
  time: z.object({
    /** Σ (first-token + streaming seconds) over timed calls. */
    modelSeconds: z.number().nonnegative(),
    /** Σ (completed or finished − created) over GENERIC (tool) steps; null when no tool step has both times. */
    toolSeconds: z.number().nonnegative().nullable(),
    /** GENERIC (tool) steps in the conversation, compacted ones included. */
    toolSteps: z.number().int().nonnegative(),
  }),
  context: z.object({
    used: z.number().int().nonnegative(),
    size: z.number().int().positive().nullable(),
    sizeSource: z.enum(["limit", "agy", "model"]).nullable(),
    /** Categories from the newest call that recorded them, largest first; null when none did. */
    breakdown: z.array(contextCategorySchema).nullable(),
    /**
     * Same value and rule as contextUsageSchema.compactedSinceLastCall, computed from this snapshot.
     * The popovers read it from here (not from the context.usage poll) so one popover never mixes two
     * snapshots.
     */
    compactedSinceLastCall: z.boolean(),
  }),
  compactions: z.object({
    /** Same rule as sessionUsageSchema.compactions (equals `session.compactions`). */
    count: z.number().int().nonnegative(),
    /** Epoch ms the latest compaction started (same rule as contextUsageSchema.lastCompactionAt). */
    lastAt: z.number().nonnegative().nullable(),
    /** Model calls (compactions excluded) that happened before the latest compaction. */
    lastAfterRequests: z.number().int().nonnegative().nullable(),
  }),
  /**
   * Totals of the subagent / worker conversations this conversation spawned (any depth).
   * null while the daemon has not built its usage snapshot yet; zeros when it spawned none.
   */
  subagents: z
    .object({
      conversations: z.number().int().nonnegative(),
      requests: z.number().int().nonnegative(),
      tokens: z.number().nonnegative(),
      cost: z.number().nonnegative(),
      pricedRequests: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type AgentTelemetry = z.infer<typeof agentTelemetrySchema>;

/**
 * Detailed telemetry of one Antigravity agent's conversation, for the speed and context popovers.
 * Clients call it only while such a popover is open (poll every 5 s at most).
 * Returns null for agents that are not Antigravity agents or have no agy conversation yet.
 * Throws only for daemon faults (the client shows the error); unreadable agy records are skipped.
 */
export const agentTelemetryRpc = defineRpc({
  name: "telemetry.agent",
  input: z.object({ agentId: z.string().min(1) }).strict(),
  output: agentTelemetrySchema.nullable(),
});

/**
 * Context window usage of Antigravity agents, read from agy's own conversation records.
 * `native` lists agents whose provider already reports context usage to Paseo (newer Paseo
 * versions), so the client can leave those to Paseo's built-in meter.
 */
export const contextUsageRpc = defineRpc({
  name: "context.usage",
  input: z.object({ agentIds: z.array(z.string().min(1)).max(200) }).strict(),
  output: z.object({
    usage: z.record(z.string(), contextUsageSchema.nullable()),
    native: z.array(z.string()),
  }),
});

export const statsRangeSchema = z.enum(["weekly", "24h", "7d", "30d"]);
export type StatsRange = z.infer<typeof statsRangeSchema>;

const usageIdentitySchema = z.string().trim().min(1).max(254);
const weeklyStateSchema = z.enum(["active", "unstarted", "expired", "unavailable"]);
const weeklyWindowSchema = z.object({
  accountId: usageIdentitySchema.nullable(),
  status: weeklyStateSchema,
  windowStart: z.number(),
  windowEnd: z.number(),
  resetAt: z.number().nullable(),
  pools: z.array(z.object({
    key: z.string(), label: z.string(), status: weeklyStateSchema,
    start: z.number(), resetAt: z.number().nullable(),
  })),
});
export type WeeklyWindow = z.infer<typeof weeklyWindowSchema>;

export const estimateConfidenceSchema = z.enum(["high", "medium", "low", "insufficient"]);
export type EstimateConfidence = z.infer<typeof estimateConfidenceSchema>;

export const estimateSourceSchema = z.enum(["current", "historical", "none"]);
export type EstimateSource = z.infer<typeof estimateSourceSchema>;

export const usageOriginSummarySchema = z.object({
  requests: z.number().int().nonnegative(),
  tokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type UsageOriginSummary = z.infer<typeof usageOriginSummarySchema>;

export const weeklyPoolEstimateSchema = z.object({
  pool: z.string(),
  label: z.string(),
  status: weeklyStateSchema,
  start: z.number(),
  resetAt: z.number().nullable(),
  remainingFraction: z.number().min(0).max(1).nullable(),
  observedAt: z.number().nullable(),
  estimatedLimitUsd: z.number().positive().nullable(),
  remainingUsd: z.number().nonnegative().nullable(),
  estimatedLimitTokens: z.number().nonnegative().nullable(),
  remainingTokens: z.number().nonnegative().nullable(),
  confidence: estimateConfidenceSchema,
  source: estimateSourceSchema,
  sampledFractionDelta: z.number().nonnegative(),
  sampledRequests: z.number().int().nonnegative(),
  sampledCostUsd: z.number().nonnegative(),
  excludedExternalFraction: z.number().nonnegative(),
  blockedByUnpriced: z.boolean().optional(),
  origins: z.object({
    cli: usageOriginSummarySchema,
    ide: usageOriginSummarySchema,
  }),
});
export type WeeklyPoolEstimate = z.infer<typeof weeklyPoolEstimateSchema>;

export const statsScopeSchema = z.enum(["all", "main", "subagent"]);
export type StatsScope = z.infer<typeof statsScopeSchema>;

/**
 * Token, timing, and estimated API cost sums for a set of model calls; ratios are derived by the client.
 * Compaction calls (CHECKPOINT steps, see the agy record notes above) count in requests, tokens, cost
 * and pricedRequests like any call, but have no timing: average first-token time is
 * firstTokenSeconds / timedRequests (not / requests), and speed covers timed calls only, so the daemon
 * keeps compaction output out of timing-based ratios by reporting it only through `output`. Clients
 * compute speed as (output − compactionOutput) / (firstTokenSeconds + generationSeconds) (see the
 * speed definition in the agy record facts); null when that time sum is 0.
 */
export const usageTotalsSchema = z.object({
  requests: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  /** Seconds spent streaming output, summed over timed calls. */
  generationSeconds: z.number().nonnegative(),
  /** Seconds from request to first token, summed over timed calls. */
  firstTokenSeconds: z.number().nonnegative(),
  /** Estimated API cost in USD across priced requests. */
  cost: z.number().nonnegative(),
  /** Number of requests that matched an official or custom price entry. */
  pricedRequests: z.number().int().nonnegative(),
  /** Thinking tokens; already part of `output`. */
  thinking: z.number().nonnegative(),
  /** Calls with timing: every call except compaction calls. */
  timedRequests: z.number().int().nonnegative(),
  /** Compactions, same rule as sessionUsageSchema.compactions. */
  compactions: z.number().int().nonnegative(),
  /** Output tokens of CHECKPOINT-step calls (kind "compaction"); already part of `output`. */
  compactionOutput: z.number().nonnegative(),
  /** Calls whose record carries an error. */
  errors: z.number().int().nonnegative(),
  /** Sum of automatic retries agy recorded. */
  retries: z.number().int().nonnegative(),
});

export type UsageTotals = z.infer<typeof usageTotalsSchema>;

export const usageAccountBreakdownSchema = usageTotalsSchema.extend({
  accountId: z.string(),
  label: z.string(),
  conversations: z.number().int().nonnegative(),
});

export const topConversationSchema = usageTotalsSchema.extend({
  conversationId: z.string(),
  title: z.string().nullable(),
  workspaceName: z.string().nullable(),
  /** Active (unarchived) Paseo agent id matching this conversation, when available. */
  agentId: z.string().nullable(),
  accountId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  /** True when requests in this conversation span more than one attributed account. */
  mixedAccounts: z.boolean().optional(),
  accountIds: z.array(z.string()),
  isSubagent: z.boolean(),
  primaryModel: z.string().nullable(),
  lastAt: z.string(),
});
export type TopConversation = z.infer<typeof topConversationSchema>;

export const usageStatsSchema = z.object({
  range: statsRangeSchema,
  /** Nominal bin duration in ms (DST days may be 23h or 25h; each bin carries its exact start/end). */
  binMs: z.number().int().positive(),
  /** IANA timezone identifier of the daemon that generated the calendar bins (e.g. "America/New_York"). */
  timeZone: z.string().optional(),
  bins: z.array(usageTotalsSchema.extend({ start: z.number(), end: z.number(), dayKey: z.string().optional() })),
  totals: usageTotalsSchema,
  /** Split between main conversations and subagent conversations in the selected range/account. */
  breakdown: z.object({
    main: usageTotalsSchema,
    subagent: usageTotalsSchema,
  }),
  /** Per model label as agy shows it, most requests first. */
  models: z.array(usageTotalsSchema.extend({ label: z.string(), pricingKey: z.string() })),
  /** Filter choices cover all known identities, including requests outside the selected range. */
  availableAccounts: z.array(z.object({ accountId: z.string(), label: z.string() })),
  activeEmail: z.string().nullable(),
  weeklyWindow: weeklyWindowSchema.nullable(),
  weeklyEstimates: z.array(weeklyPoolEstimateSchema),
  accountWeeklyEstimates: z.record(z.string(), z.array(weeklyPoolEstimateSchema)),
  /** All accounts in the selected time window, scope and model. The account filter applies to the other metrics. */
  accounts: z.array(usageAccountBreakdownSchema),
  /** Top conversations in the selected range/filter, highest cost / tokens first. */
  topConversations: z.array(topConversationSchema),
  conversations: z.number().int().nonnegative(),
  /** True when at least one custom price override is currently configured. */
  hasCustomPricing: z.boolean(),
  generatedAt: z.string(),
});

export type UsageStats = z.infer<typeof usageStatsSchema>;

/**
 * Flags the daemon computes per request row (clients only render them):
 * - "cache-drop": a "call" row whose previous "call" row in the same conversation started at most
 *   300 s before it (this is the distance to that previous call row, which can differ from `gapSeconds`
 *   when a compaction row sits in between) and had cacheHit ≥ 0.7, while this row has cacheHit < 0.5 and
 *   input + cached ≥ 10 000. cacheHit = cached / (input + cached).
 * - "model-changed": a "call" row whose responseModel and the previous "call" row's responseModel are
 *   both non-null and differ.
 * - "retried": retries > 0. "error": the record carries an error. "compaction": kind is "compaction" AND the
 *   CHECKPOINT is a compaction (a non-compaction CHECKPOINT with usage is a "compaction"-kind row without
 *   this flag), so the flagged rows of a conversation always equal its `totals.compactions`.
 * Order inside `flags` follows REQUEST_FLAGS.
 */
export const REQUEST_FLAGS = ["compaction", "error", "retried", "cache-drop", "model-changed"] as const;
export const requestFlagSchema = z.enum(REQUEST_FLAGS);
export type RequestFlag = z.infer<typeof requestFlagSchema>;

export const conversationRequestRowSchema = z.object({
  timestamp: z.number(),
  /** Display label; for compaction rows, the label of the model they are attributed to. */
  model: z.string(),
  pricingKey: z.string(),
  accountId: z.string().nullable(),
  accountLabel: z.string().nullable(),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cost: z.number().nonnegative().nullable(),
  priced: z.boolean(),
  longContext: z.boolean(),
  /** "call": a gen_metadata model call. "compaction": a CHECKPOINT step's own model call. */
  kind: z.enum(["call", "compaction"]),
  /** Response model id agy recorded; null when absent (always null for compaction rows). */
  responseModel: z.string().nullable(),
  /** Part of `output`. */
  thinking: z.number().nonnegative(),
  /** null for compaction rows. */
  firstTokenSeconds: z.number().nonnegative().nullable(),
  /** null for compaction rows. */
  generationSeconds: z.number().nonnegative().nullable(),
  retries: z.number().int().nonnegative(),
  error: z.boolean(),
  /** Seconds since the previous row (any kind) of this conversation started; null for the first row. */
  gapSeconds: z.number().nonnegative().nullable(),
  flags: z.array(requestFlagSchema),
});
export type ConversationRequestRow = z.infer<typeof conversationRequestRowSchema>;

export const conversationUsageDetailSchema = z.object({
  conversationId: z.string(),
  title: z.string().nullable(),
  workspaceName: z.string().nullable(),
  timeZone: z.string(),
  totals: usageTotalsSchema,
  unpricedRequests: z.number().int().nonnegative(),
  requests: z.array(conversationRequestRowSchema),
});
export type ConversationUsageDetail = z.infer<typeof conversationUsageDetailSchema>;

/** Per-request usage & pricing audit breakdown for a single conversation or subagent. */
export const conversationUsageDetailRpc = defineRpc({
  name: "stats.conversation-detail",
  input: z
    .object({
      conversationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      accountId: usageIdentitySchema.optional(),
      range: statsRangeSchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: conversationUsageDetailSchema,
});

/** Usage of Antigravity conversations on this host, filterable by scope, account, and model. */
export const usageStatsRpc = defineRpc({
  name: "stats.usage",
  input: z
    .object({
      range: statsRangeSchema,
      scope: statsScopeSchema.optional(),
      accountId: usageIdentitySchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: usageStatsSchema,
});

/** Local calendar days the activity calendar covers: 53 weeks, so any week start fits a full year. */
export const DAILY_HISTORY_DAYS = 371;

const dayKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const usageDaySchema = usageTotalsSchema.extend({ date: dayKeySchema });
export type UsageDay = z.infer<typeof usageDaySchema>;

export const usageDailySchema = z.object({
  /** Today in the daemon's local calendar; the activity calendar ends on this day. */
  today: dayKeySchema,
  /** Days with at least one request in the last DAILY_HISTORY_DAYS days, oldest first. */
  days: z.array(usageDaySchema),
  generatedAt: z.string(),
});
export type UsageDaily = z.infer<typeof usageDailySchema>;

/** Daily totals for the activity calendar. Filters match stats.usage; the window is always a year. */
export const usageDailyRpc = defineRpc({
  name: "stats.daily",
  input: z
    .object({
      scope: statsScopeSchema.optional(),
      accountId: usageIdentitySchema.optional(),
      model: z.string().min(1).max(120).optional(),
    })
    .strict(),
  output: usageDailySchema,
});

// ---- API Pricing ---------------------------------------------------------------------------

const rateNumber = z.number().finite().min(0).max(10_000);

export const modelRatesSchema = z.object({
  input: rateNumber,
  cached: rateNumber,
  output: rateNumber,
  longContextThreshold: z.number().int().positive().max(10_000_000).optional(),
  longInput: rateNumber.optional(),
  longCached: rateNumber.optional(),
  longOutput: rateNumber.optional(),
});

export const pricingModelRowSchema = z.object({
  key: z.string().min(1).max(120),
  label: z.string().min(1).max(120),
  provider: z.string().nullable(),
  /** Official rates effective right now, or null for custom/unrecognized models. */
  official: modelRatesSchema.nullable(),
  /** User-configured override rates, or null when using official defaults. */
  custom: modelRatesSchema.nullable(),
  /** Effective rates currently used for estimation, or null when unpriced. */
  effective: modelRatesSchema.nullable(),
  /** Optional note about official scheduled or tiered rates. */
  note: z.string().nullable(),
  /** True when this model appeared in recent local conversations. */
  seenLocally: z.boolean(),
});

export type PricingModelRow = z.infer<typeof pricingModelRowSchema>;

export const pricingStateSchema = z.object({
  models: z.array(pricingModelRowSchema),
  /** Raw custom overrides map so clients (e.g. subagent views) can also estimate costs locally. */
  overrides: z.record(z.string(), modelRatesSchema),
});

export type PricingState = z.infer<typeof pricingStateSchema>;

export const getPricingRpc = defineRpc({
  name: "pricing.get",
  input: empty,
  output: pricingStateSchema,
});

/** Lightweight pricing overrides lookup that never triggers a full SQLite conversation scan. */
export const getPricingOverridesRpc = defineRpc({
  name: "pricing.overrides",
  input: empty,
  output: z.object({
    overrides: z.record(z.string(), modelRatesSchema),
  }),
});

export const setPricingRpc = defineRpc({
  name: "pricing.set",
  input: z
    .object({
      /** Model pricing family key (e.g. "gemini-4-neon"). Required unless resetAll is true. */
      key: z.string().trim().min(1).max(120).optional(),
      /** Custom rates in USD per 1M tokens, or null to restore the official default for `key`. */
      rates: modelRatesSchema.nullable().optional(),
      /** When true, clears all custom overrides and restores official API pricing. */
      resetAll: z.boolean().optional(),
    })
    .strict(),
  output: pricingStateSchema,
});

export const setFallbackRpc = defineRpc({
  name: "accounts.set-fallback",
  input: fallbackSettingsSchema.partial().strict(),
  output: accountsStateSchema,
});

export const setBackgroundRefreshRpc = defineRpc({
  name: "accounts.set-background-refresh",
  input: z.object({ mode: backgroundRefreshModeSchema }).strict(),
  output: accountsStateSchema,
});

export const setConsoleThemeRpc = defineRpc({
  name: "accounts.set-console-theme",
  input: z.object({ theme: consoleThemeIdSchema }).strict(),
  output: accountsStateSchema,
});

/**
 * Hides (`hidden: true`) or restores the System sign-in slot; agy's keychain login is never touched.
 * Validation owner: the daemon. Errors (thrown as Error with a user-facing message, state unchanged):
 * - hiding while `canHideSystem` is false;
 * - hiding while unarchived agents are bound to SYSTEM_ACCOUNT_ID, or have a queued switch onto it,
 *   unless `force: true` (clients first read `accounts.removal-preview` for SYSTEM_ACCOUNT_ID and offer
 *   `agents.migrate-account` to a profile; agents left on it keep running, and when one is reopened
 *   it is routed like a new agent: workspace default, then global default / Auto).
 * Hiding also, in the same store write: replaces `defaultAccountId === SYSTEM_ACCOUNT_ID` with the first
 * profile account (list order) that is usable and not signed-out, and deletes `workspaceDefaults`
 * entries equal to SYSTEM_ACCOUNT_ID. Restoring changes nothing else. Removing or losing the last such
 * profile account (removal, sign-out, becoming unusable) restores it automatically in the same write
 * or status update, so at least one account card stays visible.
 */
export const setSystemHiddenRpc = defineRpc({
  name: "accounts.set-system-hidden",
  input: z.object({ hidden: z.boolean(), force: z.boolean().optional() }).strict(),
  output: accountsStateSchema,
});

/** Merges the given flags into `hiddenUi`; omitted flags keep their value. */
export const setHiddenUiRpc = defineRpc({
  name: "accounts.set-hidden-ui",
  input: hiddenUiSchema.partial().strict(),
  output: accountsStateSchema,
});

/** Timeline row the plugin appends when it retries or moves an agent to another account. */
export const FALLBACK_TIMELINE_KIND = "antigravity-fallback";

export const routingExclusionReasonSchema = z.enum([
  "eligible",
  "current",
  "tried",
  "fallback-disabled",
  "unusable",
  "signed-out",
  "cooldown",
  "unsupported-model",
  /** Shares a normalized Google email with the current, already-tried or failing account: same quota. */
  "same-email",
  "exhausted",
  "unknown-quota",
  "low-score",
  "probe-timeout",
]);
export type RoutingExclusionReason = z.infer<typeof routingExclusionReasonSchema>;

export const routingCandidateSchema = z.object({
  accountId: accountIdSchema,
  label: z.string(),
  score: z.number().nullable(),
  checkedAt: z.string().nullable(),
  reason: routingExclusionReasonSchema,
});
export type RoutingCandidate = z.infer<typeof routingCandidateSchema>;

export const routingDecisionSchema = z.object({
  model: z.string().nullable(),
  pool: quotaPoolSchema,
  strategy: fallbackStrategySchema,
  chosenId: accountIdSchema.nullable(),
  chosenLabel: z.string().nullable(),
  timedOut: z.boolean(),
  candidates: z.array(routingCandidateSchema),
});
export type RoutingDecision = z.infer<typeof routingDecisionSchema>;

/** Explains why Auto / fallback routing picks or excludes each account for a given model. */
export const routingPreviewRpc = defineRpc({
  name: "routing.preview",
  input: z
    .object({
      model: z.string().max(120).nullable().optional(),
      workspaceId: z.string().max(200).nullable().optional(),
    })
    .strict(),
  output: routingDecisionSchema,
});

export const fallbackEventSchema = z.object({
  event: z.enum(["retry", "switch", "exhausted"]),
  /** quota: limit reached; auth: sign-in rejected; transient: may pass; error: anything else. */
  reason: failureReasonSchema,
  from: z.string(),
  to: z.string().nullable(),
  attempt: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  message: z.string().max(400),
  /** True when stopping early because a fallback probe also hit a non-account error. */
  sessionFailure: z.boolean().optional(),
  /** True when candidate selection ran out of probe budget rather than exhausting all known accounts. */
  probeTimedOut: z.boolean().optional(),
  /** Structured explanation of candidate scores and exclusion reasons for this decision. */
  decision: routingDecisionSchema.optional(),
});

export type FallbackEvent = z.infer<typeof fallbackEventSchema>;

// ---- Orchestrator --------------------------------------------------------------------------

/** Antigravity model ids that run the Orchestrator (a planner that hands work to an executor). */
export function isOrchestratorModel(model: string | null | undefined): boolean {
  if (typeof model !== "string") return false;
  return model.trim().toLowerCase().replace(/^antigravity\//, "").startsWith("gemini-pro-orchestrator");
}

export const modelVariantSchema = z.object({
  /** agy model id, for example `gemini-4-carbon-high`. */
  id: z.string(),
  /** agy model label, the value saved in settings.json, for example `Gemini 4 Carbon (High)`. */
  label: z.string(),
  /** Effort part of the label, for example `High`. */
  effort: z.string(),
});

export const modelFamilySchema = z.object({
  /** Model id without the effort suffix, for example `gemini-4-carbon`. */
  id: z.string(),
  /** Label without the effort, for example `Gemini 4 Carbon`. */
  label: z.string(),
  variants: z.array(modelVariantSchema),
  /** Accounts that can run this family. */
  accounts: z.array(z.string()),
});
export type ModelFamily = z.infer<typeof modelFamilySchema>;

/**
 * agy's `"orchestrator": { "planner", "executor" }` in ~/.gemini/antigravity-cli/settings.json.
 * Verified on agy 1.5.27: only the terminal CLI (interactive and `-p`) reads it. `agy acp`, which
 * Paseo agents run on, ignores it and always uses the chosen Orchestrator model's built-in planner
 * and executor, so nothing here may claim to change, reload or route Paseo agents.
 */
export const orchestratorStateSchema = z.object({
  /** Saved planner label, or null for agy's default. */
  planner: z.string().nullable(),
  executor: z.string().nullable(),
  planners: z.array(modelFamilySchema),
  executors: z.array(modelFamilySchema),
  /** Why the model lists could not be read, when they could not. */
  error: z.string().nullable(),
});
export type OrchestratorState = z.infer<typeof orchestratorStateSchema>;

export const getOrchestratorRpc = defineRpc({
  name: "orchestrator.get",
  input: z
    .object({
      refresh: z.boolean().optional(),
      /** True for automatic background syncs so active/manual refresh modes avoid probing idle backups. */
      background: z.boolean().optional(),
    })
    .strict(),
  output: orchestratorStateSchema,
});

/**
 * Saves the terminal agy planner/executor into settings.json (string = model label, null = agy's
 * default, omitted = unchanged). Throws when a label is not a known variant of that role.
 */
export const setOrchestratorRpc = defineRpc({
  name: "orchestrator.set",
  input: z
    .object({
      planner: z.string().min(1).max(80).nullable().optional(),
      executor: z.string().min(1).max(80).nullable().optional(),
    })
    .strict(),
  output: orchestratorStateSchema,
});

// ---- Subagents -----------------------------------------------------------------------------

export const subagentStateSchema = z.enum(["running", "done", "stopped", "failed", "idle"]);
export type SubagentState = z.infer<typeof subagentStateSchema>;

export const subagentSummarySchema = z.object({
  /** agy conversation id of the subagent. */
  id: z.string(),
  /** Parent conversation id; the agent's own conversation for direct children. */
  parentId: z.string(),
  depth: z.number().int().min(1),
  role: z.string().nullable(),
  type: z.string().nullable(),
  /** Start of the task the parent gave it. */
  task: z.string(),
  state: subagentStateSchema,
  /** While running: thinking about the next step, or running a tool. */
  phase: z.enum(["thinking", "tool"]).nullable(),
  /** Its latest tool call. */
  activity: z.string().nullable(),
  steps: z.number().int().nonnegative(),
  tools: z.number().int().nonnegative(),
  model: z.string().nullable(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cachedTokens: z.number().nonnegative(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  /** Set when it reported back to its parent. */
  reportedAt: z.string().nullable(),
  /** Server-calculated per-request API cost (honoring long-context tiers and scheduled rates). */
  estimatedCostUsd: z.number().nonnegative().nullable().optional(),
  pricedRequests: z.number().int().nonnegative().optional(),
  unpricedRequests: z.number().int().nonnegative().optional(),
});
export type SubagentSummary = z.infer<typeof subagentSummarySchema>;

export const subagentListSchema = z.object({
  conversationId: z.string().nullable(),
  subagents: z.array(subagentSummarySchema),
});
export type SubagentList = z.infer<typeof subagentListSchema>;

export const listSubagentsRpc = defineRpc({
  name: "subagents.list",
  input: z.object({ agentId: z.string().min(1).max(200) }).strict(),
  output: subagentListSchema,
});

export const subagentCountsRpc = defineRpc({
  name: "subagents.counts",
  input: z.object({ agentIds: z.array(z.string().min(1).max(200)).max(200) }).strict(),
  output: z.object({
    counts: z.record(z.string(), z.object({ total: z.number().int(), running: z.number().int() })),
  }),
});

export const transcriptToolSchema = z.object({
  name: z.string(),
  /** One-line description of the call. */
  summary: z.string(),
  /** Start of the tool's output, when it finished. */
  output: z.string().nullable(),
  failed: z.boolean(),
});

export const transcriptEntrySchema = z.object({
  index: z.number().int(),
  kind: z.enum(["task", "message", "response", "error"]),
  at: z.string().nullable(),
  text: z.string().nullable(),
  thinking: z.string().nullable(),
  tools: z.array(transcriptToolSchema),
  model: z.string().nullable(),
});
export type TranscriptEntry = z.infer<typeof transcriptEntrySchema>;

export const subagentArtifactInfoSchema = z.object({
  /** Relative path under the subagent's brain directory. */
  path: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  updatedAt: z.string(),
  isMarkdown: z.boolean(),
});
export type SubagentArtifactInfo = z.infer<typeof subagentArtifactInfoSchema>;

export const subagentDetailSchema = z.object({
  summary: subagentSummarySchema.nullable(),
  entries: z.array(transcriptEntrySchema),
  /** The report it sent to its parent, in full. */
  report: z.string().nullable(),
  /** Artifacts written by the subagent inside its brain directory. */
  artifacts: z.array(subagentArtifactInfoSchema),
  /** True when older entries were left out. */
  truncated: z.boolean(),
  /** Total transcript entries before truncation. */
  totalEntries: z.number().int().nonnegative().optional(),
});
export type SubagentDetail = z.infer<typeof subagentDetailSchema>;

export const subagentDetailRpc = defineRpc({
  name: "subagents.detail",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      subagentId: z.string().regex(/^[0-9a-f-]{36}$/i),
      /** When true, returns the full transcript without the 300-entry preview cap for export. */
      full: z.boolean().optional(),
    })
    .strict(),
  output: subagentDetailSchema,
});

export const artifactPathSchema = z.string().min(1).max(1024);

export const subagentArtifactRpc = defineRpc({
  name: "subagents.artifact",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      subagentId: z.string().regex(/^[0-9a-f-]{36}$/i),
      path: artifactPathSchema,
    })
    .strict(),
  output: z.object({
    path: z.string(),
    content: z.string(),
    truncated: z.boolean(),
    isMarkdown: z.boolean(),
    kind: z.enum(["markdown", "image", "code", "text", "binary"]).optional(),
    size: z.number().int().nonnegative().optional(),
    dataUri: z.string().nullable().optional(),
    tooLarge: z.boolean().optional(),
  }),
});

export const SUBAGENT_TIMELINE_KIND = "antigravity-subagent";
export const SUBAGENT_LIST_TIMELINE_KIND = "antigravity-subagents-check";
export const ASK_QUESTION_TIMELINE_KIND = "antigravity-ask-question";

export const subagentCardSchema = z.object({
  id: z.string(),
  role: z.string().nullable().optional(),
  type: z.string().nullable(),
  task: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type SubagentCard = z.infer<typeof subagentCardSchema>;

export const subagentCheckSchema = z.object({
  action: z.string(),
  /** States reported by that check, keyed by subagent id. */
  states: z.array(z.object({ id: z.string(), role: z.string().nullable(), state: z.string() })),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type SubagentCheck = z.infer<typeof subagentCheckSchema>;

export const askQuestionEntrySchema = z.object({
  question: z.string(),
  options: z.array(z.string()),
  multiSelect: z.boolean(),
});
export type AskQuestionEntry = z.infer<typeof askQuestionEntrySchema>;

export const askQuestionCardSchema = z.object({
  callId: z.string(),
  questions: z.array(askQuestionEntrySchema),
  output: z.string().nullable(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type AskQuestionCard = z.infer<typeof askQuestionCardSchema>;

// ---- Artifacts & Composer Attachments ------------------------------------------------------

export const artifactKindSchema = z.enum(["markdown", "image", "code", "text", "binary"]);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

export const agentArtifactInfoSchema = z.object({
  conversationId: z.string(),
  owner: z.enum(["main", "subagent"]),
  ownerLabel: z.string().nullable(),
  /** Relative path inside the conversation's brain directory. */
  path: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  updatedAt: z.string(),
  kind: artifactKindSchema,
  displayPath: z.string(),
});
export type AgentArtifactInfo = z.infer<typeof agentArtifactInfoSchema>;

export const listAgentArtifactsRpc = defineRpc({
  name: "artifacts.list",
  input: z.object({ agentId: z.string().min(1).max(200) }).strict(),
  output: z.object({
    conversationId: z.string().nullable(),
    items: z.array(agentArtifactInfoSchema),
    /** True when the listing hit per-scan limits or capped subagents and omitted older entries. */
    partial: z.boolean().optional(),
  }),
});

export const readAgentArtifactRpc = defineRpc({
  name: "artifacts.read",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      conversationId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
      path: artifactPathSchema,
    })
    .strict(),
  output: z.object({
    path: z.string(),
    displayPath: z.string(),
    kind: artifactKindSchema,
    size: z.number().int().nonnegative(),
    content: z.string().nullable(),
    dataUri: z.string().nullable(),
    truncated: z.boolean(),
    tooLarge: z.boolean(),
  }),
});

export const attachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().url(),
  text: z.string(),
  resourceType: z.string(),
});

export const searchArtifactsAttachmentRpc = defineRpc({
  name: "artifacts.search",
  input: z.object({
    query: z.string(),
    /** Optional active conversation IDs to prioritize (e.g. current workspace agents). */
    conversationIds: z.array(z.string()).max(200).optional(),
  }),
  output: z.object({
    items: z.array(attachmentItemSchema),
  }),
});

// ---- Native Tool Cards & Live Task Checklist -----------------------------------------------

export const stepStatusSchema = z.enum(["pending", "in_progress", "done", "skipped", "failed"]);
export type StepStatus = z.infer<typeof stepStatusSchema>;

export const agentStepSchema = z.object({
  title: z.string(),
  status: stepStatusSchema,
});
export type AgentStep = z.infer<typeof agentStepSchema>;

const updateStepsInput = z.array(agentStepSchema.extend({ title: z.string().trim().min(1) }).strict());

export function parseStrictUpdateSteps(raw: unknown): AgentStep[] | null {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const result = updateStepsInput.safeParse(raw);
  return result.success ? result.data : null;
}

export function parseUpdateStepsInput(input: unknown): AgentStep[] | null {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 1 || !Object.hasOwn(input, "steps")) return null;
  return parseStrictUpdateSteps((input as { steps: unknown }).steps);
}

export function isUpdateStepsSuccessOutput(output: unknown): boolean {
  if (output == null) return true;
  if (typeof output !== "string") return false;
  const body = output.trim().replace(/^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)+/, "").trim();
  return !body || body === "OK";
}

/** Bind a provider-issued call id to its normalized steps as a legacy Round 3 receipt check. */
export function updateStepsReceipt(callId: string, steps: readonly AgentStep[]): string {
  const text = JSON.stringify(steps);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return callId + "/" + (hash >>> 0).toString(36);
}

export const taskSnapshotSchema = z.object({
  planId: z.string(),
  revision: z.number().int().nonnegative(),
  steps: z.array(agentStepSchema),
});
export type TaskSnapshot = z.infer<typeof taskSnapshotSchema>;

export const UPDATE_STEPS_TIMELINE_KIND = "antigravity-update-steps";
export const COMPACT_TOOL_TIMELINE_KIND = "antigravity-compact-tool";

export const updateStepsCardSchema = z.object({
  coveredCalls: z.array(z.string()).optional(),
  counts: z.object({ total: z.number().int(), done: z.number().int(), failed: z.number().int() }).optional(),
  planId: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  callId: z.string().optional(),
  steps: z.array(agentStepSchema),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  error: z.string().nullable().optional(),
});
export type UpdateStepsCard = z.infer<typeof updateStepsCardSchema>;

export const compactToolCardSchema = z.object({
  tool: z.enum(["schedule", "run_workflow", "send_message"]),
  variant: z.enum(["cron", "timer", "default"]).optional(),
  expr: z.string().nullable().optional(),
  target: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  title: z.string().optional(),
  subtitle: z.string().nullable(),
  detail: z.string().nullable(),
  output: z.string().nullable(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type CompactToolCard = z.infer<typeof compactToolCardSchema>;

export const agentTasksRpc = defineRpc({
  name: "tasks.latest",
  input: z.object({ agentIds: z.array(z.string().min(1).max(200)).max(200) }).strict(),
  output: z.object({
    tasks: z.record(z.string(), taskSnapshotSchema.nullable()),
    /** Agent IDs whose transcript was temporarily unreadable; clients keep the previous confirmed snapshot. */
    unavailable: z.array(z.string()).optional(),
  }),
});

export const pendingQuestionInfoSchema = z.object({
  callId: z.string(),
  question: z.string(),
  count: z.number().int().positive(),
});
export type PendingQuestionInfo = z.infer<typeof pendingQuestionInfoSchema>;

/** Checks which Antigravity agents currently have an unanswered `ask_question` waiting at the tail. */
export const pendingQuestionsRpc = defineRpc({
  name: "questions.pending",
  input: z.object({ agentIds: z.array(z.string().min(1).max(200)).max(200) }).strict(),
  output: z.object({
    pending: z.record(z.string(), pendingQuestionInfoSchema.nullable()),
  }),
});

/**
 * The answer agy recorded for an `ask_question` call. When Paseo's own question card collects the
 * answer (ACP form elicitation), the tool call carries no output, so the summary card reads the
 * `A1: ...` lines from the transcript. `at` is the call's timeline time, to pick the right call when
 * the same questions were asked more than once.
 */
export const questionAnswerRpc = defineRpc({
  name: "questions.answer",
  input: z
    .object({
      agentId: z.string().min(1).max(200),
      questions: z.array(z.string().max(4000)).min(1).max(20),
      at: z.string().max(64),
    })
    .strict(),
  output: z.object({
    output: z.string().nullable(),
    /** True when the transcript shows the tool step already finished or a later step followed. */
    settled: z.boolean().optional(),
  }),
});

/** True when an account's latest runtime probe ended in a timeout error. */
export function isProbeTimedOut(
  status: { status: AccountSummary["status"]; statusDetail: string | null } | null | undefined,
): boolean {
  return status?.status === "error" && /did not answer within|timed? ?out/i.test(status.statusDetail ?? "");
}
