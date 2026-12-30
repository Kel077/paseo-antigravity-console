import assert from "node:assert/strict";
import test from "node:test";
import type { AccountSummary, QuotaGroup } from "../shared/contracts";
import { pickBestLocal } from "../client/quota";
import { FallbackController } from "../server/fallback";
import { PendingSwitches } from "../server/hooks";

function makeAccount(
  id: string,
  label: string,
  email: string,
  quota: QuotaGroup[],
  status: AccountSummary["status"] = "signed-in",
): AccountSummary {
  return {
    id,
    label,
    kind: "profile",
    isDefaultForNewAgents: false,
    status,
    email,
    plan: "Google AI Pro",
    statusDetail: null,
    checkedAt: new Date().toISOString(),
    quota,
    createdAt: new Date().toISOString(),
    usable: true,
    fallbackEnabled: true,
    cooldowns: [],
    note: null,
    supportedModels: ["gemini-4-neon", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-v1"],
  };
}

test("server/fallback & client/quota: reset strategy never picks 5h-exhausted account over healthy accounts", async () => {
  const now = Date.now();
  const h = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

  // A (hy04-like): earliest reset, Gemini 5h exhausted (0%), Claude/GPT 100% with null resetTime
  const quotaA: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0, resetTime: h(3), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.72, resetTime: h(8), disabled: false },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
        { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      ],
    },
  ];
  // B (8232-like): healthy, resets sooner than C
  const quotaB: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.58, resetTime: h(4.5), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.89, resetTime: h(27), disabled: false },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
        { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      ],
    },
  ];
  // C (yuzifei7-like): 100% remaining, resets latest
  const quotaC: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: h(5), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: h(72), disabled: false },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
        { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      ],
    },
  ];

  const accounts = [
    makeAccount("a00000001", "hy04", "a@example.com", quotaA),
    makeAccount("a00000002", "8232", "b@example.com", quotaB),
    makeAccount("a00000003", "yuzifei7", "c@example.com", quotaC),
  ];
  let strategy: "reset" | "quota" | "order" = "reset";
  let currentAccounts = accounts;

  const mockService = {
    init: async () => undefined,
    store: {
      get: (id: string) => {
        const found = currentAccounts.find((a) => a.id === id);
        return found ? { ...found, unsafeDetail: null, fallbackEnabled: true } : undefined;
      },
      readonlyData: () => ({ systemFallbackEnabled: true, order: currentAccounts.map((a) => a.id) }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy, preemptiveThreshold: 0 }),
    labelOf: (id: string) => currentAccounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: (id: string) => currentAccounts.find((a) => a.id === id)?.status ?? "unknown",
    knownQuota: (id: string) => currentAccounts.find((a) => a.id === id)?.quota ?? null,
    normalizedEmailOf: (id: string) => currentAccounts.find((a) => a.id === id)?.email ?? null,
    cachedAccountsSnapshot: () => currentAccounts,
    state: async () => ({
      accounts: currentAccounts,
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy, preemptiveThreshold: 0 },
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

  // 1) Pure Gemini under reset -> B (not A), A marked exhausted
  assert.equal(controller.pickBestSync(accounts, "gemini-4-neon", "reset"), "a00000002");
  assert.equal(pickBestLocal(accounts, "gemini-4-neon", "reset", now)?.id, "a00000002");
  const neonPreview = await controller.previewRouting("gemini-4-neon");
  assert.equal(neonPreview.chosenId, "a00000002");
  assert.equal(neonPreview.candidates.find((c) => c.accountId === "a00000001")?.reason, "exhausted");

  // 2) Gemini-named Orchestrator under reset -> B (not A), A blocked with "quota"
  assert.equal(await controller.healthOf("a00000001", "gemini-pro-orchestrator-neon"), "quota");
  assert.equal(controller.pickBestSync(accounts, "gemini-pro-orchestrator-neon", "reset"), "a00000002");
  assert.equal(pickBestLocal(accounts, "gemini-pro-orchestrator-neon", "reset", now)?.id, "a00000002");
  const orchPreview = await controller.previewRouting("gemini-pro-orchestrator-neon");
  assert.equal(orchPreview.chosenId, "a00000002");
  assert.equal(orchPreview.pool, "unknown");
  assert.equal(orchPreview.candidates.find((c) => c.accountId === "a00000001")?.reason, "exhausted");

  // 3) Generic model=null under reset -> B (not A)
  assert.equal(controller.pickBestSync(accounts, null, "reset"), "a00000002");
  assert.equal(pickBestLocal(accounts, null, "reset", now)?.id, "a00000002");
  assert.equal((await controller.previewRouting(null)).chosenId, "a00000002");
  assert.equal(await controller.pickHealthyBest(null), "a00000002");

  // 4) Gemini-named Orchestrator under quota -> C (100%) > B (58%), A blocked
  strategy = "quota";
  assert.equal(controller.pickBestSync(accounts, "gemini-pro-orchestrator-neon", "quota"), "a00000003");
  assert.equal(pickBestLocal(accounts, "gemini-pro-orchestrator-neon", "quota", now)?.id, "a00000003");

  // 5) model=null when ALL accounts have gemini=0 & third-party=100% -> still picks an account
  strategy = "reset";
  currentAccounts = [makeAccount("a00000001", "hy04", "a@example.com", quotaA)];
  assert.equal(controller.pickBestSync(currentAccounts, null, "reset"), "a00000001");
  assert.equal(pickBestLocal(currentAccounts, null, "reset", now)?.id, "a00000001");

  // 6) model=null when ALL pools on ALL accounts are exhausted -> returns null
  const allEmptyQuota: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0, resetTime: h(3), disabled: false }],
    },
    {
      name: "Claude and GPT models",
      buckets: [{ id: "3p-5h", name: "5h", window: "5h", remainingFraction: 0, resetTime: h(3), disabled: false }],
    },
  ];
  currentAccounts = [makeAccount("a00000001", "hy04", "a@example.com", allEmptyQuota)];
  assert.equal(controller.pickBestSync(currentAccounts, null, "reset"), null);
  assert.equal(pickBestLocal(currentAccounts, null, "reset", now), null);

  controller.dispose();
  await pending.dispose();
});

