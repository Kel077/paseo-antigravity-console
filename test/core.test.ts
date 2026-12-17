import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ACCOUNT_METADATA_KEY,
  CREATED_MODEL_METADATA_KEY,
  CREATED_REDIRECT_METADATA_KEY,
  DEFAULT_HIDDEN_UI,
  PENDING_ACCOUNT_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountsStateSchema,
  groupForPool,
  isOrchestratorModel,
  quotaPoolForModel,
  setConsoleThemeRpc,
  setHiddenUiRpc,
  setSystemHiddenRpc,
  type QuotaGroup,
} from "../shared/contracts";
import { AccountHistory } from "../server/accountHistory";
import {
  commandEnv,
  ensureNoBrowserBin,
  probeAccountIdentity,
  probeLogFile,
  redactDetail,
  selectRecentLogNames,
} from "../server/agy";
import { AccountService, evaluateSystemIdentityChange, findSystemDuplicateOf, normalizeAccountEmail } from "../server/accounts";
import { FallbackController, classify, exhausted, resetOfExhausted } from "../server/fallback";
import {
  PendingSwitches,
  blocksOpenWithoutHealthyAccount,
  countActiveAgentsOnAccount,
  openModelFromSnapshot,
  previewAccountRemoval,
  registerHooks,
} from "../server/hooks";
import { EXECUTOR_FAMILIES } from "../server/orchestrator";
import { PricingStore } from "../server/pricing";
import { isSafeDeletableCredentialPath } from "../server/profile";
import { decode, int, text } from "../server/protobuf";
import { SignInManager } from "../server/signin";
import { buildCalendarBins } from "../server/stats";
import { AccountStore, orderedAccountIds } from "../server/store";
import { createUsageSource } from "../server/usage";
import { hostAnswersQuestion, resolutionFromToolOutput, turnContinuedPastQuestion } from "../client/questionModel";
import { pickBestLocal } from "../client/quota";
import {
  askQuestionAnswerFromRows,
  askQuestionResolutionFromRows,
  parseSubagentDescriptorJson,
  parseSwarmAddOutput,
  parseSwarmMembersJson,
  tailPendingQuestionFromRows,
} from "../server/subagents";

test("shared/contracts: quotaPoolForModel & groupForPool isolate argon from gemini", () => {
  assert.equal(quotaPoolForModel("gemini-4-neon-high"), "gemini");
  assert.equal(quotaPoolForModel("gemini-4-argon-high"), "argon");
  assert.equal(quotaPoolForModel("antigravity/gemini-4-argon"), "argon");
  assert.equal(quotaPoolForModel("claude-opus-5-5"), "third-party");
  assert.equal(quotaPoolForModel("gpt-6.2-astra"), "third-party");
  assert.equal(quotaPoolForModel(null), "gemini");
  assert.equal(isOrchestratorModel("antigravity/gemini-pro-orchestrator-v1"), true);
  assert.equal(isOrchestratorModel("gemini-4-neon-high"), false);

  const groups: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null, disabled: false }] },
    { name: "Gemini 4 Argon", buckets: [{ id: "a5h", name: "5h", window: "5h", remainingFraction: 0.1, resetTime: null, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c5h", name: "5h", window: "5h", remainingFraction: 0.5, resetTime: null, disabled: false }] },
  ];
  assert.equal(groupForPool(groups, "gemini")?.name, "Gemini");
  assert.equal(groupForPool(groups, "argon")?.name, "Gemini 4 Argon");
  assert.equal(groupForPool(groups, "third-party")?.name, "Claude / GPT");
  // When an account has no dedicated Argon group, safely falls back to the general Gemini group.
  assert.equal(groupForPool([groups[0]!], "argon")?.name, "Gemini");
});

test("server/protobuf: decode handles valid fields and rejects truncated fixed64/fixed32 safely", () => {
  const valid = new Uint8Array([0x08, 0x2a, 0x12, 0x02, 0x6f, 0x6b]);
  const decoded = decode(valid);
  assert.equal(int(decoded, 1), 42);
  assert.equal(text(decoded, 2), "ok");

  // Field 1 varint = 7, followed by truncated fixed64 (wireType 1, tag 0x11) with only 3 trailing bytes
  const truncated64 = new Uint8Array([0x08, 0x07, 0x11, 0x01, 0x02, 0x03]);
  assert.equal(decode(truncated64), null);

  // Field 1 varint = 9, followed by truncated fixed32 (wireType 5, tag 0x1d) with only 2 trailing bytes
  const truncated32 = new Uint8Array([0x08, 0x09, 0x1d, 0xaa, 0xbb]);
  assert.equal(decode(truncated32), null);
});

test("server/fallback: classify avoids false quota/auth cooldowns on capacity or bare 403", () => {
  // Capacity 429 must be transient, never quota
  assert.equal(classify("HTTP 429: Model capacity exhausted, please retry later"), "transient");
  assert.equal(classify("429 Too Many Requests: server overloaded due to high demand"), "transient");
  assert.equal(classify("MODEL_CAPACITY_EXHAUSTED"), "transient");
  // Genuine quota exhaustion
  assert.equal(classify("RESOURCE_EXHAUSTED: You have exceeded your quota"), "quota");
  assert.equal(classify("Rate limit reached for gemini-4-neon"), "quota");
  // Bare 403 or tool-level permission denied must NOT cool down account as auth
  assert.equal(classify("HTTP 403 Forbidden: permission denied reading /etc/secret"), "error");
  assert.equal(classify("EACCES: permission denied"), "error");
  // Genuine credential / auth failure
  assert.equal(classify("UNAUTHENTICATED: oauth token expired"), "auth");
  assert.equal(classify("invalid_grant: please sign in again"), "auth");

  // Pool exhaustion checks respect argon separately from gemini
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const quota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
    { name: "Gemini 4 Argon", buckets: [{ id: "a", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];
  assert.equal(exhausted(quota, "gemini"), false);
  assert.equal(exhausted(quota, "argon"), true);
  assert.equal(resetOfExhausted(quota, "argon"), Date.parse(future));
});

test("server/agy: selectRecentLogNames orders by timestamp and redactDetail masks secrets", () => {
  const names = [
    "cli-20260101_000001.log",
    "acp-server-20261201_120500-991.log",
    "cli-20261130_235959.log",
    "random.txt",
    "acp-login-abc.log",
    "paseo-probe.log",
    "cli-20261201_120600.log",
  ];
  const picked = selectRecentLogNames(names, 3);
  assert.deepEqual(picked, [
    "paseo-probe.log",
    "cli-20261201_120600.log",
    "acp-server-20261201_120500-991.log",
    "acp-login-abc.log",
  ]);
  assert.ok(!picked.includes("random.txt"));
  assert.ok(!picked.includes("cli-20260101_000001.log"));

  const raw = "Authorization: Bearer ya29.a0AfH6SMC_SECRET_TOKEN&code=4/0AX4XfWhSECRET&client_secret=supersecret";
  const redacted = redactDetail(raw);
  assert.ok(!redacted.includes("ya29.a0AfH6SMC_SECRET_TOKEN"));
  assert.ok(!redacted.includes("4/0AX4XfWhSECRET"));
  assert.ok(!redacted.includes("supersecret"));
});

test("server/store: AccountStore rotates .bak, recovers corrupt JSON, and refuses overwrite on read I/O error", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-store-test-"));
  try {
    const file = path.join(dir, "accounts.json");
    const store = new AccountStore(() => file);
    await store.load();
    await store.update((data) => {
      data.workspaceDefaults["wks_1"] = "auto";
      data.accounts.push({
        id: "a12345678",
        label: "Work",
        createdAt: new Date().toISOString(),
        email: null,
        unsafeDetail: null,
        note: null,
        fallbackEnabled: true,
        credentialFiles: [],
      });
    });
    // Second update rotates the previous valid index into .bak
    await store.update((data) => {
      data.workspaceDefaults["wks_2"] = "a12345678";
    });
    const bakExists = await fs.stat(`${file}.bak`).then(() => true, () => false);
    assert.equal(bakExists, true);

    // Corrupt primary file and reload with a fresh store instance
    await fs.writeFile(file, "{not-valid-json", "utf8");
    const recovered = new AccountStore(() => file);
    const loaded = await recovered.load();
    assert.equal(loaded.accounts.some((a) => a.id === "a12345678"), true);
    assert.equal(loaded.workspaceDefaults["wks_1"], "auto");
    const entries = await fs.readdir(dir);
    assert.ok(entries.some((name) => name.startsWith("accounts.json.corrupt-")));

    // Reloading a second time immediately WITHOUT any write must still preserve the recovered index
    const restarted = new AccountStore(() => file);
    const reloaded = await restarted.load();
    assert.equal(reloaded.accounts.some((a) => a.id === "a12345678"), true);
    assert.equal(reloaded.workspaceDefaults["wks_1"], "auto");

    // Removing the primary file while .bak exists must also restore and persist the primary file
    await fs.rm(file);
    const fromBak = new AccountStore(() => file);
    const restoredFromBak = await fromBak.load();
    assert.equal(restoredFromBak.workspaceDefaults["wks_1"], "auto");
    assert.equal(await fs.stat(file).then(() => true, () => false), true);

    // Non-ENOENT read error (EISDIR) must lock read-only without wiping or renaming target
    const badPath = path.join(dir, "is-a-directory");
    await fs.mkdir(badPath);
    const roStore = new AccountStore(() => badPath);
    await roStore.load();
    await assert.rejects(
      () => roStore.update((data) => { data.defaultAccountId = "auto"; }),
      /read-only|EISDIR|could not read/i,
    );
    const stillDir = await fs.stat(badPath).then((s) => s.isDirectory(), () => false);
    assert.equal(stillDir, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/store: consoleTheme defaults to host, persists across reloads, migrates preview names, and heals invalid values", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-store-theme-test-"));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const file = path.join(dir, "accounts.json");
    const store = new AccountStore(() => file);
    assert.equal((await store.load()).consoleTheme, "host");

    await store.update((data) => {
      data.consoleTheme = "graphite-teal";
      data.defaultAccountId = "a1234abcd";
      data.workspaceDefaults["wks_theme"] = "auto";
      data.accounts.push({
        id: "a1234abcd",
        label: "Work",
        createdAt: new Date().toISOString(),
        email: "work@example.com",
        unsafeDetail: null,
        note: "Main",
        fallbackEnabled: true,
        credentialFiles: [],
      });
    });
    assert.equal((await new AccountStore(() => file).load()).consoleTheme, "graphite-teal");

    await store.update((data) => {
      data.consoleTheme = "host";
    });
    assert.equal((await new AccountStore(() => file).load()).consoleTheme, "host");

    // An accounts.json written before console themes existed loads the default quietly.
    const legacy = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
    delete legacy.consoleTheme;
    await fs.writeFile(file, JSON.stringify(legacy), "utf8");
    warnings.length = 0;
    assert.equal((await new AccountStore(() => file).load()).consoleTheme, "host");
    assert.equal(warnings.length, 0, warnings.join("\n"));

    // Theme names from the preview builds map to their successors without a warning.
    for (const [previous, current] of [
      ["prism-daylight", "daylight"],
      ["quantum-hud", "graphite-teal"],
      ["deep-space", "obsidian"],
    ] as const) {
      await fs.writeFile(file, JSON.stringify({ ...legacy, consoleTheme: previous }), "utf8");
      const migrated = await new AccountStore(() => file).load();
      assert.equal(migrated.consoleTheme, current, previous);
      assert.deepEqual(migrated.accounts.map((account) => account.id), ["a1234abcd"]);
    }
    assert.equal(warnings.length, 0, warnings.join("\n"));

    // An unknown theme is reset without touching anything else in the index.
    await fs.writeFile(file, JSON.stringify({ ...legacy, consoleTheme: "neon-noir" }), "utf8");
    const healed = new AccountStore(() => file);
    const data = await healed.load();
    assert.equal(data.consoleTheme, "host");
    assert.equal(healed.readOnlyReason(), null);
    assert.deepEqual(data.accounts.map((account) => [account.id, account.email, account.note]), [["a1234abcd", "work@example.com", "Main"]]);
    assert.equal(data.defaultAccountId, "a1234abcd");
    assert.equal(data.workspaceDefaults["wks_theme"], "auto");
    assert.ok(warnings.some((line) => line.includes("consoleTheme was invalid and reset")));
  } finally {
    console.warn = originalWarn;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("shared/contracts: console theme state defaults and RPC input validation", () => {
  const state = accountsStateSchema.parse({
    accounts: [],
    defaultAccountId: "default",
    resolvedDefaultAccountId: null,
    agyPath: null,
    agyVersion: null,
    problems: [],
    fallback: { enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 },
    backgroundRefresh: "all",
    hiddenUi: DEFAULT_HIDDEN_UI,
    systemHidden: false,
    canHideSystem: false,
    systemDuplicateOf: null,
    revision: 0,
  });
  assert.equal(state.consoleTheme, "host");
  for (const theme of ["host", "obsidian", "slate", "graphite-teal", "daylight"] as const) {
    assert.equal(setConsoleThemeRpc.input.parse({ theme }).theme, theme);
  }
  // Preview names are only migrated on disk; clients must send a current id.
  assert.equal(setConsoleThemeRpc.input.safeParse({ theme: "deep-space" }).success, false);
  assert.equal(setConsoleThemeRpc.input.safeParse({ theme: "neon-noir" }).success, false);
  assert.equal(setConsoleThemeRpc.input.safeParse({ theme: "daylight", extra: true }).success, false);
});

test("server/pricing: PricingStore serializes writes, recovers from .bak across restarts, and locks higher schema versions read-only", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-pricing-test-"));
  try {
    const file = path.join(dir, "pricing.json");
    const store = new PricingStore(() => file);
    await Promise.all([
      store.update({ key: "Model-Alpha ", rates: { input: 1, cached: 0.1, output: 2 } }),
      store.update({ key: "model-beta", rates: { input: 3, cached: 0.3, output: 6 } }),
      store.update({ key: "model-gamma", rates: { input: 5, cached: 0.5, output: 10 } }),
    ]);
    const fresh = new PricingStore(() => file);
    const overrides = await fresh.overridesOnly();
    assert.equal(overrides["model-alpha"]?.input, 1);
    assert.equal(overrides["model-beta"]?.input, 3);
    assert.equal(overrides["model-gamma"]?.input, 5);

    // Corrupt primary file, recover from .bak, then restart immediately without writing
    await fs.writeFile(file, "{broken", "utf8");
    const recovered = new PricingStore(() => file);
    await recovered.load();
    assert.equal(Object.keys(recovered.snapshot()).length >= 2, true);
    const restarted = new PricingStore(() => file);
    await restarted.load();
    assert.equal(Object.keys(restarted.snapshot()).length >= 2, true);

    // Future schema version must lock read-only and never rename/wipe pricing.json
    const futureFile = path.join(dir, "pricing-future.json");
    await fs.writeFile(futureFile, JSON.stringify({ version: 2, overrides: {} }), "utf8");
    const futureStore = new PricingStore(() => futureFile);
    await futureStore.load();
    await assert.rejects(
      () => futureStore.update({ key: "model-x", rates: { input: 1, cached: 0.1, output: 2 } }),
      /newer schema version/i,
    );
    assert.equal(await fs.stat(futureFile).then(() => true, () => false), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/agy: probeLogFile refuses symlink targets/dirs and truncates oversized regular files safely", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-probe-log-test-"));
  try {
    const logDir = path.join(dir, "probe-logs");
    await fs.mkdir(logDir, { recursive: true });
    const victim = path.join(dir, "victim.txt");
    const bigPayload = "X".repeat(300 * 1024);
    await fs.writeFile(victim, bigPayload, "utf8");
    const symlinkLog = path.join(logDir, "a12345678.log");
    await fs.symlink(victim, symlinkLog);

    const refused = await probeLogFile("a12345678", dir);
    assert.equal(refused, null);
    assert.equal((await fs.stat(victim)).size, bigPayload.length);

    // Regular oversized log file gets safely truncated to 0
    const regularLog = path.join(logDir, "default.log");
    await fs.writeFile(regularLog, bigPayload, "utf8");
    const allowed = await probeLogFile("default", dir);
    assert.equal(allowed, regularLog);
    assert.equal((await fs.stat(regularLog)).size, 0);

    // Symlinked probe-logs directory must also be rejected
    const badBase = path.join(dir, "bad-base");
    await fs.mkdir(badBase, { recursive: true });
    await fs.symlink(logDir, path.join(badBase, "probe-logs"));
    assert.equal(await probeLogFile("default", badBase), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/fallback: Orchestrator pools, unknown probe timeout skip, and final health timeout consistency", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const fullQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
  ];
  const claudeExhaustedQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.95, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];

  const accounts = [
    {
      id: "default",
      label: "System",
      kind: "system" as const,
      isDefaultForNewAgents: true,
      status: "signed-in" as const,
      email: "sys@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: claudeExhaustedQuota,
      createdAt: null,
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a00000001",
      label: "SlowUnknown",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "unknown" as const,
      email: null,
      plan: null,
      statusDetail: null,
      checkedAt: null,
      quota: null,
      createdAt: new Date().toISOString(),
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a00000002",
      label: "HealthyBackup",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "backup@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: fullQuota,
      createdAt: new Date().toISOString(),
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
  ];

  let hangHasSignInFile = false;
  const mockService = {
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: accounts.slice(1).map((a) => ({ id: a.id, unsafeDetail: null, fallbackEnabled: true })),
        order: accounts.map((a) => a.id),
      }),
      get: (id: string) => (id === "default" ? undefined : { id, unsafeDetail: null, fallbackEnabled: true }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => accounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: (id: string) => accounts.find((a) => a.id === id)?.status ?? "unknown",
    knownQuota: (id: string) => accounts.find((a) => a.id === id)?.quota ?? null,
    normalizedEmailOf: (id: string) => normalizeAccountEmail(accounts.find((a) => a.id === id)?.email),
    cachedAccountsSnapshot: () => accounts,
    state: async () => ({ accounts, revision: 1 }),
    assertAccountOpenable() {},
    hasSignInFile: async () => {
      if (hangHasSignInFile) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      return true;
    },
    refreshOne: async (id: string) => {
      if (id === "a00000001") {
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    },
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(
    mockService as never,
    pending,
    {
      supportsModel: () => true,
    },
  );

  // 1) Orchestrator with Claude executor exhausted must verify as "quota" (third-party), NOT downgrade to transient
  const verified = await (controller as unknown as {
    verifyFailureReason: (
      accountId: string,
      model: string | null | undefined,
      initial: "quota" | "transient" | "auth" | "error",
      errorText?: string,
    ) => Promise<{ reason: string; exhaustedPools: string[] }>;
  }).verifyFailureReason("default", "antigravity/gemini-pro-orchestrator-v1", "quota", "429 RESOURCE_EXHAUSTED");
  assert.equal(verified.reason, "quota");
  assert.deepEqual(verified.exhaustedPools, ["third-party"]);

  // 2) Capacity-worded 429 on an actually exhausted pool must still upgrade back to "quota"
  const capVerified = await (controller as unknown as {
    verifyFailureReason: (
      accountId: string,
      model: string | null | undefined,
      initial: "quota" | "transient" | "auth" | "error",
      errorText?: string,
    ) => Promise<{ reason: string; exhaustedPools: string[] }>;
  }).verifyFailureReason("default", "claude-sonnet-5-5", "transient", "429 capacity exhausted");
  assert.equal(capVerified.reason, "quota");
  assert.deepEqual(capVerified.exhaustedPools, ["third-party"]);

  // 3) Slow unknown candidate times out -> skipped as probe-timeout, selects subsequent known-healthy candidate
  const picked = await (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string,
      tried: ReadonlySet<string>,
      model: string,
      strategy: "order",
      options: { budgetMs: number },
    ) => Promise<{ id: string | null; timedOut: boolean; decision?: { chosenId: string | null; timedOut: boolean; candidates: Array<{ accountId: string; reason: string }> } }>;
  }).pickHealthyNextDetailed("default", new Set(["default"]), "gemini-4-neon-high", "order", { budgetMs: 600 });
  assert.equal(picked.id, "a00000002");
  assert.equal(picked.timedOut, true);
  assert.equal(picked.decision?.candidates.find((c) => c.accountId === "a00000001")?.reason, "probe-timeout");

  // 4) Final health check timeout clears chosenId and marks timedOut=true consistently
  hangHasSignInFile = true;
  const timedOutPick = await (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string,
      tried: ReadonlySet<string>,
      model: string,
      strategy: "order",
      options: { budgetMs: number },
    ) => Promise<{ id: string | null; timedOut: boolean; decision?: { chosenId: string | null; timedOut: boolean; candidates: Array<{ accountId: string; reason: string }> } }>;
  }).pickHealthyNextDetailed("default", new Set(["default", "a00000001"]), "gemini-4-neon-high", "order", { budgetMs: 250 });
  assert.equal(timedOutPick.id, null);
  assert.equal(timedOutPick.timedOut, true);
  assert.equal(timedOutPick.decision?.chosenId, null);
  assert.equal(timedOutPick.decision?.timedOut, true);
  assert.equal(timedOutPick.decision?.candidates.find((c) => c.accountId === "a00000002")?.reason, "probe-timeout");

  controller.dispose();
  await pending.dispose();
});

