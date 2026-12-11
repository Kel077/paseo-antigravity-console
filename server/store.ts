import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  SYSTEM_ACCOUNT_ID,
  DEFAULT_CONSOLE_THEME,
  DEFAULT_HIDDEN_UI,
  backgroundRefreshModeSchema,
  consoleThemeIdSchema,
  defaultAccountIdSchema,
  fallbackStrategySchema,
  type ConsoleThemeId,
  type HiddenUi,
} from "../shared/contracts";
import { storeFile } from "./paths";

const storedAccountSchema = z.object({
  id: z.string().regex(/^a[0-9a-f]{8}$/),
  label: z.string(),
  createdAt: z.string(),
  email: z.string().nullable().default(null),
  /** Sign-in files found in the profile after the last sign-in, relative to the profile HOME. */
  credentialFiles: z.array(z.string()).default([]),
  /** Set when a sign-in landed outside the profile; the account is not launched while set. */
  unsafeDetail: z.string().nullable().default(null),
  /** Whether automatic fallback may switch turns onto this account. */
  fallbackEnabled: z.boolean().default(true),
  /** Optional short note/tag for this account. */
  note: z.string().nullable().default(null),
});

const storeSchema = z.object({
  version: z.literal(1).default(1),
  defaultAccountId: z.string().default(SYSTEM_ACCOUNT_ID),
  systemLabel: z.string().default("System sign-in"),
  systemEmail: z.string().nullable().default(null),
  systemFallbackEnabled: z.boolean().default(true),
  systemNote: z.string().nullable().default(null),
  /** Explicit display & fallback priority order of account ids (including "default"). */
  order: z.array(z.string()).default([]),
  accounts: z.array(storedAccountSchema).default([]),
  fallback: z
    .object({
      enabled: z.boolean().default(true),
      retries: z.number().int().min(0).max(3).default(2),
      strategy: fallbackStrategySchema.default("order"),
      preemptiveThreshold: z.number().min(0).max(0.5).default(0),
    })
    .default({ enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 }),
  backgroundRefresh: backgroundRefreshModeSchema.default("all"),
  /** Console screen theme; the plugin's own look, independent of Paseo's appearance. */
  consoleTheme: consoleThemeIdSchema.default(DEFAULT_CONSOLE_THEME),
  /** Composer pills and sidebar row the user chose to hide. */
  hiddenUi: z
    .object({
      account: z.boolean().default(false),
      context: z.boolean().default(false),
      sidebarUsage: z.boolean().default(false),
      speed: z.boolean().default(false),
      nativeContext: z.boolean().default(true),
    })
    .default({ ...DEFAULT_HIDDEN_UI }),
  /** True when the System sign-in slot is hidden from pickers, routing, and background probes. */
  systemHidden: z.boolean().default(false),
  /** Optional per-workspace default account overrides keyed by workspaceId. */
  workspaceDefaults: z.record(z.string(), defaultAccountIdSchema).default({}),
});

export type StoredAccount = z.infer<typeof storedAccountSchema>;
export type StoreData = z.infer<typeof storeSchema>;