test("server/fallback: reset strategy skips unknown unsigned-in profile without probing", async () => {
  const future = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const healthyQuota: QuotaGroup[] = [
    { name: "Gemini Models", buckets: [{ id: "g", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: future, disabled: false }] },
  ];
  const accounts = [
    makeAccount("a00000001", "unsigned", "u@example.com", [], "unknown"),
    makeAccount("a00000002", "healthy", "h@example.com", healthyQuota, "signed-in"),
  ];
  const probed: string[] = [];
  const mockService = {
    init: async () => undefined,
    store: {
      get: (id: string) => {
        const found = accounts.find((a) => a.id === id);
        return found ? { ...found, unsafeDetail: null, fallbackEnabled: true } : undefined;
      },
      readonlyData: () => ({ systemFallbackEnabled: true, order: accounts.map((a) => a.id) }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "reset" as const, preemptiveThreshold: 0 }),
    labelOf: (id: string) => accounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: (id: string) => accounts.find((a) => a.id === id)?.status ?? "unknown",
    knownQuota: (id: string) => accounts.find((a) => a.id === id)?.quota ?? null,
    normalizedEmailOf: (id: string) => accounts.find((a) => a.id === id)?.email ?? null,
    cachedAccountsSnapshot: () => accounts,
    state: async () => ({
      accounts,
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy: "reset" as const, preemptiveThreshold: 0 },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async (id: string) => id === "a00000002",
    refreshOne: async (id: string) => {
      probed.push(id);
    },
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, {
    supportsModel: () => true,
  });

  const picked = await controller.pickHealthyBest("gemini-4-neon");
  assert.equal(picked, "a00000002");
  assert.deepEqual(probed, []);

  controller.dispose();
  await pending.dispose();
});

test("server/fallback & client/quota: reset strategy demotes near-empty (<=10%) 5h accounts below healthy accounts and re-probes stale low-quota cache", async () => {
  const now = Date.now();
  const h = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const mkQuota = (fiveH: number, fiveHResetH: number, weekly: number, weeklyResetH: number): QuotaGroup[] => [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: fiveH, resetTime: h(fiveHResetH), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: weekly, resetTime: h(weeklyResetH), disabled: false },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { id: "3p-5h", name: "5h", window: "5h", remainingFraction: 1, resetTime: null, disabled: false },
        { id: "3p-weekly", name: "Weekly", window: "weekly", remainingFraction: 1, resetTime: null, disabled: false },
      ],
    },
  ];

  let preemptiveThreshold = 0;
  let currentAccounts: AccountSummary[] = [
    makeAccount("a00000001", "yuzifei7", "a@example.com", mkQuota(0.03, 2, 0.42, 48)),
    makeAccount("a00000002", "8232", "b@example.com", mkQuota(0.78, 3.5, 0.89, 168)),
    makeAccount("a00000003", "hy04", "c@example.com", mkQuota(1.0, 5, 1.0, 168)),
  ];
  const probed: string[] = [];
  let onRefresh: ((id: string) => void) | null = null;

  const mockService = {
    init: async () => undefined,
    store: {
      get: (id: string) => {
        const found = currentAccounts.find((a) => a.id === id);
        return found ? { ...found, unsafeDetail: null, fallbackEnabled: true } : undefined;
      },
      readonlyData: () => ({ systemFallbackEnabled: true, order: currentAccounts.map((a) => a.id) }),
    },
    setCooldownProvider() {},
    setDefaultResolver() {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "reset" as const, preemptiveThreshold }),
    labelOf: (id: string) => currentAccounts.find((a) => a.id === id)?.label ?? id,
    knownStatus: (id: string) => currentAccounts.find((a) => a.id === id)?.status ?? "unknown",
    knownQuota: (id: string) => currentAccounts.find((a) => a.id === id)?.quota ?? null,
    normalizedEmailOf: (id: string) => currentAccounts.find((a) => a.id === id)?.email ?? null,
    cachedAccountsSnapshot: () => currentAccounts,
    state: async () => ({
      accounts: currentAccounts,
      defaultAccountId: "auto" as const,
      fallback: { enabled: true, retries: 1, strategy: "reset" as const, preemptiveThreshold },
      revision: 1,
    }),
    assertAccountOpenable() {},
    isRemoving: () => false,
    isUnsafe: () => false,
    lastProbeTimedOut: () => false,
    hasSignInFile: async () => true,
    refreshOne: async (id: string) => {
      probed.push(id);
      onRefresh?.(id);
    },
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, {
    supportsModel: () => true,
  });

  // 1) Near-empty A (5h=3%, resets earliest) must be demoted below healthy B (5h=78%) across all models and entry points.
  for (const model of ["gemini-4-neon", "gemini-pro-orchestrator-neon", null] as const) {
    assert.equal(controller.pickBestSync(currentAccounts, model, "reset"), "a00000002");
    assert.equal(pickBestLocal(currentAccounts, model, "reset", now, preemptiveThreshold)?.id, "a00000002");
    assert.equal((await controller.previewRouting(model)).chosenId, "a00000002");
    assert.equal(await controller.pickHealthyBest(model), "a00000002");
  }

  // 2) Custom preemptiveThreshold=0.20 demotes an account at 18% below a healthy 78% account.
  preemptiveThreshold = 0.2;
  currentAccounts = [
    makeAccount("a00000001", "yuzifei7", "a@example.com", mkQuota(0.18, 2, 0.42, 48)),
    makeAccount("a00000002", "8232", "b@example.com", mkQuota(0.78, 3.5, 0.89, 168)),
  ];
  assert.equal(controller.pickBestSync(currentAccounts, "gemini-4-neon", "reset"), "a00000002");
  assert.equal(pickBestLocal(currentAccounts, "gemini-4-neon", "reset", now, preemptiveThreshold)?.id, "a00000002");
  assert.equal((await controller.previewRouting("gemini-4-neon")).chosenId, "a00000002");

  // 3) When ALL accounts are <= 10%, reset falls back cleanly to the highest-remaining (8%), not null or 2%.
  preemptiveThreshold = 0;
  currentAccounts = [
    makeAccount("a00000001", "a", "a@example.com", mkQuota(0.02, 1, 0.4, 48)),
    makeAccount("a00000002", "b", "b@example.com", mkQuota(0.08, 3, 0.8, 168)),
    makeAccount("a00000003", "c", "c@example.com", mkQuota(0.05, 2, 0.6, 96)),
  ];
  assert.equal(controller.pickBestSync(currentAccounts, "gemini-4-neon", "reset"), "a00000002");
  assert.equal(pickBestLocal(currentAccounts, "gemini-4-neon", "reset", now, 0)?.id, "a00000002");
  assert.equal((await controller.previewRouting("gemini-4-neon")).chosenId, "a00000002");
  assert.equal(await controller.pickHealthyBest("gemini-4-neon"), "a00000002");

  // 4) Stale low-quota cache (5h=18%, checkedAt 5m ago) triggers re-probe; once updated to 0%, picks B (78%).
  probed.length = 0;
  const staleCheckedAt = new Date(now - 5 * 60_000).toISOString();
  currentAccounts = [
    { ...makeAccount("a00000001", "yuzifei7", "a@example.com", mkQuota(0.18, 2, 0.42, 48)), checkedAt: staleCheckedAt },
    makeAccount("a00000002", "8232", "b@example.com", mkQuota(0.78, 3.5, 0.89, 168)),
  ];
  onRefresh = (id: string) => {
    if (id === "a00000001") {
      currentAccounts = [
        { ...currentAccounts[0]!, quota: mkQuota(0, 2, 0.42, 48), checkedAt: new Date(now).toISOString() },
        currentAccounts[1]!,
      ];
    }
  };
  assert.equal(await controller.pickHealthyBest("gemini-4-neon"), "a00000002");
  assert.deepEqual(probed, ["a00000001"]);

  controller.dispose();
  await pending.dispose();
});