test("server/fallback: Orchestrator always uses built-in unknown roles independent of settings.json", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const claudeExhaustedGeminiHealthy: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.85, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];
  const geminiExhaustedClaudeHealthy: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
  ];
  const bothExhausted: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
    { name: "Claude / GPT", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];

  const accounts = [
    {
      id: "default",
      label: "Default",
      kind: "system" as const,
      isDefaultForNewAgents: true,
      status: "signed-in" as const,
      email: "a@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: claudeExhaustedGeminiHealthy,
      createdAt: null,
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a10000001",
      label: "ClaudeOnly",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "b@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: geminiExhaustedClaudeHealthy,
      createdAt: new Date().toISOString(),
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a10000002",
      label: "BothEmpty",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "c@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: bothExhausted,
      createdAt: new Date().toISOString(),
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
  ];

  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: accounts.slice(1).map((a) => ({ id: a.id, unsafeDetail: null, fallbackEnabled: true })),
        order: accounts.map((a) => a.id),
      }),
      get: (id: string) => (id === "default" ? undefined : { id, unsafeDetail: null, fallbackEnabled: true }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => accounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: (id: string) => accounts.find((a) => a.id === id)?.status ?? "unknown",
    knownQuota: (id: string) => accounts.find((a) => a.id === id)?.quota ?? null,
    normalizedEmailOf: (id: string) => normalizeAccountEmail(accounts.find((a) => a.id === id)?.email),
    cachedAccountsSnapshot: () => accounts,
    state: async () => ({
      accounts,
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, {
    supportsModel: () => true,
  });

  // 1) Built-in unknown roles + Claude exhausted (Gemini 85% healthy) must NOT block healthOf or isEligible
  assert.equal(await controller.healthOf("default", "antigravity/gemini-pro-orchestrator-v1"), null);
  assert.equal(controller.isEligible("default", "antigravity/gemini-pro-orchestrator-v1"), true);
  assert.equal(controller.remainingQuota("default", "antigravity/gemini-pro-orchestrator-v1"), 0.85);
  // Built-in unknown roles + Gemini healthy + Claude exhausted + explicit capacity 429 must stay "transient"
  const capRes = await (controller as unknown as {
    verifyFailureReason: (
      accountId: string,
      model: string,
      initial: "transient" | "quota",
      errorText?: string,
    ) => Promise<{ reason: string }>;
  }).verifyFailureReason("default", "antigravity/gemini-pro-orchestrator-v1", "transient", "429 Model capacity exhausted");
  assert.equal(capRes.reason, "transient");
  // Built-in unknown roles + BOTH pools exhausted must block
  assert.equal(await controller.healthOf("a10000002", "antigravity/gemini-pro-orchestrator-v1"), "quota");

  // Built-in unknown roles + Gemini 0% + Claude healthy-but-cooling must block both healthOf and isEligible
  (controller as unknown as {
    setCooldown: (id: string, pool: "third-party", until: number, reason: "quota") => void;
  }).setCooldown("a10000001", "third-party", Date.now() + 60_000, "quota");
  assert.equal(await controller.healthOf("a10000001", "antigravity/gemini-pro-orchestrator-v1"), "quota");
  assert.equal(controller.isEligible("a10000001", "antigravity/gemini-pro-orchestrator-v1"), false);
  controller.clearCooldown("a10000001");

  // 2) Built-in unknown roles + Gemini 0% / Claude 80% remains healthy, eligible, and selectable (pool reported as "unknown")
  assert.equal(await controller.healthOf("a10000001", "antigravity/gemini-pro-orchestrator-v1"), null);
  assert.equal(controller.isEligible("a10000001", "antigravity/gemini-pro-orchestrator-v1"), true);
  assert.equal(controller.remainingQuota("a10000001", "antigravity/gemini-pro-orchestrator-v1"), 0.8);
  assert.equal(
    await controller.pickHealthyNext("default", new Set(["default"]), "antigravity/gemini-pro-orchestrator-v1", "order"),
    "a10000001",
  );
  const preview = await controller.previewRouting("antigravity/gemini-pro-orchestrator-neon");
  assert.equal(preview.pool, "unknown");
  assert.equal(preview.chosenId, "default");

  controller.dispose();
  await pending.dispose();
});

test("server/fallback: error-timeout probe skips ahead to healthy backup and hasSignInFile respects tight budget", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const fullQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
  ];
  let status1: "unknown" | "error" = "unknown";
  let timedOut1 = false;
  let slowTokenCheck = false;
  const makeAccounts = () => [
    {
      id: "default", label: "Current", kind: "system" as const, isDefaultForNewAgents: true,
      status: "signed-in" as const, email: null, plan: null, statusDetail: null, checkedAt: new Date().toISOString(),
      quota: fullQuota, createdAt: null, usable: true, fallbackEnabled: true, cooldowns: [],
      note: null, supportedModels: null,
    },
    {
      id: "a20000001", label: "TimeoutErrorProfile", kind: "profile" as const, isDefaultForNewAgents: false,
      status: status1, email: null, plan: null, statusDetail: timedOut1 ? "agy did not answer within 5s" : null,
      checkedAt: timedOut1 ? new Date().toISOString() : null, quota: null, createdAt: new Date().toISOString(),
      usable: true, fallbackEnabled: true, cooldowns: [], note: null, supportedModels: null,
    },
    {
      id: "a20000002", label: "KnownHealthy", kind: "profile" as const, isDefaultForNewAgents: false,
      status: "signed-in" as const, email: null, plan: null, statusDetail: null, checkedAt: new Date().toISOString(),
      quota: fullQuota, createdAt: new Date().toISOString(), usable: true, fallbackEnabled: true, cooldowns: [],
      note: null, supportedModels: null,
    },
  ];
  const mockService = {
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: [{ id: "a20000001", unsafeDetail: null, fallbackEnabled: true }, { id: "a20000002", unsafeDetail: null, fallbackEnabled: true }],
        order: ["default", "a20000001", "a20000002"],
      }),
      get: (id: string) => (id === "default" ? undefined : { id, unsafeDetail: null, fallbackEnabled: true }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => id,
    knownStatus: (id: string) => (id === "a20000001" ? status1 : "signed-in"),
    knownQuota: (id: string) => (id === "a20000001" ? null : fullQuota),
    normalizedEmailOf: () => null,
    cachedAccountsSnapshot: makeAccounts,
    state: async () => ({ accounts: makeAccounts(), revision: 1 }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: (id: string) => id === "a20000001" && timedOut1,
    hasSignInFile: async () => {
      if (slowTokenCheck) await new Promise((resolve) => setTimeout(resolve, 1000));
      return true;
    },
    refreshOne: async (id: string) => {
      if (id === "a20000001") {
        // Simulate CLI timeout resolving refreshOne while setting status="error" + timeout detail.
        status1 = "error";
        timedOut1 = true;
      }
    },
  };
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending);

  // 1) TimeoutErrorProfile resolved with CLI timeout error -> must be skipped as probe-timeout so KnownHealthy wins
  const res = await (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string, tried: ReadonlySet<string>, model: string, strategy: "order", options: { budgetMs: number },
    ) => Promise<{ id: string | null; timedOut: boolean; decision?: { candidates: Array<{ accountId: string; reason: string }> } }>;
  }).pickHealthyNextDetailed("default", new Set(["default"]), "gemini-4-neon-high", "order", { budgetMs: 800 });
  assert.equal(res.id, "a20000002");
  assert.equal(res.timedOut, true);
  assert.equal(res.decision?.candidates.find((c) => c.accountId === "a20000001")?.reason, "probe-timeout");

  // 1b) Immediate second pick must STILL skip cached CLI timeout error account and select KnownHealthy
  const res2 = await (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string, tried: ReadonlySet<string>, model: string, strategy: "order", options: { budgetMs: number },
    ) => Promise<{ id: string | null; timedOut: boolean; decision?: { candidates: Array<{ accountId: string; reason: string }> } }>;
  }).pickHealthyNextDetailed("default", new Set(["default"]), "gemini-4-neon-high", "order", { budgetMs: 800 });
  assert.equal(res2.id, "a20000002");
  assert.equal(res2.timedOut, true);
  assert.equal(res2.decision?.candidates.find((c) => c.accountId === "a20000001")?.reason, "probe-timeout");

  // 2) Tight 200ms budget bounds slow hasSignInFile and reports timedOut=true promptly
  slowTokenCheck = true;
  const t0 = Date.now();
  const tight = await (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string, tried: ReadonlySet<string>, model: string, strategy: "order", options: { budgetMs: number },
    ) => Promise<{ id: string | null; timedOut: boolean }>;
  }).pickHealthyNextDetailed("default", new Set(["default", "a20000001"]), "gemini-4-neon-high", "order", { budgetMs: 200 });
  const elapsed = Date.now() - t0;
  assert.equal(tight.id, null);
  assert.equal(tight.timedOut, true);
  assert.ok(elapsed < 700, `expected bounded <700ms under 200ms budget, got ${elapsed}ms`);

  controller.dispose();
  await pending.dispose();
});

test("server/profile & server/hooks: credential whitelist protects user files and in-flight opens block removal", async () => {
  const home = "/tmp/fake-profile-home";
  const cli = path.join(home, ".gemini", "antigravity-cli");
  // Ordinary markdown notes, nested fixture files, or legacy brain entries must never be treated as deletable credentials
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "author-notes.md")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "demo", "fixtures", "credentials.json")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "brain", "conv-1", "auth.md")), false);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "conversations", "token.db")), false);
  // Real credential files inside antigravity-cli or exact known .gemini credential files are allowed
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(cli, "oauth_creds.json")), true);
  assert.equal(isSafeDeletableCredentialPath(home, cli, path.join(home, ".gemini", "oauth_creds.json")), true);

  // In-flight launching agent not yet registered in host agents.list must still count as active on target account
  const pending = new PendingSwitches(() => false);
  const fakePaseo = {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({ refresh: async () => null }),
    },
  };
  pending.beginOpen("agent-launching-1", {});
  pending.commitOpenAccount(
    fakePaseo as never,
    {
      agentId: "agent-launching-1",
      gen: 1,
      openedAt: Date.now(),
      confirmed: false,
      persistedToHost: false,
      accountId: "a30000001",
      forAccount: "a30000001",
      consumedRequestId: null,
      sawClosedPhase: false,
      persistent: true,
    },
    false,
  );
  const count = await countActiveAgentsOnAccount(fakePaseo as never, pending, "a30000001");
  assert.equal(count, 1);
  await pending.dispose();
});