/** Normalizes the priority order so every visible account id appears once. */
export function orderedAccountIds(
  data: Readonly<StoreData>,
  options?: { includeHiddenSystem?: boolean },
): string[] {
  const includeSystem = options?.includeHiddenSystem === true || !data.systemHidden;
  const valid = new Set<string>(
    includeSystem ? [SYSTEM_ACCOUNT_ID, ...data.accounts.map((account) => account.id)] : data.accounts.map((account) => account.id),
  );
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of data.order) {
    if (valid.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  if (includeSystem && !seen.has(SYSTEM_ACCOUNT_ID)) {
    seen.add(SYSTEM_ACCOUNT_ID);
    result.push(SYSTEM_ACCOUNT_ID);
  }
  for (const account of data.accounts) {
    if (!seen.has(account.id)) {
      seen.add(account.id);
      result.push(account.id);
    }
  }
  return result;
}

/** Console themes from the 0.5 preview builds, renamed to the shipped theme closest to each. */
const LEGACY_CONSOLE_THEMES: Readonly<Record<string, ConsoleThemeId>> = {
  "deep-space": "obsidian",
  "quantum-hud": "graphite-teal",
  "prism-daylight": "daylight",
};

/** Sanitizes parsed disk JSON field-by-field so one invalid optional field never discards the whole account list. */
function migrateLoadedStore(raw: unknown): { data: StoreData; unknownVersionError: Error | null } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("accounts.json root must be a JSON object");
  }
  const src = raw as Record<string, unknown>;
  const unknownVersionError = src.version !== undefined && src.version !== 1
    ? new Error("Unsupported accounts.json version. Accounts are read-only until the plugin is upgraded.")
    : null;
  const warnings: string[] = [];

  const sanitizeNote = (value: unknown, field: string): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      warnings.push(`${field} was not a string and was reset`);
      return null;
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > 80) {
      warnings.push(`${field} exceeded 80 chars and was truncated`);
      return trimmed.slice(0, 80);
    }
    return trimmed;
  };

  const accounts: StoredAccount[] = [];
  if (Array.isArray(src.accounts)) {
    for (let i = 0; i < src.accounts.length; i += 1) {
      const entry = src.accounts[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        warnings.push(`accounts[${i}] was malformed and skipped`);
        continue;
      }
      const item = entry as Record<string, unknown>;
      const sanitized = {
        id: item.id,
        label: typeof item.label === "string" && item.label.trim() ? item.label : "Account",
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
        email: typeof item.email === "string" ? item.email : null,
        credentialFiles: Array.isArray(item.credentialFiles)
          ? item.credentialFiles.filter((file): file is string => typeof file === "string")
          : [],
        unsafeDetail: item.unsafeDetail == null || typeof item.unsafeDetail === "string"
          ? item.unsafeDetail ?? null
          : "Account disabled: corrupted safety metadata in accounts.json",
        fallbackEnabled: item.fallbackEnabled === undefined || item.fallbackEnabled === true,
        note: sanitizeNote(item.note, `accounts[${i}].note`),
      };
      const parsed = storedAccountSchema.safeParse(sanitized);
      if (parsed.success) accounts.push(parsed.data);
      else warnings.push(`accounts[${i}] had an invalid id and was skipped`);
    }
  } else if (src.accounts !== undefined) {
    warnings.push("accounts was not an array and was reset");
  }

  const fbRaw =
    src.fallback && typeof src.fallback === "object" && !Array.isArray(src.fallback)
      ? (src.fallback as Record<string, unknown>)
      : { enabled: src.fallback === undefined };
  const enabled = fbRaw.enabled === undefined || fbRaw.enabled === true;
  if (fbRaw.enabled !== undefined && typeof fbRaw.enabled !== "boolean") {
    warnings.push("fallback.enabled was invalid and reset");
  }
  const retries =
    typeof fbRaw.retries === "number" && Number.isInteger(fbRaw.retries) && fbRaw.retries >= 0 && fbRaw.retries <= 3
      ? fbRaw.retries
      : 2;
  if (fbRaw.retries !== undefined && retries !== fbRaw.retries) {
    warnings.push("fallback.retries was out of range and reset");
  }
  const strategyResult = fallbackStrategySchema.safeParse(fbRaw.strategy);
  if (fbRaw.strategy !== undefined && !strategyResult.success) {
    warnings.push("fallback.strategy was invalid and reset");
  }
  const preemptiveThreshold =
    typeof fbRaw.preemptiveThreshold === "number" &&
    Number.isFinite(fbRaw.preemptiveThreshold) &&
    fbRaw.preemptiveThreshold >= 0 &&
    fbRaw.preemptiveThreshold <= 0.5
      ? fbRaw.preemptiveThreshold
      : 0;
  if (fbRaw.preemptiveThreshold !== undefined && preemptiveThreshold !== fbRaw.preemptiveThreshold) {
    warnings.push("fallback.preemptiveThreshold was out of range and reset");
  }

  const backgroundRefreshResult = backgroundRefreshModeSchema.safeParse(src.backgroundRefresh);
  if (src.backgroundRefresh !== undefined && !backgroundRefreshResult.success) {
    warnings.push("backgroundRefresh was invalid and reset");
  }

  const legacyConsoleTheme =
    typeof src.consoleTheme === "string" && Object.hasOwn(LEGACY_CONSOLE_THEMES, src.consoleTheme)
      ? LEGACY_CONSOLE_THEMES[src.consoleTheme]
      : undefined;
  const consoleThemeResult = consoleThemeIdSchema.safeParse(legacyConsoleTheme ?? src.consoleTheme);
  if (src.consoleTheme !== undefined && !consoleThemeResult.success) {
    warnings.push("consoleTheme was invalid and reset");
  }

  const hiddenUi: HiddenUi = { ...DEFAULT_HIDDEN_UI };
  if (src.hiddenUi !== undefined) {
    if (!src.hiddenUi || typeof src.hiddenUi !== "object" || Array.isArray(src.hiddenUi)) {
      warnings.push("hiddenUi was invalid and reset");
    } else {
      const rawHidden = src.hiddenUi as Record<string, unknown>;
      for (const key of ["account", "context", "sidebarUsage", "speed", "nativeContext"] as const) {
        const val = rawHidden[key];
        if (val === undefined) continue;
        if (typeof val === "boolean") hiddenUi[key] = val;
        else warnings.push(`hiddenUi.${key} was invalid and reset`);
      }
    }
  }

  let systemHidden = false;
  if (src.systemHidden !== undefined) {
    if (typeof src.systemHidden === "boolean") systemHidden = src.systemHidden;
    else warnings.push("systemHidden was invalid and reset");
  }

  const workspaceDefaults: Record<string, z.infer<typeof defaultAccountIdSchema>> = {};
  if (src.workspaceDefaults && typeof src.workspaceDefaults === "object" && !Array.isArray(src.workspaceDefaults)) {
    for (const [wsId, val] of Object.entries(src.workspaceDefaults as Record<string, unknown>)) {
      if (!wsId.trim()) continue;
      const parsed = defaultAccountIdSchema.safeParse(val);
      if (parsed.success) workspaceDefaults[wsId] = parsed.data;
      else warnings.push(`workspaceDefaults[${wsId}] was invalid and skipped`);
    }
  } else if (src.workspaceDefaults !== undefined) {
    warnings.push("workspaceDefaults was invalid and reset");
  }

  const normalized = storeSchema.parse({
    defaultAccountId: typeof src.defaultAccountId === "string" && src.defaultAccountId ? src.defaultAccountId : SYSTEM_ACCOUNT_ID,
    systemLabel: typeof src.systemLabel === "string" && src.systemLabel.trim() ? src.systemLabel : "System sign-in",
    systemEmail: typeof src.systemEmail === "string" ? src.systemEmail : null,
    systemFallbackEnabled: src.systemFallbackEnabled === undefined || src.systemFallbackEnabled === true,
    systemNote: sanitizeNote(src.systemNote, "systemNote"),
    order: Array.isArray(src.order) ? src.order.filter((id): id is string => typeof id === "string") : [],
    accounts,
    fallback: {
      enabled,
      retries,
      strategy: strategyResult.success ? strategyResult.data : "order",
      preemptiveThreshold,
    },
    backgroundRefresh: backgroundRefreshResult.success ? backgroundRefreshResult.data : "all",
    consoleTheme: consoleThemeResult.success ? consoleThemeResult.data : DEFAULT_CONSOLE_THEME,
    hiddenUi,
    systemHidden,
    workspaceDefaults,
  });

  if (warnings.length > 0) {
    console.warn(`antigravity-accounts: sanitized accounts.json (${warnings.join("; ")})`);
  }
  return { data: normalized, unknownVersionError };
}