test("server/store & server/pricing: unreadable .bak locks read-only and preserves backup data", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-bak-eacces-test-"));
  const acctFile = path.join(dir, "accounts.json");
  const priceFile = path.join(dir, "pricing.json");
  try {
    // Prepare valid .bak files with primary files missing
    await fs.writeFile(
      `${acctFile}.bak`,
      JSON.stringify({ version: 4, defaultAccountId: "auto", accounts: [], workspaceDefaults: { wks_keep: "auto" } }),
      "utf8",
    );
    await fs.writeFile(
      `${priceFile}.bak`,
      JSON.stringify({ version: 1, overrides: { "model-keep": { input: 2, cached: 0.2, output: 4 } } }),
      "utf8",
    );
    await fs.chmod(`${acctFile}.bak`, 0o000);
    await fs.chmod(`${priceFile}.bak`, 0o000);

    const acctStore = new AccountStore(() => acctFile);
    await acctStore.load();
    assert.ok(acctStore.readOnlyReason(), "AccountStore must lock read-only when .bak is unreadable");
    await assert.rejects(() => acctStore.update((d) => { d.defaultAccountId = "default"; }), /read-only/i);

    const priceStore = new PricingStore(() => priceFile);
    await priceStore.load();
    await assert.rejects(
      () => priceStore.update({ key: "model-overwrite", rates: { input: 9, cached: 1, output: 9 } }),
      /read-only/i,
    );

    // Restore permissions and confirm original backup data is completely intact
    await fs.chmod(`${acctFile}.bak`, 0o600);
    await fs.chmod(`${priceFile}.bak`, 0o600);
    const recoveredAcct = new AccountStore(() => acctFile);
    const loadedAcct = await recoveredAcct.load();
    assert.equal(loadedAcct.workspaceDefaults["wks_keep"], "auto");

    const recoveredPrice = new PricingStore(() => priceFile);
    const loadedPrice = await recoveredPrice.overridesOnly();
    assert.equal(loadedPrice["model-keep"]?.input, 2);
  } finally {
    await fs.chmod(`${acctFile}.bak`, 0o600).catch(() => undefined);
    await fs.chmod(`${priceFile}.bak`, 0o600).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/stats: buildCalendarBins emits YYYY-MM-DD dayKey for all ranges", () => {
  const now = Date.parse("2026-12-01T15:30:00Z");
  for (const range of ["24h", "7d", "30d"] as const) {
    const bins = buildCalendarBins(now, range);
    assert.ok(bins.length > 0);
    for (const bin of bins) {
      assert.match(bin.dayKey, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(bin.end > bin.start);
    }
  }
});

test("server/subagents: swarm and descriptor parsers handle valid and malformed payloads", () => {
  const added = parseSwarmAddOutput(
    JSON.stringify({
      workers: [
        { name: "worker-1", conversation_id: "11111111-1111-4111-8111-111111111111" },
        { name: "worker-2", conversationId: "22222222-2222-4222-8222-222222222222" },
      ],
    }),
  );
  assert.equal(added.length, 2);
  assert.equal(added[0]?.name, "worker-1");

  const members = parseSwarmMembersJson(
    JSON.stringify({
      members: [
        { name: "worker-1", conversation_id: "11111111-1111-4111-8111-111111111111", state: "running" },
      ],
    }),
    "99999999-9999-4999-8999-999999999999",
  );
  assert.equal(members.get("11111111-1111-4111-8111-111111111111")?.name, "worker-1");

  assert.equal(parseSubagentDescriptorJson("{broken", "99999999-9999-4999-8999-999999999999"), null);
  const desc = parseSubagentDescriptorJson(
    JSON.stringify({
      conversationId: "33333333-3333-4333-8333-333333333333",
      subagentDescriptor: { role: "Code Auditor", typeName: "research" },
      state: "DONE",
    }),
    "99999999-9999-4999-8999-999999999999",
  );
  assert.equal(desc?.role, "Code Auditor");
  assert.equal(desc?.type, "research");
  assert.equal(desc?.killed, false);
});

test("server/hooks: countActiveAgentsOnAccount retains agent that confirms open mid-pagination", async () => {
  const pending = new PendingSwitches(() => false);
  let pageCalls = 0;
  const fakePaseo = {
    agents: {
      list: async (opts?: { cursor?: string }) => {
        pageCalls += 1;
        if (!opts?.cursor) {
          // Simulate host completing agent registration & confirmation right after page 1 was snapshotted.
          const inflight = pending.inflightIntent("agent-mid-page-1");
          if (inflight) inflight.confirmed = true;
          return { entries: [], pageInfo: { hasMore: true, nextCursor: "page-2" } };
        }
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref: () => ({ refresh: async () => null }),
    },
  };
  pending.beginOpen("agent-mid-page-1", {});
  pending.commitOpenAccount(
    fakePaseo as never,
    {
      agentId: "agent-mid-page-1",
      gen: 1,
      openedAt: Date.now(),
      confirmed: false,
      persistedToHost: false,
      accountId: "a40000001",
      forAccount: "a40000001",
      consumedRequestId: null,
      sawClosedPhase: false,
      persistent: true,
    },
    false,
  );
  const count = await countActiveAgentsOnAccount(fakePaseo as never, pending, "a40000001");
  assert.equal(pageCalls, 2);
  assert.equal(count, 1);
  await pending.dispose();
});

test("server/fallback: isEligible excludes probe-timeout accounts and Orchestrator unknown-role scoring ignores cooling pools", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const quotaA: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.02, resetTime: future, disabled: false }] },
    { name: "Claude", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.97, resetTime: future, disabled: false }] },
  ];
  const quotaB: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
    { name: "Claude", buckets: [{ id: "c", name: "5h", window: "5h", remainingFraction: 0.8, resetTime: future, disabled: false }] },
  ];
  let aTimedOut = false;
  const makeAccounts = () => [
    {
      id: "default", label: "AccountA", kind: "system" as const, isDefaultForNewAgents: false,
      status: aTimedOut ? ("error" as const) : ("signed-in" as const), email: "a@example.com", plan: null,
      statusDetail: aTimedOut ? "agy did not answer within 5s" : null, checkedAt: new Date().toISOString(),
      quota: quotaA, createdAt: null, usable: true, fallbackEnabled: true, cooldowns: [],
      note: null, supportedModels: null,
    },
    {
      id: "a50000001", label: "AccountB", kind: "profile" as const, isDefaultForNewAgents: false,
      status: "signed-in" as const, email: "b@example.com", plan: null, statusDetail: null,
      checkedAt: new Date().toISOString(), quota: quotaB, createdAt: new Date().toISOString(),
      usable: true, fallbackEnabled: true, cooldowns: [], note: null,
      supportedModels: null,
    },
  ];
  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemFallbackEnabled: true,
        accounts: [{ id: "a50000001", unsafeDetail: null, fallbackEnabled: true }],
        order: ["default", "a50000001"],
      }),
      get: (id: string) => (id === "default" ? undefined : { id, unsafeDetail: null, fallbackEnabled: true }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "quota" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => (id === "default" ? "AccountA" : "AccountB"),
    knownStatus: (id: string) => (id === "default" && aTimedOut ? "error" : "signed-in"),
    knownQuota: (id: string) => (id === "default" ? quotaA : quotaB),
    normalizedEmailOf: (id: string) => (id === "default" ? "a@example.com" : "b@example.com"),
    cachedAccountsSnapshot: makeAccounts,
    state: async () => ({
      accounts: makeAccounts(),
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy: "quota" as const, preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: (id: string) => id === "default" && aTimedOut,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
  };
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, {
    supportsModel: () => true,
  });

  // 1) Unknown-role Orchestrator with Claude cooling on AccountA must score only the usable Gemini pool (0.02),
  // so AccountB (0.80) wins under quota strategy instead of being beaten by AccountA's cooling Claude 97%.
  (controller as unknown as {
    setCooldown: (id: string, pool: "third-party", until: number, reason: "quota") => void;
  }).setCooldown("default", "third-party", Date.now() + 60_000, "quota");
  assert.equal(controller.remainingQuota("default", "antigravity/gemini-pro-orchestrator-v1"), 0.02);
  const preview = await controller.previewRouting("antigravity/gemini-pro-orchestrator-v1");
  assert.equal(preview.chosenId, "a50000001");
  assert.equal(await controller.pickHealthyBest("antigravity/gemini-pro-orchestrator-v1"), "a50000001");
  controller.clearCooldown("default");

  // 2) Account whose latest probe timed out must be ineligible synchronously (so Auto open re-picks),
  // preview as probe-timeout, and be excluded consistently by pickBestSync (sidebar) and pickBestLocal (composer).
  aTimedOut = true;
  assert.equal(controller.isEligible("default", "gemini-4-neon-high"), false);
  const timeoutAccounts = makeAccounts();
  assert.equal(controller.pickBestSync(timeoutAccounts, "gemini-4-neon-high", "order"), "a50000001");
  assert.equal(pickBestLocal(timeoutAccounts, "gemini-4-neon-high", "order")?.id, "a50000001");
  const timeoutPreview = await controller.previewRouting("gemini-4-neon-high");
  assert.equal(timeoutPreview.candidates.find((c) => c.accountId === "default")?.reason, "probe-timeout");
  assert.equal(timeoutPreview.chosenId, "a50000001");

  controller.dispose();
  await pending.dispose();
});