/** Persists the account list (never credentials) in the plugin's data directory. */
export class AccountStore {
  private data: StoreData = storeSchema.parse({});
  private loaded: Promise<void> | null = null;
  private loadComplete = false;
  private readOnlyError: Error | null = null;
  private writing: Promise<void> = Promise.resolve();
  private writeSeq = 0;
  private readonly filePath: () => string;

  constructor(filePath: () => string = storeFile) {
    this.filePath = filePath;
  }

  private async writePrimaryAtomic(file: string, next: StoreData): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${Date.now()}.${++this.writeSeq}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, file);
  }

  private async tryRestoreBackup(file: string): Promise<"restored" | "missing" | "corrupt" | "io-error"> {
    let bakRaw: string;
    try {
      bakRaw = await fs.readFile(`${file}.bak`, "utf8");
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return "missing";
      // Backup exists (or cannot be inspected due to EACCES/EIO): never reset to writable empty state and overwrite it.
      this.data = storeSchema.parse({});
      this.readOnlyError = new Error(
        `Could not read accounts.json.bak (${code ?? "I/O error"}). Accounts are read-only until file access is restored.`,
      );
      console.error("antigravity-accounts: could not read accounts.json.bak; entering read-only mode", error);
      return "io-error";
    }
    try {
      const restored = migrateLoadedStore(JSON.parse(bakRaw));
      this.data = restored.data;
      this.readOnlyError = restored.unknownVersionError;
      if (!restored.unknownVersionError) {
        // Persist restored backup back to the primary file so a subsequent restart without writes never sees ENOENT.
        await this.writePrimaryAtomic(file, restored.data).catch((err) => {
          console.error("antigravity-accounts: restored accounts.json.bak in memory but failed to rewrite accounts.json", err);
        });
      }
      console.warn("antigravity-accounts: restored accounts.json from accounts.json.bak");
      return "restored";
    } catch (parseError) {
      console.error("antigravity-accounts: accounts.json.bak could not be parsed", parseError);
      return "corrupt";
    }
  }

  async load(): Promise<StoreData> {
    this.loaded ??= (async () => {
      const file = this.filePath();
      let raw: string;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ENOENT") {
          const restored = await this.tryRestoreBackup(file);
          if (restored === "restored" || restored === "io-error") {
            this.loadComplete = true;
            return;
          }
          this.data = storeSchema.parse({});
          this.readOnlyError = null;
          this.loadComplete = true;
          return;
        }
        // Transient/permission I/O failure: NEVER rename or allow overwriting the existing index.
        this.data = storeSchema.parse({});
        this.readOnlyError = new Error(
          `Could not read accounts.json (${code ?? "I/O error"}). Accounts are read-only until file access is restored.`,
        );
        console.error("antigravity-accounts: could not read accounts.json; entering read-only mode", error);
        this.loadComplete = true;
        return;
      }

      try {
        const migrated = migrateLoadedStore(JSON.parse(raw));
        this.data = migrated.data;
        this.readOnlyError = migrated.unknownVersionError;
      } catch (parseError) {
        const backup = `${file}.corrupt-${Date.now()}`;
        let backedUp = false;
        try {
          await fs.rename(file, backup);
          backedUp = true;
          console.error(`antigravity-accounts: accounts.json was corrupted, moved to ${backup}`, parseError);
        } catch (renameError) {
          console.error("antigravity-accounts: accounts.json was corrupted and backup rename failed; entering read-only mode", renameError);
        }
        if (!backedUp) {
          this.data = storeSchema.parse({});
          this.readOnlyError = new Error(
            "accounts.json is corrupted and could not be backed up. Accounts are read-only until fixed manually.",
          );
          this.loadComplete = true;
          return;
        }
        // Try restoring from the last known-good rotating backup and persisting it before resetting to empty.
        const restored = await this.tryRestoreBackup(file);
        if (restored !== "restored" && restored !== "io-error") {
          this.data = storeSchema.parse({});
          this.readOnlyError = null;
        }
      }
      this.loadComplete = true;
    })();
    await this.loaded;
    return this.data;
  }

  assertWritable(): void {
    if (this.readOnlyError) throw this.readOnlyError;
  }

  readOnlyReason(): string | null {
    return this.readOnlyError?.message ?? null;
  }

  isWritable(): boolean {
    return this.loadComplete && this.readOnlyError === null;
  }

  readonlyData(): Readonly<StoreData> {
    return this.data;
  }

  snapshot(): StoreData {
    return structuredClone(this.data);
  }

  get(accountId: string): StoredAccount | undefined {
    return this.data.accounts.find((account) => account.id === accountId);
  }

  /** Applies a change and writes the file atomically. Changes are serialized. */
  async update<T>(change: (data: StoreData) => T): Promise<T> {
    await this.load();
    this.assertWritable();
    const run = this.writing.then(async () => {
      this.assertWritable();
      const draft = structuredClone(this.data);
      const result = change(draft);
      const next = storeSchema.parse(draft);
      const file = this.filePath();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      // Keep a rotating backup of the previous valid index before replacing it.
      const bakTemp = `${file}.bak.${process.pid}.${++this.writeSeq}.tmp`;
      await fs
        .copyFile(file, bakTemp)
        .then(() => fs.chmod(bakTemp, 0o600).catch(() => undefined))
        .then(() => fs.rename(bakTemp, `${file}.bak`))
        .catch(() => fs.rm(bakTemp, { force: true }).catch(() => undefined));
      const temp = `${file}.${process.pid}.${Date.now()}.${++this.writeSeq}.tmp`;
      await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temp, file);
      this.data = next;
      return result;
    });
    this.writing = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  newAccountId(): string {
    for (;;) {
      const id = `a${randomBytes(4).toString("hex")}`;
      if (!this.get(id)) return id;
    }
  }
}