test("server/signin: SignInManager.submit triggers onCodeWritten before signal exit on cancel", async () => {
  const manager = new SignInManager();
  const child = spawn(
    process.execPath,
    ["-e", "process.stdin.on('data', () => {}); setInterval(() => {}, 1000);"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  const loginId = "test-login-cancel-after-write";
  const expiryTimer = setTimeout(() => undefined, 60_000);
  expiryTimer.unref?.();
  const logFile = path.join(os.tmpdir(), `agy-signin-test-${Date.now()}.log`);
  (manager as unknown as { pending: Map<string, unknown> }).pending.set(loginId, {
    loginId,
    accountId: "a60000001",
    child,
    state: null,
    output: "",
    startedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    expiryTimer,
    exited,
    submitting: false,
    logFile,
  });

  let writtenAt: number | null = null;
  await assert.rejects(
    () =>
      manager.submit(loginId, "4/0AbCdEfGhIjKlMnOpQrStUvWxYz", {
        onCodeWritten: (at) => {
          writtenAt = at;
          // Cancel immediately after code hits stdin to simulate user cancelling mid-submit.
          manager.cancel(loginId);
        },
      }),
    /Sign-in failed/i,
  );
  assert.ok(writtenAt !== null && Number.isFinite(writtenAt));
  await exited;
  clearTimeout(expiryTimer);
});

test("server/agy & server/accounts: probeAccountIdentity isolates per-call logs, never trusts stale logs, and handles concurrency", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-id-probe-test-"));
  const fakeAgy = path.join(dir, "fake-agy.mjs");
  const probeLogsDir = path.join(dir, "probe-logs");
  try {
    await fs.mkdir(probeLogsDir, { recursive: true, mode: 0o700 });
    // Plant a stale shared probe log with an old email to prove probeAccountIdentity ignores it completely.
    await fs.writeFile(
      path.join(probeLogsDir, "default.log"),
      "2026-12-01 authenticated successfully as stale@example.com\n",
      "utf8",
    );
    await fs.writeFile(
      fakeAgy,
      `#!${process.execPath}
import fs from "node:fs";
const idx = process.argv.indexOf("--log-file");
const logFile = idx >= 0 ? process.argv[idx + 1] : null;
const mode = process.env.FAKE_AGY_MODE || "with-email";
if (mode === "signed-out") {
  console.log("Authentication required: please sign in");
  process.exit(1);
}
if (logFile && mode === "with-email") {
  fs.appendFileSync(logFile, "authenticated successfully as fresh@example.com\\n");
}
console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
`,
      { mode: 0o755 },
    );

    // 1) Normal probe with email logged into exclusive --log-file
    process.env.FAKE_AGY_MODE = "with-email";
    const [p1, p2] = await Promise.all([
      probeAccountIdentity(fakeAgy, "default", 5000, dir),
      probeAccountIdentity(fakeAgy, "default", 5000, dir),
    ]);
    assert.deepEqual(p1, { status: "signed-in", email: "fresh@example.com" });
    assert.deepEqual(p2, { status: "signed-in", email: "fresh@example.com" });

    // 2) /usage succeeds WITHOUT emitting email into --log-file -> MUST return email: null (never stale@example.com!)
    process.env.FAKE_AGY_MODE = "silent-usage";
    const silent = await probeAccountIdentity(fakeAgy, "default", 5000, dir);
    assert.deepEqual(silent, { status: "signed-in", email: null });

    // 3) Signed-out system account -> returns signed-out (never uses stale persisted email)
    process.env.FAKE_AGY_MODE = "signed-out";
    const signedOut = await probeAccountIdentity(fakeAgy, "default", 5000, dir);
    assert.deepEqual(signedOut, { status: "signed-out", email: null });

    // Confirm temporary verify-*.log files were cleaned up
    const remaining = await fs.readdir(probeLogsDir);
    assert.deepEqual(remaining, ["default.log"]);

    // 4) Pure evaluation covers all baseline/after combinations
    assert.equal(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: "orig@example.com" },
        { status: "signed-in", email: "orig@example.com" },
      ),
      null,
    );
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: "orig@example.com" },
        { status: "signed-in", email: null },
      ) ?? "",
      /Could not confirm the system account email/i,
    );
    // Both before and after signed-in without readable email MUST fail closed (cannot prove same identity)
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: null },
        { status: "signed-in", email: null },
      ) ?? "",
      /Could not confirm the system account email/i,
    );
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: "orig@example.com" },
        { status: "signed-in", email: "other@example.com" },
      ) ?? "",
      /changed/i,
    );
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: "orig@example.com" },
        { status: "signed-out", email: null },
      ) ?? "",
      /cleared/i,
    );
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-in", email: "orig@example.com" },
        { status: "error", email: null },
      ) ?? "",
      /failed or timed out/i,
    );
    // System was already signed out before submit -> staying signed out must NOT falsely quarantine
    assert.equal(
      evaluateSystemIdentityChange(
        { status: "signed-out", email: null },
        { status: "signed-out", email: null },
      ),
      null,
    );
    // System became signed-in during a profile login -> leak detected!
    assert.match(
      evaluateSystemIdentityChange(
        { status: "signed-out", email: null },
        { status: "signed-in", email: "leaked@example.com" },
      ) ?? "",
      /changed/i,
    );

    // 5) Concurrent verifySystemIdentityAfterSignIn calls do not invalidate each other
    const service = new AccountService();
    try {
      const svcInternal = service as unknown as {
        probeSystemIdentity: () => Promise<{ status: "signed-in" | "signed-out" | "error"; email: string | null }>;
        verifySystemIdentityAfterSignIn: (before: {
          status: "signed-in" | "signed-out" | "error";
          email: string | null;
        }) => Promise<string | null>;
      };
      svcInternal.probeSystemIdentity = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { status: "signed-in", email: "orig@example.com" };
      };
      const [v1, v2] = await Promise.all([
        svcInternal.verifySystemIdentityAfterSignIn({ status: "signed-in", email: "orig@example.com" }),
        svcInternal.verifySystemIdentityAfterSignIn({ status: "signed-in", email: "orig@example.com" }),
      ]);
      assert.equal(v1, null);
      assert.equal(v2, null);
    } finally {
      await service.dispose();
    }
  } finally {
    delete process.env.FAKE_AGY_MODE;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts: failed credential/isolation write retains in-memory protection, surfaces error, and retries", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-mem-creds-test-"));
  const storeFile = path.join(dir, "accounts.json");
  const service = new AccountService();
  try {
    const isolatedStore = new AccountStore(() => storeFile);
    await isolatedStore.load();
    await isolatedStore.update((data) => {
      data.accounts.push({
        id: "a70000001",
        label: "RetryProfile",
        createdAt: new Date().toISOString(),
        email: null,
        unsafeDetail: null,
        credentialFiles: [],
        fallbackEnabled: true,
        note: null,
      });
      data.order.push("a70000001");
    });

    const svcInternal = service as unknown as {
      store: AccountStore;
      pendingPersistenceErrors: Map<string, string>;
      rememberCredentials: (id: string, files?: readonly string[]) => void;
      markAccountUnsafe: (id: string, detail: string, creds?: readonly string[]) => Promise<void>;
    };
    svcInternal.store = isolatedStore;
    const realUpdate = isolatedStore.update.bind(isolatedStore);
    let failWrites = true;
    let onUpdateEntered: (() => void) | null = null;
    isolatedStore.update = (async (mutate) => {
      onUpdateEntered?.();
      if (failWrites) throw new Error("EACCES: simulated write failure");
      return realUpdate(mutate);
    }) as typeof isolatedStore.update;

    // 1) markAccountUnsafe fails to write to disk -> in-memory credential + unsafe protection AND visible error must remain
    await svcInternal.markAccountUnsafe("a70000001", "Leaked credential", [".gemini/oauth_creds.json"]);
    assert.equal(service.isUnsafe("a70000001"), true);
    assert.deepEqual(service.effectiveCredentialFiles("a70000001"), [".gemini/oauth_creds.json"]);
    assert.ok(svcInternal.pendingPersistenceErrors.has("a70000001"));
    assert.match(svcInternal.pendingPersistenceErrors.get("a70000001") ?? "", /EACCES/i);

    // 2) Persistent write failure must NOT cause a revision/refresh storm across repeated flushes or state() reads
    const revAfterFirstFailure = service.currentRevision();
    await service.flushPendingAccountState();
    await service.flushPendingAccountState();
    assert.equal(service.currentRevision(), revAfterFirstFailure);

    // 3) Path registered concurrently while flushPendingAccountState is writing A must NOT be dropped when A finishes
    failWrites = false;
    let injected = false;
    onUpdateEntered = () => {
      if (!injected) {
        injected = true;
        svcInternal.rememberCredentials("a70000001", [".gemini/google_accounts.json"]);
      }
    };
    await service.flushPendingAccountState();
    onUpdateEntered = null;
    assert.deepEqual(isolatedStore.get("a70000001")?.credentialFiles, [".gemini/oauth_creds.json"]);
    assert.equal(isolatedStore.get("a70000001")?.unsafeDetail, "Leaked credential");
    // B must STILL be retained in effectiveCredentialFiles and flushed cleanly on the next pass!
    assert.deepEqual(service.effectiveCredentialFiles("a70000001"), [
      ".gemini/google_accounts.json",
      ".gemini/oauth_creds.json",
    ]);
    await service.flushPendingAccountState();
    assert.equal(svcInternal.pendingPersistenceErrors.size, 0);
    assert.deepEqual(isolatedStore.get("a70000001")?.credentialFiles, [
      ".gemini/google_accounts.json",
      ".gemini/oauth_creds.json",
    ]);

    // 4) Delayed flush firing concurrently while a re-sign-in / sign-out holds changeProfileAuth must NOT
    // re-apply stale unsafeDetail or restore cleared credentialFiles after auth completes.
    failWrites = true;
    await svcInternal.markAccountUnsafe("a70000001", "Old leak before re-signin", [".gemini/oauth_creds.json"]);
    failWrites = false;
    let releaseAuthWrite!: () => void;
    const authWriteBlocked = new Promise<void>((resolve) => { releaseAuthWrite = resolve; });
    const svcAuth = service as unknown as {
      memoryUnsafe: Map<string, string>;
      memoryCredentials: Map<string, Set<string>>;
      changeProfileAuth: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
    };
    let flushPromise!: Promise<void>;
    const reSignIn = svcAuth.changeProfileAuth("a70000001", async () => {
      // Trigger the 5s timer flush WHILE re-sign-in is mid-flight saving clean state.
      flushPromise = service.flushPendingAccountState();
      await authWriteBlocked;
      await isolatedStore.update((data) => {
        const entry = data.accounts.find((c) => c.id === "a70000001");
        if (entry) {
          entry.unsafeDetail = null;
          entry.credentialFiles = [];
        }
      });
      svcAuth.memoryUnsafe.delete("a70000001");
      svcAuth.memoryCredentials.delete("a70000001");
      svcInternal.pendingPersistenceErrors.delete("a70000001");
    });
    // Give flushPromise a turn to queue behind changeProfileAuth before releasing re-sign-in.
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseAuthWrite();
    await reSignIn;
    await flushPromise;
    assert.equal(service.isUnsafe("a70000001"), false);
    assert.equal(isolatedStore.get("a70000001")?.unsafeDetail, null);
    assert.deepEqual(isolatedStore.get("a70000001")?.credentialFiles, []);
  } finally {
    await service.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts: rapid console theme switches A -> B -> A commit in call order, in memory and on disk", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-theme-race-test-"));
  const storeFile = path.join(dir, "accounts.json");
  const service = new AccountService();
  try {
    const isolatedStore = new AccountStore(() => storeFile);
    await isolatedStore.load();
    (service as unknown as { store: AccountStore }).store = isolatedStore;
    assert.equal(service.consoleTheme(), "host");
    const revisionBefore = service.currentRevision();

    // The second call arrives while the first is still writing: it must queue behind it, not compare
    // against the not-yet-committed value and return early.
    const p1 = service.setConsoleTheme("slate");
    const p2 = service.setConsoleTheme("host");
    assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
    assert.equal(service.currentRevision(), revisionBefore + 2);
    assert.equal(service.consoleTheme(), "host");
    assert.equal((await new AccountStore(() => storeFile).load()).consoleTheme, "host");

    // Once committed, choosing the same theme again changes nothing.
    assert.equal(await service.setConsoleTheme("host"), false);
    assert.equal(service.currentRevision(), revisionBefore + 2);
  } finally {
    await service.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("client/questionModel: Paseo's question card owns a running ask_question; active turns never reopen a second form", () => {
  // ACP form elicitation keeps the turn open while the tool call waits (including before useAgent's first snapshot).
  assert.equal(hostAnswersQuestion("running", "running"), true);
  assert.equal(hostAnswersQuestion("running", "initializing"), true);
  assert.equal(hostAnswersQuestion("running", ""), true);
  // Chat fallback: agy printed the options and ended the turn, so only this card can answer.
  assert.equal(hostAnswersQuestion("running", "idle"), false);
  assert.equal(hostAnswersQuestion("running", "error"), false);
  assert.equal(hostAnswersQuestion("running", "closed"), false);
  // Answered or abandoned calls fall through to the read-only summary, and stay read-only while the turn continues.
  assert.equal(hostAnswersQuestion("completed", "running"), false);
  assert.equal(hostAnswersQuestion("canceled", "running"), false);
  assert.equal(hostAnswersQuestion("failed", "idle"), false);

  assert.equal(turnContinuedPastQuestion("completed", "running"), true);
  assert.equal(turnContinuedPastQuestion("completed", "initializing"), true);
  assert.equal(turnContinuedPastQuestion("completed", ""), true);
  assert.equal(turnContinuedPastQuestion("running", "running"), false);
  assert.equal(turnContinuedPastQuestion("completed", "idle"), false);
  assert.equal(turnContinuedPastQuestion("running", "idle"), false);

  const questions = [{ question: "Pick a color:", options: ["(Recommended) Red", "Blue"], multiSelect: false }];
  assert.deepEqual(resolutionFromToolOutput(questions, "A1: 2"), {
    state: "answered",
    perQuestion: ["Blue"],
    fallbackText: null,
  });
  assert.deepEqual(resolutionFromToolOutput(questions, "A1: User Skipped"), { state: "skipped" });
  assert.equal(resolutionFromToolOutput(questions, "   "), null);
});

test("server/hooks: only new agents or signed-out accounts block an open when no account is healthy", () => {
  for (const problem of ["quota", "low-quota", "transient", "error"] as const) {
    assert.equal(blocksOpenWithoutHealthyAccount("create", problem), true);
    for (const reason of ["resume", "refresh", "import"] as const) {
      assert.equal(blocksOpenWithoutHealthyAccount(reason, problem), false, `${reason}/${problem}`);
    }
  }
  for (const reason of ["create", "resume", "refresh", "import"] as const) {
    assert.equal(blocksOpenWithoutHealthyAccount(reason, "auth"), true, reason);
  }
});

test("server/usage: the accounts usage source refreshes only on demand and lists only added accounts", async () => {
  const service = {
    init: async () => undefined,
    store: {
      snapshot: () => ({ accounts: [{ id: "work", label: "Work" }] }),
      get: () => null,
    },
  };
  const source = createUsageSource(service as unknown as Parameters<typeof createUsageSource>[0]);
  assert.equal(source.refresh, "manual");
  assert.equal(source.id, "antigravity-accounts");
  assert.deepEqual(await source.discover({ kind: "session", provider: "antigravity" } as never), []);
  const entries = await source.discover({ kind: "global" } as never);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0]?.input, { accountId: "work" });
});

test("server/subagents: askQuestionAnswerFromRows reads agy's logged answer for the matching call", () => {
  const ask = (at: string, question: string) => ({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: at,
    tool_calls: [{ name: "ask_question", args: { questions: JSON.stringify([{ question, options: ["Red", "Blue"], is_multi_select: false }]) } }],
  });
  const result = (content: string) => ({ type: "GENERIC", status: "DONE", content });
  const rows = [
    ask("2026-12-04T04:00:00Z", "Pick a color:"),
    result("Created At: 2026-12-03T23:00:00-05:00\nCompleted At: 2026-12-03T23:00:05-05:00\nA1: Red"),
    { type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-04T04:00:06Z", content: "Red it is." },
    ask("2026-12-04T05:00:00Z", "Pick a color:"),
    result("Created At: 2026-12-04T00:00:00-05:00\nA1: Blue"),
    ask("2026-12-04T06:00:00Z", "Pick a size:"),
    { type: "USER_INPUT", status: "DONE", content: "never mind" },
  ];
  assert.equal(askQuestionAnswerFromRows(rows, ["Pick a color:"], "2026-12-04T04:00:01Z"), "A1: Red");
  assert.equal(askQuestionAnswerFromRows(rows, ["Pick a color:"], "2026-12-04T05:00:02Z"), "A1: Blue");
  // The unanswered call has no tool result before the next user turn, but the user turn settles it.
  assert.equal(askQuestionAnswerFromRows(rows, ["Pick a size:"], "2026-12-04T06:00:00Z"), null);
  assert.deepEqual(askQuestionResolutionFromRows(rows, ["Pick a size:"], "2026-12-04T06:00:00Z"), {
    output: null,
    settled: true,
  });
  assert.equal(askQuestionAnswerFromRows(rows, ["Pick a color:", "Pick a size:"], "2026-12-04T05:00:00Z"), null);
});

test("server/subagents: parallel tool calls (update_steps + ask_question) pair answers and tail pending state by slot", () => {
  const parallelStep = (stepIndex: number, at: string, questionList: string[]) => ({
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: at,
    tool_calls: [
      {
        name: "update_steps",
        args: { steps: JSON.stringify([{ status: "in_progress", title: "Design gateway" }]) },
      },
      {
        name: "ask_question",
        args: {
          questions: JSON.stringify(
            questionList.map((question) => ({ question, options: ["Option A", "Option B"], is_multi_select: false })),
          ),
        },
      },
    ],
  });
  const generic = (stepIndex: number, content: string, status = "DONE") => ({
    step_index: stepIndex,
    type: "GENERIC",
    status,
    content,
  });

  // 1) While update_steps finished ("OK") and ask_question has not yet emitted its GENERIC result:
  const waitingRows = [
    parallelStep(62, "2026-12-07T03:50:18Z", ["How to configure openui?", "How to bind whitelist?"]),
    generic(63, "Created At: 2026-12-06T22:50:44-05:00\nCompleted At: 2026-12-06T22:50:47-05:00\nOK"),
  ];
  assert.deepEqual(
    askQuestionResolutionFromRows(
      waitingRows,
      ["How to configure openui?", "How to bind whitelist?"],
      "2026-12-07T03:50:47Z",
    ),
    { output: null, settled: false },
  );
  assert.deepEqual(tailPendingQuestionFromRows(waitingRows), {
    callId: "step-62",
    question: "How to configure openui?",
    count: 2,
  });

  // 2) Once ask_question completes in slot 1 after update_steps's "OK" in slot 0:
  const answeredRows = [
    ...waitingRows,
    generic(
      64,
      "Created At: 2026-12-06T22:50:47-05:00\nCompleted At: 2026-12-06T22:51:56-05:00\nDuration: 1m9s\nA1: Option B\nA2: Option A",
    ),
  ];
  assert.deepEqual(
    askQuestionResolutionFromRows(
      answeredRows,
      ["How to configure openui?", "How to bind whitelist?"],
      "2026-12-07T03:51:56Z",
    ),
    { output: "A1: Option B\nA2: Option A", settled: true },
  );
  assert.equal(tailPendingQuestionFromRows(answeredRows), null);

  // 3) Out-of-order completion (ask_question writes its A1: result before a slower sibling tool finishes)
  //    and canceled ask_question step:
  const outOfOrderRows = [
    parallelStep(10, "2026-12-07T04:00:00Z", ["Deploy now?"]),
    generic(11, "Created At: 2026-12-06T23:00:01-05:00\nA1: Option A"),
  ];
  assert.deepEqual(askQuestionResolutionFromRows(outOfOrderRows, ["Deploy now?"], "2026-12-07T04:00:02Z"), {
    output: "A1: Option A",
    settled: true,
  });
  assert.equal(tailPendingQuestionFromRows(outOfOrderRows), null);

  const canceledRows = [
    ...waitingRows,
    generic(64, "Created At: 2026-12-06T22:50:47-05:00\nStep was canceled", "CANCELED"),
  ];
  assert.deepEqual(
    askQuestionResolutionFromRows(
      canceledRows,
      ["How to configure openui?", "How to bind whitelist?"],
      "2026-12-07T03:51:00Z",
    ),
    { output: null, settled: true },
  );
  assert.equal(tailPendingQuestionFromRows(canceledRows), null);

  // 4) Reversed call order `[ask_question, update_steps]` where fast `update_steps` writes its "OK" row
  //    at GENERIC index 0 before `ask_question` finishes: must NOT prematurely mark ask_question settled.
  const reversedStep = {
    step_index: 70,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-12-07T04:10:00Z",
    tool_calls: [
      {
        name: "ask_question",
        args: {
          questions: JSON.stringify([{ question: "Register in Topophany?", options: ["Yes", "No"], is_multi_select: false }]),
        },
      },
      {
        name: "update_steps",
        args: { steps: JSON.stringify([{ status: "in_progress", title: "Confirm monitoring" }]) },
      },
    ],
  };
  const reversedWaiting = [
    reversedStep,
    generic(71, "Created At: 2026-12-06T23:10:00-05:00\nCompleted At: 2026-12-06T23:10:01-05:00\nOK"),
  ];
  assert.deepEqual(
    askQuestionResolutionFromRows(reversedWaiting, ["Register in Topophany?"], "2026-12-07T04:10:01Z"),
    { output: null, settled: false },
  );
  assert.deepEqual(tailPendingQuestionFromRows(reversedWaiting), {
    callId: "step-70",
    question: "Register in Topophany?",
    count: 1,
  });

  const reversedAnswered = [
    ...reversedWaiting,
    generic(72, "Created At: 2026-12-06T23:10:01-05:00\nCompleted At: 2026-12-06T23:10:25-05:00\nA1: Yes"),
  ];
  assert.deepEqual(
    askQuestionResolutionFromRows(reversedAnswered, ["Register in Topophany?"], "2026-12-07T04:10:25Z"),
    { output: "A1: Yes", settled: true },
  );
  assert.equal(tailPendingQuestionFromRows(reversedAnswered), null);
});

test("server/orchestrator: EXECUTOR_FAMILIES includes gemini-4-neon", () => {
  assert.deepEqual(EXECUTOR_FAMILIES, ["gemini-4-hydrogen", "gemini-4-neon", "claude-sonnet-5-5"]);
  assert.ok(EXECUTOR_FAMILIES.includes("gemini-4-neon"));
});

test("server/store & accounts: legacy accounts.json migration, hiddenUi merge semantics, and invalid field healing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-store-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  const service = new AccountService();
  try {
    const file = path.join(dir, "plugin-data", "antigravity-accounts", "accounts.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Legacy v0.6.1 accounts.json with per-account orchestrator field and no hiddenUi/systemHidden
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        defaultAccountId: "a11111111",
        accounts: [
          {
            id: "a11111111",
            label: "LegacyProfile",
            createdAt: "2026-12-01T00:00:00.000Z",
            email: "legacy@example.com",
            credentialFiles: [],
            unsafeDetail: null,
            fallbackEnabled: true,
            orchestrator: { planner: "Claude Opus 5.5 (High)", executor: "Claude Sonnet 5.5 (Medium)" },
            note: "Keep me",
          },
        ],
        order: ["default", "a11111111"],
      }),
      "utf8",
    );

    const store = new AccountStore(() => file);
    const loaded = await store.load();
    assert.equal(store.readOnlyReason(), null);
    assert.equal(warnings.length, 0, warnings.join("\n"));
    assert.deepEqual(loaded.hiddenUi, DEFAULT_HIDDEN_UI);
    assert.equal(loaded.systemHidden, false);
    assert.equal(loaded.accounts.length, 1);
    assert.equal(loaded.accounts[0]?.note, "Keep me");
    assert.equal("orchestrator" in loaded.accounts[0]!, false);

    // Next write drops the legacy per-account orchestrator field from disk
    await store.update((data) => {
      data.systemLabel = "System";
    });
    const persisted = JSON.parse(await fs.readFile(file, "utf8")) as {
      accounts: Array<Record<string, unknown>>;
    };
    assert.equal("orchestrator" in persisted.accounts[0]!, false);

    // Invalid hiddenUi and systemHidden heal with warnings while preserving accounts
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        accounts: persisted.accounts,
        hiddenUi: { account: "yes", context: true, sidebarUsage: 1 },
        systemHidden: "nope",
      }),
      "utf8",
    );
    warnings.length = 0;
    const healed = await new AccountStore(() => file).load();
    assert.deepEqual(healed.hiddenUi, { ...DEFAULT_HIDDEN_UI, context: true });
    assert.equal(healed.systemHidden, false);
    assert.equal(healed.accounts.length, 1);
    assert.ok(warnings.some((line) => line.includes("hiddenUi.account was invalid and reset")));
    assert.ok(warnings.some((line) => line.includes("hiddenUi.sidebarUsage was invalid and reset")));
    assert.ok(warnings.some((line) => line.includes("systemHidden was invalid and reset")));

    // setHiddenUi merges partial patches without resetting omitted flags
    await fs.writeFile(file, JSON.stringify({ version: 1, accounts: persisted.accounts }), "utf8");
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    assert.deepEqual((await service.state()).hiddenUi, DEFAULT_HIDDEN_UI);

    await service.setHiddenUi({ account: true });
    assert.deepEqual((await service.state()).hiddenUi, { ...DEFAULT_HIDDEN_UI, account: true });

    await service.setHiddenUi({ sidebarUsage: true });
    assert.deepEqual((await service.state()).hiddenUi, { ...DEFAULT_HIDDEN_UI, account: true, sidebarUsage: true });

    await service.setHiddenUi({ account: false, context: true });
    assert.deepEqual((await service.state()).hiddenUi, { ...DEFAULT_HIDDEN_UI, context: true, sidebarUsage: true });
    assert.deepEqual((await new AccountStore(() => file).load()).hiddenUi, {
      ...DEFAULT_HIDDEN_UI,
      context: true,
      sidebarUsage: true,
    });

    // Contract validation for new RPCs
    assert.deepEqual(setHiddenUiRpc.input.parse({ context: true }), { context: true });
    assert.equal(setHiddenUiRpc.input.safeParse({ unknown: true }).success, false);
    assert.deepEqual(setSystemHiddenRpc.input.parse({ hidden: true, force: true }), { hidden: true, force: true });
    assert.equal(setSystemHiddenRpc.input.safeParse({ hidden: "yes" }).success, false);
  } finally {
    await service.dispose();
    console.warn = originalWarn;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts & hooks: hide/restore System sign-in, active-agent guard, default rewrite, auto-restore, and reopen routing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-system-hidden-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();

    // 1) No eligible profile -> canHideSystem=false, hiding rejected
    let state = await service.state();
    assert.equal(state.systemHidden, false);
    assert.equal(state.canHideSystem, false);
    assert.equal(state.systemDuplicateOf, null);
    await assert.rejects(() => service.setSystemHidden(true), /profile account/i);
    assert.equal((await service.state()).systemHidden, false);

    // Seed two profiles (p1 signed-out, p2 signed-in with same email as system with different case/whitespace)
    await service.store.update((data) => {
      data.systemEmail = "  Alice@Example.COM ";
      data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      data.workspaceDefaults = { ws_sys: SYSTEM_ACCOUNT_ID, ws_keep: "a22222222" };
      data.accounts = [
        {
          id: "a11111111",
          label: "SignedOutProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "alice@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "AliceProfile",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "alice@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a33333333",
          label: "BobProfile",
          createdAt: "2026-12-03T00:00:00.000Z",
          email: "bob@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222", "a33333333"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (
        id: string,
        status: {
          status: "signed-in" | "signed-out" | "unknown" | "error";
          statusDetail: string | null;
          checkedAt: string | null;
          quota: QuotaGroup[] | null;
          plan: null;
          planCheckedAt: null;
        },
      ) => void;
    };
    const nowIso = new Date().toISOString();
    svcInternal.setRuntime(SYSTEM_ACCOUNT_ID, {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a11111111", {
      status: "signed-out",
      statusDetail: "Signed out",
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a22222222", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a33333333", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });

    // 2) Duplicate detection skips signed-out a11111111 and matches a22222222 (normalized email)
    assert.equal(normalizeAccountEmail("  Alice@Example.COM "), "alice@example.com");
    state = await service.state();
    assert.equal(state.canHideSystem, true);
    assert.equal(state.systemDuplicateOf, "a22222222");
    assert.equal(findSystemDuplicateOf(state.accounts, false), "a22222222");

    // 3) previewAccountRemoval & countActiveAgentsOnAccount support SYSTEM_ACCOUNT_ID (including pending inbound switches)
    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag-on-default",
                title: "DefaultAgent",
                provider: "antigravity",
                status: "idle",
                archivedAt: null,
                metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
              },
            },
            {
              agent: {
                id: "ag-inbound-default",
                title: "InboundAgent",
                provider: "antigravity",
                status: "running",
                archivedAt: null,
                metadata: {
                  [ACCOUNT_METADATA_KEY]: "a22222222",
                  [PENDING_ACCOUNT_METADATA_KEY]: {
                    accountId: SYSTEM_ACCOUNT_ID,
                    requestId: "req-1",
                    source: "user",
                  },
                },
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: "antigravity",
              model: "gemini-4-neon-high",
              status: "closed",
              archivedAt: null,
              updatedAt: nowIso,
              metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            },
          }),
          setMetadata: async () => undefined,
        }),
      },
    };
    const preview = await previewAccountRemoval(fakePaseo as never, service, pending, SYSTEM_ACCOUNT_ID);
    assert.deepEqual(preview.savedFiles, { items: [], folder: "" });
    assert.deepEqual(
      preview.activeAgents.map((a) => a.id),
      ["ag-on-default"],
    );
    assert.deepEqual(
      preview.pendingInboundAgents.map((a) => a.id),
      ["ag-inbound-default"],
    );
    assert.equal(
      await countActiveAgentsOnAccount(fakePaseo as never, pending, SYSTEM_ACCOUNT_ID, { includePendingInbound: true }),
      2,
    );

    // 4) Hiding without force while active/inbound agents exist is rejected; force:true succeeds
    await assert.rejects(
      () =>
        service.setSystemHidden(true, {
          checkActiveAgents: () =>
            countActiveAgentsOnAccount(fakePaseo as never, pending, SYSTEM_ACCOUNT_ID, { includePendingInbound: true }),
        }),
      /active agent/i,
    );
    assert.equal((await service.state()).systemHidden, false);

    await service.setSystemHidden(true, { force: true });
    state = await service.state();
    assert.equal(state.systemHidden, true);
    assert.equal(state.systemDuplicateOf, null);
    assert.equal(state.accounts.some((a) => a.id === SYSTEM_ACCOUNT_ID), false);
    assert.equal(orderedAccountIds(service.store.readonlyData()).includes(SYSTEM_ACCOUNT_ID), false);
    // Default was SYSTEM_ACCOUNT_ID -> rewritten to first usable, non-signed-out profile (a22222222, skipping signed-out a11111111)
    assert.equal(state.defaultAccountId, "a22222222");
    assert.deepEqual(state.workspaceDefaults, { ws_keep: "a22222222" });

    // Selecting hidden default is rejected
    await assert.rejects(() => service.setDefault(SYSTEM_ACCOUNT_ID), /hidden/i);
    await assert.rejects(() => service.setWorkspaceDefault("ws_new", SYSTEM_ACCOUNT_ID), /hidden/i);

    // Fallback/Auto never chooses hidden default, and refreshAll never probes hidden default
    const probedDuringRefreshAll: string[] = [];
    const realRefreshOne = service.refreshOne.bind(service);
    service.refreshOne = (async (id: string) => {
      probedDuringRefreshAll.push(id);
    }) as typeof service.refreshOne;
    await service.refreshAll();
    service.refreshOne = realRefreshOne;
    assert.equal(probedDuringRefreshAll.includes(SYSTEM_ACCOUNT_ID), false);
    assert.deepEqual(probedDuringRefreshAll, ["a11111111", "a22222222", "a33333333"]);

    const controller = new FallbackController(service, pending);
    assert.equal(controller.isEligible(SYSTEM_ACCOUNT_ID, "gemini-4-neon-high"), false);
    assert.equal(await controller.healthOf(SYSTEM_ACCOUNT_ID, "gemini-4-neon-high"), "auth");
    assert.equal(controller.pickBestSync(state.accounts, "gemini-4-neon-high", "order"), "a22222222");
    const routePreview = await controller.previewRouting("gemini-4-neon-high");
    assert.equal(routePreview.candidates.some((c) => c.accountId === SYSTEM_ACCOUNT_ID), false);

    // 5) Reopening an agent bound to hidden default routes like a new agent (workspace default -> global default / Auto)
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer = {
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hooks.set(name, fn);
        return () => undefined;
      },
    };
    // Stub profile & token checks so hook test stays isolated in tempDir without touching real home symlinks
    (service as unknown as { hasSignInFile: (id: string) => Promise<boolean> }).hasSignInFile = async (id) =>
      id === "a22222222" || id === "a33333333";
    (service as unknown as { ensureAccountProfile: (id: string) => Promise<string | null> }).ensureAccountProfile =
      async (id) => path.join(dir, "profiles", id, "home");

    const removers = registerHooks(fakeServer as never, service, pending, controller);
    try {
      const openHook = hooks.get("agent.open.before")!;
      // Global default (a22222222) when workspace has no override
      const resGlobal = (await openHook(
        {
          request: {
            agentId: "ag-reopen-global",
            provider: "antigravity",
            reason: "resume",
            purpose: "chat",
            workspaceId: "ws_other",
            metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            env: {},
          },
        },
        { paseo: fakePaseo },
      )) as { env: Record<string, string> };
      assert.ok(resGlobal.env.HOME?.includes("a22222222"), `expected a22222222 home, got ${resGlobal.env.HOME}`);

      // Workspace default (a33333333) takes precedence over global default (a22222222)
      await service.setWorkspaceDefault("ws_bob", "a33333333");
      const resWs = (await openHook(
        {
          request: {
            agentId: "ag-reopen-ws",
            provider: "antigravity",
            reason: "resume",
            purpose: "chat",
            workspaceId: "ws_bob",
            metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            env: {},
          },
        },
        { paseo: fakePaseo },
      )) as { env: Record<string, string> };
      assert.ok(resWs.env.HOME?.includes("a33333333"), `expected a33333333 home, got ${resWs.env.HOME}`);

      // Auto global default routes to an eligible profile, never hidden default
      await service.setDefault("auto");
      const resAuto = (await openHook(
        {
          request: {
            agentId: "ag-reopen-auto",
            provider: "antigravity",
            reason: "resume",
            purpose: "chat",
            workspaceId: "ws_other",
            metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            env: {},
          },
        },
        { paseo: fakePaseo },
      )) as { env: Record<string, string> };
      assert.ok(resAuto.env.HOME?.includes("a22222222"), `expected auto profile a22222222, got ${resAuto.env.HOME}`);
    } finally {
      for (const remove of removers) await remove();
      controller.dispose();
    }

    // 6) Restoring keeps other defaults unchanged
    await service.setDefault("a22222222");
    await service.setSystemHidden(false);
    state = await service.state();
    assert.equal(state.systemHidden, false);
    assert.equal(state.defaultAccountId, "a22222222");
    assert.equal(state.accounts.some((a) => a.id === SYSTEM_ACCOUNT_ID), true);

    // 7) Auto-restore on signOut of the last eligible profile (persisted on disk)
    await service.setSystemHidden(true, { force: true });
    // Sign out a33333333 first: a22222222 is still eligible -> stays hidden
    await service.signOut("a33333333");
    assert.equal((await service.state()).systemHidden, true);
    // Sign out a22222222 (the last eligible profile) -> automatically restores systemHidden=false on disk!
    await service.signOut("a22222222");
    state = await service.state();
    assert.equal(state.systemHidden, false);
    assert.equal(state.canHideSystem, false);
    assert.equal(state.accounts.some((a) => a.id === SYSTEM_ACCOUNT_ID), true);
    const storePath = path.join(dir, "plugin-data", "antigravity-accounts", "accounts.json");
    assert.equal((await new AccountStore(() => storePath).load()).systemHidden, false);

    // 8) Auto-restore on remove of the last eligible profile (persisted on disk)
    svcInternal.setRuntime("a22222222", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a33333333", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    await service.setSystemHidden(true, { force: true });
    await service.setDefault("a22222222");
    // Removing a22222222 while a33333333 remains eligible keeps systemHidden=true and shifts default to a33333333
    await service.remove("a22222222", { force: true });
    state = await service.state();
    assert.equal(state.systemHidden, true);
    assert.equal(state.defaultAccountId, "a33333333");
    // Removing a33333333 (last eligible profile) restores systemHidden=false and resets default to SYSTEM_ACCOUNT_ID
    await service.remove("a33333333", { force: true });
    state = await service.state();
    assert.equal(state.systemHidden, false);
    assert.equal(state.defaultAccountId, SYSTEM_ACCOUNT_ID);
    assert.equal((await new AccountStore(() => storePath).load()).systemHidden, false);

    // 9) Auto-restore when probeOne discovers the last eligible profile is signed-out, and when markAccountUnsafe disables it
    await service.store.update((data) => {
      data.accounts.push({
        id: "a44444444",
        label: "LastProbeProfile",
        createdAt: "2026-12-04T00:00:00.000Z",
        email: "last@example.com",
        credentialFiles: [],
        unsafeDetail: null,
        fallbackEnabled: true,
        note: null,
      });
      data.order.push("a44444444");
    });
    svcInternal.setRuntime("a44444444", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    await service.setSystemHidden(true, { force: true });
    assert.equal((await service.state()).systemHidden, true);

    // Probe finds no sign-in file -> status transitions to signed-out -> auto-restores systemHidden=false on disk
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => "/fake/agy";
    (service as unknown as { hasSignInFile: (id: string) => Promise<boolean> }).hasSignInFile = async () => false;
    await service.refreshOne("a44444444");
    assert.equal((await service.state()).systemHidden, false);
    assert.equal((await new AccountStore(() => storePath).load()).systemHidden, false);

    // Re-enable and mark the last eligible profile unsafe -> auto-restores systemHidden=false on disk
    svcInternal.setRuntime("a44444444", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    await service.setSystemHidden(true, { force: true });
    assert.equal((await service.state()).systemHidden, true);
    await (service as unknown as {
      markAccountUnsafe: (id: string, detail: string) => Promise<void>;
    }).markAccountUnsafe("a44444444", "Leaked outside profile");
    assert.equal((await service.state()).systemHidden, false);
    assert.equal((await new AccountStore(() => storePath).load()).systemHidden, false);
  } finally {
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/fallback: same-email deduplication excludes duplicate slots on fallback and preserves Auto preview", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const healthyQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
  ];
  const exhaustedQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
  ];

  let systemHidden = false;
  let defaultAccountId: "auto" | "default" = "auto";
  let defaultQuota = healthyQuota;
  const makeVisibleAccounts = () => {
    const list = [
      {
        id: "default",
        label: "System",
        kind: "system" as const,
        isDefaultForNewAgents: defaultAccountId === "default",
        status: "signed-in" as const,
        email: "  SameUser@Example.COM ",
        plan: null,
        statusDetail: null,
        checkedAt: new Date().toISOString(),
        quota: defaultQuota,
        createdAt: null,
        usable: true,
        fallbackEnabled: true,
        cooldowns: [],
        note: null,
        supportedModels: null,
      },
      {
        id: "a60000001",
        label: "DuplicateProfile",
        kind: "profile" as const,
        isDefaultForNewAgents: false,
        status: "signed-in" as const,
        email: "sameuser@example.com",
        plan: null,
        statusDetail: null,
        checkedAt: new Date().toISOString(),
        quota: healthyQuota,
        createdAt: new Date().toISOString(),
        usable: true,
        fallbackEnabled: true,
        cooldowns: [],
        note: null,
        supportedModels: null,
      },
      {
        id: "a60000002",
        label: "DistinctProfile",
        kind: "profile" as const,
        isDefaultForNewAgents: false,
        status: "signed-in" as const,
        email: "other@example.com",
        plan: null,
        statusDetail: null,
        checkedAt: new Date().toISOString(),
        quota: healthyQuota,
        createdAt: new Date().toISOString(),
        usable: true,
        fallbackEnabled: true,
        cooldowns: [],
        note: null,
        supportedModels: null,
      },
    ];
    return systemHidden ? list.filter((a) => a.id !== "default") : list;
  };

  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemHidden,
        systemEmail: "  SameUser@Example.COM ",
        systemFallbackEnabled: true,
        accounts: [
          { id: "a60000001", email: "sameuser@example.com", unsafeDetail: null, fallbackEnabled: true },
          { id: "a60000002", email: "other@example.com", unsafeDetail: null, fallbackEnabled: true },
        ],
        order: ["default", "a60000001", "a60000002"],
      }),
      get: (id: string) =>
        id === "default"
          ? undefined
          : {
              id,
              email: id === "a60000001" ? "sameuser@example.com" : "other@example.com",
              unsafeDetail: null,
              fallbackEnabled: true,
            },
    },
    isSystemHidden: () => systemHidden,
    normalizedEmailOf: (id: string) =>
      id === "default"
        ? normalizeAccountEmail("  SameUser@Example.COM ")
        : id === "a60000001"
          ? "sameuser@example.com"
          : "other@example.com",
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) =>
      id === "default" ? "System" : id === "a60000001" ? "DuplicateProfile" : "DistinctProfile",
    knownStatus: () => "signed-in" as const,
    knownQuota: (id: string) => (id === "default" ? defaultQuota : healthyQuota),
    cachedAccountsSnapshot: makeVisibleAccounts,
    state: async () => ({
      accounts: makeVisibleAccounts(),
      defaultAccountId,
      fallback: { enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, { supportsModel: () => true });

  // 1) routing.preview for a new agent in Auto mode must NOT emit "same-email"
  const autoPreview = await controller.previewRouting("gemini-4-neon-high");
  assert.equal(autoPreview.candidates.some((c) => c.reason === "same-email"), false);
  assert.equal(autoPreview.chosenId, "default");

  // 2) Fallback from "default" skips duplicate-email profile a60000001 ("same-email") and picks distinct a60000002
  const pickDetailed = (controller as unknown as {
    pickHealthyNextDetailed: (
      current: string,
      tried: ReadonlySet<string>,
      model: string,
      strategy: "order",
    ) => Promise<{
      id: string | null;
      decision?: { chosenId: string | null; candidates: Array<{ accountId: string; reason: string }> };
    }>;
  }).pickHealthyNextDetailed.bind(controller);

  const switched = await pickDetailed("default", new Set(["default"]), "gemini-4-neon-high", "order");
  assert.equal(switched.id, "a60000002");
  assert.equal(switched.decision?.candidates.find((c) => c.accountId === "a60000001")?.reason, "same-email");

  // 3) Even when System sign-in is hidden, a surviving agent failing on "default" still skips same-email a60000001
  systemHidden = true;
  const hiddenSwitch = await pickDetailed("default", new Set(["default"]), "gemini-4-neon-high", "order");
  assert.equal(hiddenSwitch.id, "a60000002");
  assert.equal(hiddenSwitch.decision?.candidates.find((c) => c.accountId === "a60000001")?.reason, "same-email");

  // 4) routing.preview when configured default ("default") is exhausted excludes same-email duplicate and picks distinct profile
  systemHidden = false;
  defaultAccountId = "default";
  defaultQuota = exhaustedQuota;
  const fallbackPreview = await controller.previewRouting("gemini-4-neon-high");
  assert.equal(fallbackPreview.candidates.find((c) => c.accountId === "default")?.reason, "exhausted");
  assert.equal(fallbackPreview.candidates.find((c) => c.accountId === "a60000001")?.reason, "same-email");
  assert.equal(fallbackPreview.chosenId, "a60000002");

  controller.dispose();
  await pending.dispose();
});

test("server/hooks: F1 clears queued switch onto hidden System sign-in and reroutes without error on first reopen", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f1-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending);
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    await service.store.update((data) => {
      data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      data.accounts = [
        {
          id: "a11111111",
          label: "ProfileOne",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "one@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "ProfileTwo",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "two@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222"];
    });
    const nowIso = new Date().toISOString();
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
      ensureAccountProfile: (id: string) => Promise<string | null>;
    };
    for (const id of ["a11111111", "a22222222"]) {
      svcInternal.setRuntime(id, {
        status: "signed-in",
        statusDetail: null,
        checkedAt: nowIso,
        quota: null,
        plan: null,
        planCheckedAt: null,
      });
    }
    svcInternal.hasSignInFile = async () => true;
    svcInternal.ensureAccountProfile = async (id) => path.join(dir, "profiles", id, "home");

    // Force-hide System sign-in (defaultAccountId becomes a11111111)
    await service.setSystemHidden(true, { force: true });

    let hostMetadata: Record<string, unknown> = {
      [ACCOUNT_METADATA_KEY]: "a22222222",
      [PENDING_ACCOUNT_METADATA_KEY]: {
        accountId: SYSTEM_ACCOUNT_ID,
        requestId: "req-to-hidden-default",
        source: "user",
      },
    };
    const clearedWrites: Array<Record<string, unknown>> = [];
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: "antigravity",
              model: "gemini-4-neon-high",
              status: "closed",
              archivedAt: null,
              updatedAt: nowIso,
              metadata: { ...hostMetadata },
            },
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            clearedWrites.push(patch);
            hostMetadata = { ...hostMetadata, ...patch };
          },
        }),
      },
    };

    removers = registerHooks(fakeServer as never, service, pending, controller);
    const openHook = hooks.get("agent.open.before")!;
    const opened = (await openHook(
      {
        request: {
          agentId: "ag-f1",
          provider: "antigravity",
          reason: "resume",
          purpose: "chat",
          workspaceId: "ws_1",
          metadata: { ...hostMetadata },
          env: {},
        },
      },
      { paseo: fakePaseo },
    )) as { env: Record<string, string> };

    // Must succeed on first reopen, route like a new agent (a11111111), and clear the queued switch to default
    assert.ok(opened.env.HOME?.includes("a11111111"), `expected a11111111 home, got ${opened.env.HOME}`);
    assert.equal(pending.requestState("ag-f1", "req-to-hidden-default"), "revoked");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hostMetadata[PENDING_ACCOUNT_METADATA_KEY], null);
    assert.ok(clearedWrites.some((patch) => patch[PENDING_ACCOUNT_METADATA_KEY] === null));
  } finally {
    for (const remove of removers) await remove();
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/hooks: F2 unifies hidden-system reopen with new-agent routing (fallback-off, Auto failure, create->hide->open convergence)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f2-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending);
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    const nowIso = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const fullQuota: QuotaGroup[] = [
      { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
    ];
    await service.store.update((data) => {
      data.defaultAccountId = "a11111111";
      data.systemHidden = true;
      data.fallback = { enabled: false, retries: 0, strategy: "order", preemptiveThreshold: 0 };
      data.accounts = [
        {
          id: "a11111111",
          label: "SignedOutDefault",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: null,
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "RunnableBackup",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "b@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
      ensureAccountProfile: (id: string) => Promise<string | null>;
    };
    svcInternal.setRuntime("a11111111", {
      status: "signed-out",
      statusDetail: "Signed out",
      checkedAt: nowIso,
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a22222222", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: fullQuota,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.hasSignInFile = async (id) => id === "a22222222";
    svcInternal.ensureAccountProfile = async (id) => path.join(dir, "profiles", id, "home");

    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: "antigravity",
              model: "gemini-4-neon-high",
              status: "closed",
              archivedAt: null,
              updatedAt: nowIso,
              metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            },
          }),
          setMetadata: async () => undefined,
        }),
      },
    };

    removers = registerHooks(fakeServer as never, service, pending, controller);
    const createHook = hooks.get("agent.create.before")!;
    const openHook = hooks.get("agent.open.before")!;

    // F2(a): Fallback OFF + default profile A signed-out + B runnable -> both create.before and open.before choose B
    const created = (await createHook(
      {
        request: {
          workspaceId: "ws_f2a",
          config: { provider: "antigravity", model: "gemini-4-neon-high" },
          metadata: {},
        },
      },
      { paseo: fakePaseo },
    )) as { metadata: Record<string, unknown> };
    assert.equal(created.metadata[ACCOUNT_METADATA_KEY], "a22222222");

    const reopenedF2a = (await openHook(
      {
        request: {
          agentId: "ag-f2a",
          provider: "antigravity",
          reason: "resume",
          purpose: "chat",
          workspaceId: "ws_f2a",
          metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
          env: {},
        },
      },
      { paseo: fakePaseo },
    )) as { env: Record<string, string> };
    assert.ok(reopenedF2a.env.HOME?.includes("a22222222"), `expected a22222222, got ${reopenedF2a.env.HOME}`);

    // F2(b): Auto finds no eligible account (a22222222 is in cooldown) -> open.before throws the same Auto error instead of bypassing exclusions
    await service.setDefault("auto");
    (controller as unknown as {
      setCooldown: (id: string, pool: "gemini", until: number, reason: "quota") => void;
    }).setCooldown("a22222222", "gemini", Date.now() + 60_000, "quota");
    await assert.rejects(
      () =>
        openHook(
          {
            request: {
              agentId: "ag-f2b",
              provider: "antigravity",
              reason: "resume",
              purpose: "chat",
              workspaceId: "ws_f2b",
              metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
              env: {},
            },
          },
          { paseo: fakePaseo },
        ),
      /Auto account routing found no eligible account/i,
    );
    controller.clearCooldown("a22222222");

    // F2(c): Created with CREATED_REDIRECT_METADATA_KEY from "default", then System hidden before first open -> converges cleanly without looping 5 times
    await service.setFallback({ enabled: true });
    await service.setDefault("a22222222");
    const createMetadata = {
      [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID,
      [CREATED_REDIRECT_METADATA_KEY]: { from: SYSTEM_ACCOUNT_ID, to: "a11111111", reason: "quota" },
    };
    const fakePaseoF2c = {
      agents: {
        ref: () => ({
          refresh: async () => null,
          setMetadata: async () => undefined,
        }),
      },
    };
    const openedF2c = (await openHook(
      {
        request: {
          agentId: "ag-f2c",
          provider: "antigravity",
          reason: "create",
          purpose: "chat",
          workspaceId: "ws_f2c",
          metadata: createMetadata,
          env: {},
        },
      },
      { paseo: fakePaseoF2c },
    )) as { env: Record<string, string> };
    assert.ok(openedF2c.env.HOME?.includes("a22222222"), `expected a22222222, got ${openedF2c.env.HOME}`);
  } finally {
    for (const remove of removers) await remove();
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts: F3 pre-removal active-agent check does not temporarily unhide System sign-in", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f3-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending);
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    await service.store.update((data) => {
      data.accounts = [
        {
          id: "a11111111",
          label: "OnlyProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "only@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111"];
    });
    (service as unknown as { setRuntime: (id: string, status: unknown) => void }).setRuntime("a11111111", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: null,
      plan: null,
      planCheckedAt: null,
    });
    await service.setSystemHidden(true, { force: true });

    let observedHiddenDuringCheck = false;
    let observedSystemVisibleDuringCheck = true;
    let autoPickDuringCheck: string | null = SYSTEM_ACCOUNT_ID;
    await assert.rejects(
      () =>
        service.remove("a11111111", {
          checkActiveAgents: async () => {
            const during = await service.state();
            observedHiddenDuringCheck = during.systemHidden;
            observedSystemVisibleDuringCheck = during.accounts.some((a) => a.id === SYSTEM_ACCOUNT_ID);
            autoPickDuringCheck = controller.pickBestSync(during.accounts, "gemini-4-neon-high", "order");
            return 1;
          },
        }),
      /active agent/i,
    );
    assert.equal(observedHiddenDuringCheck, true);
    assert.equal(observedSystemVisibleDuringCheck, false);
    assert.equal(autoPickDuringCheck, null);
    assert.equal((await service.state()).systemHidden, true);
  } finally {
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts & fallback: F4 uses last-known email for signed-out failing accounts and single live system email source", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f4-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const history = new AccountHistory(path.join(dir, "usage-history.json"));
  const service = new AccountService(history);
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending, { supportsModel: () => true });
  try {
    const nowIso = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const healthyQuota: QuotaGroup[] = [
      { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
    ];
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => "/fake/agy";
    (service as unknown as { ensureAccountProfile: (id: string) => Promise<string | null> }).ensureAccountProfile =
      async (id) => path.join(dir, "profiles", id, "home");
    await service.init();
    await service.store.update((data) => {
      data.systemEmail = "old@example.com";
      data.accounts = [
        {
          id: "a11111111",
          label: "DupProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "dup@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "DistinctProfile",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "other@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
    };
    for (const id of [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222"]) {
      svcInternal.setRuntime(id, {
        status: "signed-in",
        statusDetail: null,
        checkedAt: nowIso,
        quota: healthyQuota,
        plan: null,
        planCheckedAt: null,
      });
    }

    // F4(b): Live terminal switch updated usageHistory to dup@example.com while store.systemEmail is still old@example.com.
    // Display, systemDuplicateOf, and fallback same-email must all agree on dup@example.com!
    history.record(SYSTEM_ACCOUNT_ID, "dup@example.com", Date.now());
    const liveState = await service.state();
    assert.equal(liveState.accounts.find((a) => a.id === SYSTEM_ACCOUNT_ID)?.email, "dup@example.com");
    assert.equal(liveState.systemDuplicateOf, "a11111111");
    assert.equal(service.normalizedEmailOf(SYSTEM_ACCOUNT_ID), "dup@example.com");

    svcInternal.hasSignInFile = async () => true;
    const pickDetailed = (controller as unknown as {
      pickHealthyNextDetailed: (
        current: string,
        tried: ReadonlySet<string>,
        model: string,
        strategy: "order",
      ) => Promise<{
        id: string | null;
        decision?: { candidates: Array<{ accountId: string; reason: string }> };
      }>;
    }).pickHealthyNextDetailed.bind(controller);
    const fromSys = await pickDetailed(SYSTEM_ACCOUNT_ID, new Set([SYSTEM_ACCOUNT_ID]), "gemini-4-neon-high", "order");
    assert.equal(fromSys.id, "a22222222");
    assert.equal(fromSys.decision?.candidates.find((c) => c.accountId === "a11111111")?.reason, "same-email");

    // F4(a): Failing profile a11111111 is probed as signed-out (which clears account.email to null).
    // Fallback from a11111111 must STILL remember last-known dup@example.com and exclude default as same-email!
    svcInternal.hasSignInFile = async (id) => id !== "a11111111";
    await service.refreshOne("a11111111");
    assert.equal(service.knownStatus("a11111111"), "signed-out");
    assert.equal(service.store.get("a11111111")?.email, null);
    assert.equal(service.normalizedEmailOf("a11111111", { includeSignedOut: true }), "dup@example.com");

    const fromSignedOut = await pickDetailed("a11111111", new Set(["a11111111"]), "gemini-4-neon-high", "order");
    assert.equal(fromSignedOut.id, "a22222222");
    assert.equal(fromSignedOut.decision?.candidates.find((c) => c.accountId === SYSTEM_ACCOUNT_ID)?.reason, "same-email");
  } finally {
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/hooks: F5 previewAccountRemoval and countActiveAgentsOnAccount are read-only and never cancel newly queued switches", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f5-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    const record = { accountId: SYSTEM_ACCOUNT_ID, requestId: "req-fresh-other-client", source: "user" as const };
    await pending.writeRequest("ag-f5", record, null, async () => undefined);
    assert.equal(pending.requestState("ag-f5", "req-fresh-other-client"), "queued");

    // Stale list page does not yet reflect the newly queued pending switch in metadata
    const stalePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag-f5",
                title: "StalePageAgent",
                provider: "antigravity",
                status: "running",
                archivedAt: null,
                metadata: { [ACCOUNT_METADATA_KEY]: "a11111111" },
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };
    const preview = await previewAccountRemoval(stalePaseo as never, service, pending, SYSTEM_ACCOUNT_ID);
    const count = await countActiveAgentsOnAccount(stalePaseo as never, pending, SYSTEM_ACCOUNT_ID, {
      includePendingInbound: true,
    });
    assert.deepEqual(
      preview.pendingInboundAgents.map((a) => a.id),
      ["ag-f5"],
    );
    assert.equal(count, 1);
    assert.equal(pending.requestState("ag-f5", "req-fresh-other-client"), "queued");
  } finally {
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts: F6 setDefault/setWorkspaceDefault re-check systemHidden inside serialized store.update", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f6-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    await service.store.update((data) => {
      data.accounts = [
        {
          id: "a11111111",
          label: "ProfileOne",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "one@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111"];
    });
    (service as unknown as { setRuntime: (id: string, status: unknown) => void }).setRuntime("a11111111", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: null,
      plan: null,
      planCheckedAt: null,
    });

    // Fire hide + setDefault("default") + setWorkspaceDefault("ws_race", "default") concurrently:
    // hide queues first in store.update, so both subsequent writes must reject inside store.update.
    const hidePromise = service.setSystemHidden(true, { force: true });
    const defaultPromise = service.setDefault(SYSTEM_ACCOUNT_ID);
    const wsPromise = service.setWorkspaceDefault("ws_race", SYSTEM_ACCOUNT_ID);

    await hidePromise;
    await assert.rejects(() => defaultPromise, /hidden/i);
    await assert.rejects(() => wsPromise, /hidden/i);

    const state = await service.state();
    assert.equal(state.systemHidden, true);
    assert.equal(state.defaultAccountId, "a11111111");
    assert.equal(state.workspaceDefaults?.["ws_race"], undefined);
  } finally {
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/accounts: F7 concurrent sign-out of the last two profiles persists systemHidden=false on disk", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f7-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    await service.store.update((data) => {
      data.accounts = [
        {
          id: "a11111111",
          label: "ProfileOne",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "one@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "ProfileTwo",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "two@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222"];
    });
    const nowIso = new Date().toISOString();
    const setRuntime = (service as unknown as { setRuntime: (id: string, status: unknown) => void }).setRuntime.bind(
      service,
    );
    for (const id of ["a11111111", "a22222222"]) {
      setRuntime(id, {
        status: "signed-in",
        statusDetail: null,
        checkedAt: nowIso,
        quota: null,
        plan: null,
        planCheckedAt: null,
      });
    }
    await service.setSystemHidden(true, { force: true });
    assert.equal((await service.state()).systemHidden, true);

    await Promise.all([service.signOut("a11111111"), service.signOut("a22222222")]);

    const storePath = path.join(dir, "plugin-data", "antigravity-accounts", "accounts.json");
    const persisted = await new AccountStore(() => storePath).load();
    assert.equal(persisted.systemHidden, false);
    assert.equal((await service.state()).systemHidden, false);
  } finally {
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/hooks: F8 post-turn 15s delayed refresh skips default when System sign-in was hidden during the delay", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-f8-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    await service.store.update((data) => {
      data.accounts = [
        {
          id: "a11111111",
          label: "ProfileOne",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "one@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111"];
    });
    (service as unknown as { setRuntime: (id: string, status: unknown) => void }).setRuntime("a11111111", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: null,
      plan: null,
      planCheckedAt: null,
    });

    const refreshed: string[] = [];
    service.refreshOne = (async (id: string) => {
      refreshed.push(id);
    }) as typeof service.refreshOne;

    removers = registerHooks(fakeServer as never, service, pending);
    const turnAfter = hooks.get("agent.turn.after")!;
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: "antigravity",
              status: "idle",
              archivedAt: null,
              metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
            },
          }),
        }),
      },
    };

    t.mock.timers.enable({ apis: ["setTimeout"] });
    await turnAfter(
      {
        agent: {
          id: "ag-f8",
          provider: "antigravity",
          metadata: { [ACCOUNT_METADATA_KEY]: SYSTEM_ACCOUNT_ID },
        },
        turnId: "turn-1",
      },
      { paseo: fakePaseo },
    );
    // Let runPostTurn schedule the 15s timer while System sign-in is still visible
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Hide System sign-in before the 15s timer fires
    await service.setSystemHidden(true, { force: true });
    t.mock.timers.tick(16_000);
    assert.deepEqual(refreshed, []);
  } finally {
    t.mock.timers.reset();
    for (const remove of removers) await remove();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/fallback: F9 previewRouting matches actual fallback same-email exclusion when workspace default is unusable", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const healthyQuota: QuotaGroup[] = [
    { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
  ];
  const accounts = [
    {
      id: "default",
      label: "System",
      kind: "system" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "dup@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: healthyQuota,
      createdAt: null,
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a90000001",
      label: "UnusableWorkspaceDefault",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "dup@example.com",
      plan: null,
      statusDetail: "Leaked credential",
      checkedAt: new Date().toISOString(),
      quota: healthyQuota,
      createdAt: new Date().toISOString(),
      usable: false,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
    {
      id: "a90000002",
      label: "DistinctProfile",
      kind: "profile" as const,
      isDefaultForNewAgents: false,
      status: "signed-in" as const,
      email: "other@example.com",
      plan: null,
      statusDetail: null,
      checkedAt: new Date().toISOString(),
      quota: healthyQuota,
      createdAt: new Date().toISOString(),
      usable: true,
      fallbackEnabled: true,
      cooldowns: [],
      note: null,
      supportedModels: null,
    },
  ];
  const mockService = {
    init: async () => undefined,
    store: {
      readonlyData: () => ({
        systemHidden: false,
        systemEmail: "dup@example.com",
        systemFallbackEnabled: true,
        accounts: [
          { id: "a90000001", email: "dup@example.com", unsafeDetail: "Leaked credential", fallbackEnabled: true },
          { id: "a90000002", email: "other@example.com", unsafeDetail: null, fallbackEnabled: true },
        ],
        order: ["default", "a90000001", "a90000002"],
      }),
      get: (id: string) =>
        id === "default"
          ? undefined
          : id === "a90000001"
            ? { id, email: "dup@example.com", unsafeDetail: "Leaked credential", fallbackEnabled: true }
            : { id, email: "other@example.com", unsafeDetail: null, fallbackEnabled: true },
    },
    isSystemHidden: () => false,
    normalizedEmailOf: (id: string) => (id === "a90000002" ? "other@example.com" : "dup@example.com"),
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: (wsId: string | null | undefined) => (wsId === "ws_unusable" ? "a90000001" : null),
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => accounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: () => "signed-in" as const,
    knownQuota: () => healthyQuota,
    cachedAccountsSnapshot: () => accounts,
    state: async () => ({
      accounts,
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy: "order" as const, preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: (id: string) => id === "a90000001",
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    refreshOne: async () => undefined,
  };
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, { supportsModel: () => true });

  const preview = await controller.previewRouting("gemini-4-neon-high", "ws_unusable");
  const actual = await controller.pickHealthyNext("a90000001", new Set(["a90000001"]), "gemini-4-neon-high", "order");

  assert.equal(preview.candidates.find((c) => c.accountId === "a90000001")?.reason, "unusable");
  assert.equal(preview.candidates.find((c) => c.accountId === "default")?.reason, "same-email");
  assert.equal(preview.chosenId, "a90000002");
  assert.equal(actual, "a90000002");
  assert.equal(preview.chosenId, actual);

  controller.dispose();
  await pending.dispose();
});

test("server/hooks: R1 create.before redirects visible System sign-in when quota is exhausted and fallback is enabled", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-r1-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending, { supportsModel: () => true });
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    const nowIso = new Date().toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const exhaustedQuota: QuotaGroup[] = [
      { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0, resetTime: future, disabled: false }] },
    ];
    const healthyQuota: QuotaGroup[] = [
      { name: "Gemini", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
    ];
    await service.store.update((data) => {
      data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      data.systemHidden = false;
      data.systemEmail = "sys@example.com";
      data.fallback = { enabled: true, retries: 1, strategy: "order", preemptiveThreshold: 0 };
      data.accounts = [
        {
          id: "a11111111",
          label: "HealthyProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "other@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
    };
    svcInternal.setRuntime(SYSTEM_ACCOUNT_ID, {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: exhaustedQuota,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.setRuntime("a11111111", {
      status: "signed-in",
      statusDetail: null,
      checkedAt: nowIso,
      quota: healthyQuota,
      plan: null,
      planCheckedAt: null,
    });
    svcInternal.hasSignInFile = async () => true;

    removers = registerHooks(fakeServer as never, service, pending, controller);
    const createHook = hooks.get("agent.create.before")!;
    const created = (await createHook(
      {
        request: {
          workspaceId: "ws_r1",
          config: { provider: "antigravity", model: "gemini-4-neon-high" },
          metadata: {},
        },
      },
      {},
    )) as { metadata?: Record<string, unknown> } | undefined;

    assert.equal(created?.metadata?.[ACCOUNT_METADATA_KEY], SYSTEM_ACCOUNT_ID);
    assert.deepEqual(created?.metadata?.[CREATED_REDIRECT_METADATA_KEY], {
      from: SYSTEM_ACCOUNT_ID,
      to: "a11111111",
      reason: "quota",
    });
  } finally {
    for (const remove of removers) await remove();
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/hooks: R2 open.before preserves v0.6.1 !queued gating for non-hidden ignored pending switches with unconfirmed replay intent", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-v062-r2-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(service, pending);
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    const nowIso = new Date().toISOString();
    await service.store.update((data) => {
      data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      data.systemHidden = false;
      data.fallback = { enabled: false, retries: 0, strategy: "order", preemptiveThreshold: 0 };
      data.accounts = [
        {
          id: "a11111111",
          label: "CurrentProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "one@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a22222222",
          label: "ReplayOriginProfile",
          createdAt: "2026-12-02T00:00:00.000Z",
          email: "two@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
        {
          id: "a33333333",
          label: "ReplayTargetProfile",
          createdAt: "2026-12-03T00:00:00.000Z",
          email: "three@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111", "a22222222", "a33333333"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
      ensureAccountProfile: (id: string) => Promise<string | null>;
    };
    for (const id of ["a11111111", "a22222222", "a33333333"]) {
      svcInternal.setRuntime(id, {
        status: "signed-in",
        statusDetail: null,
        checkedAt: nowIso,
        quota: null,
        plan: null,
        planCheckedAt: null,
      });
    }
    svcInternal.hasSignInFile = async () => true;
    svcInternal.ensureAccountProfile = async (id) => path.join(dir, "profiles", id, "home");

    // Seed an unconfirmed replay redirect intent AND a revoked (ignored) non-hidden queued switch on a visible account
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: "antigravity",
              model: "gemini-4-neon-high",
              status: "closed",
              archivedAt: null,
              updatedAt: nowIso,
              metadata: {
                [ACCOUNT_METADATA_KEY]: "a11111111",
                [PENDING_ACCOUNT_METADATA_KEY]: {
                  accountId: "a33333333",
                  requestId: "req-revoked-non-hidden",
                  source: "user",
                },
              },
            },
          }),
          setMetadata: async () => undefined,
        }),
      },
    };
    pending.revokeRequest("ag-r2", "req-revoked-non-hidden");
    const gen = pending.beginOpen("ag-r2", { [ACCOUNT_METADATA_KEY]: "a11111111" });
    pending.commitOpenAccount(
      fakePaseo as never,
      {
        agentId: "ag-r2",
        gen,
        openedAt: Date.now(),
        confirmed: false,
        persistedToHost: false,
        accountId: "a33333333",
        forAccount: "a11111111",
        redirectFrom: "a22222222",
        consumedRequestId: null,
        sawClosedPhase: false,
        persistent: true,
      },
      false,
    );

    removers = registerHooks(fakeServer as never, service, pending, controller);
    const openHook = hooks.get("agent.open.before")!;
    const reopened = (await openHook(
      {
        request: {
          agentId: "ag-r2",
          provider: "antigravity",
          reason: "resume",
          purpose: "chat",
          workspaceId: "ws_r2",
          metadata: {
            [ACCOUNT_METADATA_KEY]: "a11111111",
            [PENDING_ACCOUNT_METADATA_KEY]: {
              accountId: "a33333333",
              requestId: "req-revoked-non-hidden",
              source: "user",
            },
          },
          env: {},
        },
      },
      { paseo: fakePaseo },
    )) as { env: Record<string, string> };

    // Matches v0.6.1 (!queued): ignored non-hidden queued switch still suppresses replayRedirect & automaticOrigin, keeping a11111111
    assert.ok(reopened.env.HOME?.includes("a11111111"), `expected a11111111 home, got ${reopened.env.HOME}`);
  } finally {
    for (const remove of removers) await remove();
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("server/agy: ensureNoBrowserBin creates idempotent 0700 stubs and rejects symlinked or delimiter paths", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-no-browser-bin-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  const prevTmpDir = process.env.TMPDIR;
  try {
    if (process.platform === "win32") {
      assert.equal(await ensureNoBrowserBin(dir), null);
      return;
    }

    const [binDir, concurrentBinDir] = await Promise.all([
      ensureNoBrowserBin(dir),
      ensureNoBrowserBin(dir),
    ]);
    const expectedDir = path.join(dir, "no-browser-bin");
    assert.equal(binDir, expectedDir);
    assert.equal(concurrentBinDir, expectedDir);

    const inodes = new Map<string, number>();
    for (const name of ["open", "xdg-open"]) {
      const stubPath = path.join(expectedDir, name);
      const stat = await fs.lstat(stubPath);
      assert.equal(stat.isSymbolicLink(), false);
      assert.equal(stat.isFile(), true);
      assert.equal(stat.mode & 0o777, 0o700);
      assert.equal(await fs.readFile(stubPath, "utf8"), "#!/bin/sh\nexit 1\n");
      inodes.set(name, stat.ino);
    }

    // Repeated invocation is idempotent and skips rewriting valid stubs.
    assert.equal(await ensureNoBrowserBin(dir), expectedDir);
    for (const name of ["open", "xdg-open"]) {
      const stat = await fs.lstat(path.join(expectedDir, name));
      assert.equal(stat.ino, inodes.get(name));
    }

    // Symlinked no-browser-bin directory must be rejected.
    const symlinkBase = path.join(dir, "symlink-base");
    await fs.mkdir(symlinkBase, { recursive: true });
    await fs.symlink(expectedDir, path.join(symlinkBase, "no-browser-bin"));
    assert.equal(await ensureNoBrowserBin(symlinkBase), null);

    // Base directory containing PATH delimiter must be rejected when passed explicitly.
    const colonBase = path.join(dir, `has${path.delimiter}colon`);
    await fs.mkdir(colonBase, { recursive: true });
    assert.equal(await ensureNoBrowserBin(colonBase), null);

    // When no explicit baseDir is passed and default dataDir contains PATH delimiter, fall back to a private tmpdir location.
    const fallbackTmp = path.join(dir, "fallback-tmp");
    await fs.mkdir(fallbackTmp, { recursive: true, mode: 0o700 });
    process.env.PASEO_HOME = colonBase;
    process.env.TMPDIR = fallbackTmp;
    const expectedFallback = path.join(
      fallbackTmp,
      `paseo-antigravity-no-browser-${process.getuid?.() ?? "user"}`,
    );
    const fallbackBin = await ensureNoBrowserBin();
    assert.equal(fallbackBin, expectedFallback);
    const fallbackStat = await fs.lstat(expectedFallback);
    assert.equal(fallbackStat.isSymbolicLink(), false);
    assert.equal(fallbackStat.isDirectory(), true);
    assert.equal(fallbackStat.mode & 0o777, 0o700);
  } finally {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    if (prevTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test(
  "server/agy: probeAccountIdentity intercepts open via no-browser-bin, fails closed on symlinked bin, keeps system env intact, and stops immediately on Waiting for authentication",
  { skip: process.platform === "win32" },
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-no-browser-probe-test-"));
    const decoyBin = path.join(dir, "decoy-bin");
    const decoyOpen = path.join(decoyBin, "open");
    const decoyMarker = path.join(dir, "decoy-called.txt");
    const reportFile = path.join(dir, "probe-report.json");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    const prevPath = process.env.PATH;
    const prevForceFile = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    const prevSsh = process.env.SSH_CONNECTION;
    try {
      await fs.mkdir(decoyBin, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        decoyOpen,
        `#!/bin/sh\nprintf '%s' "$*" > ${JSON.stringify(decoyMarker)}\nexit 0\n`,
        { mode: 0o700 },
      );
      await fs.writeFile(
        fakeAgy,
        `#!${process.execPath}
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const which = spawnSync("/bin/sh", ["-c", "command -v open"], { encoding: "utf8" });
const opened = spawnSync("open", ["https://accounts.google.com/test"], { encoding: "utf8" });
fs.writeFileSync(
  ${JSON.stringify(reportFile)},
  JSON.stringify({
    resolvedOpen: (which.stdout || "").trim(),
    openStatus: opened.status,
    forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
    sshConnection: process.env.SSH_CONNECTION ?? null,
  }),
  "utf8",
);
process.stdout.write("Waiting for authentication (timeout 60s)...\\n");
setTimeout(() => {}, 30_000);
`,
        { mode: 0o755 },
      );

      delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      delete process.env.SSH_CONNECTION;
      process.env.PATH = prevPath ? `${decoyBin}${path.delimiter}${prevPath}` : decoyBin;

      const customEnv = commandEnv(SYSTEM_ACCOUNT_ID, { noBrowserBin: "/tmp/custom-no-browser" });
      assert.equal(customEnv.PATH?.startsWith(`/tmp/custom-no-browser${path.delimiter}`), true);
      assert.equal(customEnv.BROWSER, "/usr/bin/false");
      assert.equal(customEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
      assert.equal(customEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
      assert.equal(customEnv.SSH_CONNECTION, undefined);

      const t0 = Date.now();
      const probed = await probeAccountIdentity(fakeAgy, SYSTEM_ACCOUNT_ID, 5000, dir);
      const elapsed = Date.now() - t0;

      assert.deepEqual(probed, { status: "signed-out", email: null });
      assert.ok(elapsed < 2500, `expected early stop well under 5000ms timeout, got ${elapsed}ms`);

      const report = JSON.parse(await fs.readFile(reportFile, "utf8")) as {
        resolvedOpen: string;
        openStatus: number | null;
        forceFileStorage: string | null;
        sshConnection: string | null;
      };
      assert.equal(report.resolvedOpen, path.join(dir, "no-browser-bin", "open"));
      assert.equal(report.openStatus, 1);
      assert.equal(report.forceFileStorage, null);
      assert.equal(report.sshConnection, null);
      assert.equal(await fs.stat(decoyMarker).then(() => true, () => false), false);

      // Fail closed when no-browser-bin is a symlink: must return error without spawning fakeAgy at all.
      await fs.rm(reportFile, { force: true });
      const symlinkBase = path.join(dir, "symlink-probe-base");
      await fs.mkdir(symlinkBase, { recursive: true, mode: 0o700 });
      await fs.symlink(path.join(dir, "no-browser-bin"), path.join(symlinkBase, "no-browser-bin"));
      const failedClosed = await probeAccountIdentity(fakeAgy, SYSTEM_ACCOUNT_ID, 5000, symlinkBase);
      assert.deepEqual(failedClosed, { status: "error", email: null });
      assert.equal(await fs.stat(reportFile).then(() => true, () => false), false);
      assert.equal(await fs.stat(decoyMarker).then(() => true, () => false), false);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevForceFile === undefined) delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
      else process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = prevForceFile;
      if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = prevSsh;
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

test("server/hooks: openModelFromSnapshot ignores non-Antigravity snapshot models on cross-provider switch", () => {
  // Existing Antigravity agent keeps its snapshot model.
  assert.equal(
    openModelFromSnapshot({ provider: "antigravity", model: "gemini-4-neon" }, "resume", "gemini-4-carbon"),
    "gemini-4-neon",
  );
  assert.equal(
    openModelFromSnapshot({ provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" }, "create", null),
    "gemini-4-neon",
  );
  assert.equal(
    openModelFromSnapshot({ provider: "antigravity", model: null }, "create", "gemini-4-neon"),
    null,
  );

  // Cross-provider switch (e.g. OpenCode or Codex -> Antigravity) must not reuse the foreign model
  // or a stale CREATED_MODEL_METADATA_KEY from an earlier Antigravity creation.
  assert.equal(
    openModelFromSnapshot({ provider: "opencode", model: "opencode/deepseek-v4.1-flash-free" }, "create", null),
    null,
  );
  assert.equal(
    openModelFromSnapshot({ provider: "opencode", model: "sub2api/gpt-6.2-sol" }, "create", "claude-opus-5-5"),
    null,
  );
  assert.equal(
    openModelFromSnapshot({ provider: "codex", model: "gpt-6.2-sol" }, "resume", "gemini-4-neon"),
    null,
  );

  // Missing/unknown snapshot provider fails safe to null instead of trusting an unverified model.
  assert.equal(openModelFromSnapshot({ provider: null, model: "gemini-4-neon" }, "create", "gemini-4-neon"), null);
  assert.equal(openModelFromSnapshot({ provider: undefined, model: "gemini-4-neon" }, "resume", null), null);

  // Brand-new Antigravity agent without a persisted snapshot still uses createdModel only on create.
  assert.equal(openModelFromSnapshot(null, "create", "gemini-4-neon"), "gemini-4-neon");
  assert.equal(openModelFromSnapshot(null, "resume", "gemini-4-neon"), null);
  assert.equal(openModelFromSnapshot(null, "refresh", "gemini-4-neon"), null);
  assert.equal(openModelFromSnapshot(null, "import", "gemini-4-neon"), null);
  assert.equal(openModelFromSnapshot(null, "create", null), null);
});

test("server/hooks: agent.open.before allows cross-provider switch onto Antigravity when pre-switch snapshot has a foreign model", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-provider-switch-test-"));
  const prevPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  const service = new AccountService();
  const pending = new PendingSwitches(() => false);
  const checkedModels: Array<{ accountId: string; model: string | null | undefined }> = [];
  const supported = new Set(["gemini-4-neon"]);
  const controller = new FallbackController(service, pending, {
    supportsModel: (accountId, model) => {
      checkedModels.push({ accountId, model });
      return model ? supported.has(model) : null;
    },
    ensureModelSupport: async (accountId, model) => {
      checkedModels.push({ accountId, model });
      return model ? supported.has(model) : null;
    },
    isCatalogFresh: () => true,
  });
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const fakeServer = {
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => undefined;
    },
  };
  let removers: Array<() => void | Promise<void>> = [];
  try {
    (service as unknown as { agy: () => Promise<string | null> }).agy = async () => null;
    await service.init();
    const nowIso = new Date().toISOString();
    await service.store.update((data) => {
      data.defaultAccountId = SYSTEM_ACCOUNT_ID;
      data.systemHidden = false;
      data.fallback = { enabled: true, retries: 2, strategy: "order", preemptiveThreshold: 0 };
      data.accounts = [
        {
          id: "a11111111",
          label: "BackupProfile",
          createdAt: "2026-12-01T00:00:00.000Z",
          email: "backup@example.com",
          credentialFiles: [],
          unsafeDetail: null,
          fallbackEnabled: true,
          note: null,
        },
      ];
      data.order = [SYSTEM_ACCOUNT_ID, "a11111111"];
    });
    const svcInternal = service as unknown as {
      setRuntime: (id: string, status: unknown) => void;
      hasSignInFile: (id: string) => Promise<boolean>;
      ensureAccountProfile: (id: string) => Promise<string | null>;
    };
    const healthyQuota: QuotaGroup[] = [
      {
        name: "Gemini Models",
        buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.95, resetTime: null, disabled: false }],
      },
    ];
    for (const id of [SYSTEM_ACCOUNT_ID, "a11111111"]) {
      svcInternal.setRuntime(id, {
        status: "signed-in",
        statusDetail: null,
        checkedAt: nowIso,
        quota: healthyQuota,
        plan: null,
        planCheckedAt: null,
      });
    }
    svcInternal.hasSignInFile = async () => true;
    svcInternal.ensureAccountProfile = async (id) => path.join(dir, "profiles", id, "home");

    let currentSnapshot = {
      id: "ag-switch-1",
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
      status: "idle",
      archivedAt: null,
      updatedAt: nowIso,
      metadata: {
        [CREATED_MODEL_METADATA_KEY]: "claude-opus-5-5",
      } as Record<string, unknown>,
    };
    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: currentSnapshot }),
          setMetadata: async () => undefined,
        }),
      },
    };

    removers = registerHooks(fakeServer as never, service, pending, controller);
    const openHook = hooks.get("agent.open.before")!;

    // 1. Cross-provider switch (OpenCode -> Antigravity) with a foreign snapshot model and stale
    // createdModel succeeds on the healthy default account without probing unsupported foreign models.
    const switched = (await openHook(
      {
        request: {
          agentId: "ag-switch-1",
          provider: "antigravity",
          reason: "create",
          purpose: "interactive",
          workspaceId: "ws_switch",
          metadata: { [CREATED_MODEL_METADATA_KEY]: "claude-opus-5-5" },
          env: {},
        },
      },
      { paseo: fakePaseo },
    )) as { env: Record<string, string> };
    assert.ok(switched && typeof switched.env === "object");
    const nonNullModelChecks = checkedModels.filter((entry) => entry.model != null && entry.model !== "");
    assert.deepEqual(
      nonNullModelChecks,
      [],
      `expected no non-null model support probes for foreign snapshot, got ${JSON.stringify(nonNullModelChecks)}`,
    );

    // A Codex tab has no Antigravity binding. Its picker and launch should
    // both use the configured profile even when System is also healthy.
    await service.setDefault("a11111111");
    currentSnapshot = { ...currentSnapshot, id: "ag-from-codex", provider: "codex", model: "gpt-example" };
    const fromCodex = await openHook({
      request: {
        agentId: currentSnapshot.id, provider: "antigravity", reason: "create",
        purpose: "interactive", workspaceId: "ws_switch", metadata: {}, env: {},
      },
    }, { paseo: fakePaseo }) as { env: Record<string, string> };
    assert.match(fromCodex.env.HOME, /profiles[/\\]a11111111[/\\]home$/);
    assert.equal(fromCodex.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.ok(!checkedModels.some(entry => entry.model === "gpt-example"));
    await service.setDefault(SYSTEM_ACCOUNT_ID);

    // 2. Native Antigravity snapshot with an unsupported Antigravity model still fails fast on create.
    currentSnapshot = {
      ...currentSnapshot,
      id: "ag-switch-2",
      provider: "antigravity",
      model: "claude-opus-5-5",
    };
    await assert.rejects(
      () =>
        openHook(
          {
            request: {
              agentId: "ag-switch-2",
              provider: "antigravity",
              reason: "create",
              purpose: "interactive",
              workspaceId: "ws_switch",
              metadata: {},
              env: {},
            },
          },
          { paseo: fakePaseo },
        ),
      /No healthy account is available for this agent/,
    );

    // 3. Cross-provider switch still blocks when all accounts are genuinely unhealthy (signed-out).
    for (const id of [SYSTEM_ACCOUNT_ID, "a11111111"]) {
      svcInternal.setRuntime(id, {
        status: "signed-out",
        statusDetail: "not signed in",
        checkedAt: nowIso,
        quota: null,
        plan: null,
        planCheckedAt: null,
      });
    }
    currentSnapshot = {
      ...currentSnapshot,
      id: "ag-switch-3",
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
    };
    await assert.rejects(
      () =>
        openHook(
          {
            request: {
              agentId: "ag-switch-3",
              provider: "antigravity",
              reason: "create",
              purpose: "interactive",
              workspaceId: "ws_switch",
              metadata: {},
              env: {},
            },
          },
          { paseo: fakePaseo },
        ),
      /No healthy account is available for this agent/,
    );
  } finally {
    for (const remove of removers) await remove();
    controller.dispose();
    await pending.dispose();
    await service.dispose();
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
