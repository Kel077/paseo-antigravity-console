import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_METADATA_KEY,
  PENDING_ACCOUNT_METADATA_KEY,
  RUNTIME_ACCOUNT_METADATA_KEY,
  type AccountSummary,
  type QuotaGroup,
} from "../shared/contracts";
import { FallbackController, extractSoftTurnError } from "../server/fallback";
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
    supportedModels: ["gemini-4-neon"],
  };
}

test("server/fallback: extractSoftTurnError matches agy acp inline warning banners and ignores normal text", () => {
  const turnId = "acp:turn-1";
  assert.deepEqual(
    extractSoftTurnError(
      [
        { turnId, item: { type: "user_message", text: "Fix bugs" } },
        {
          turnId,
          item: {
            type: "assistant_message",
            text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h52m4s.\n",
          },
        },
        { turnId: undefined, item: { type: "plugin" } },
      ],
      turnId,
    ),
    {
      message: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h52m4s.",
    },
  );

  assert.deepEqual(
    extractSoftTurnError(
      [
        {
          turnId,
          item: {
            type: "assistant_message",
            text: "\n⚠ There was a network issue connecting to the server, please try again.\n",
          },
        },
      ],
      turnId,
    ),
    { message: "There was a network issue connecting to the server, please try again." },
  );

  // Normal assistant text mentioning quota
  assert.equal(
    extractSoftTurnError(
      [{ turnId, item: { type: "assistant_message", text: "All tests passed; quota routing now skips exhausted accounts." } }],
      turnId,
    ),
    null,
  );
  // Multi-line prose starting with warning emoji
  assert.equal(
    extractSoftTurnError(
      [{ turnId, item: { type: "assistant_message", text: "⚠ Individual quota note\nHere is the summary of changes." } }],
      turnId,
    ),
    null,
  );
  // Wrong turnId
  assert.equal(
    extractSoftTurnError(
      [{ turnId: "acp:other", item: { type: "assistant_message", text: "⚠ Individual quota reached." } }],
      turnId,
    ),
    null,
  );
  // Last non-plugin item is not assistant_message
  assert.equal(
    extractSoftTurnError(
      [
        { turnId, item: { type: "assistant_message", text: "⚠ Individual quota reached." } },
        { turnId, item: { type: "tool_call" } },
      ],
      turnId,
    ),
    null,
  );
  // Unrelated single-line warning
  assert.equal(
    extractSoftTurnError(
      [{ turnId, item: { type: "assistant_message", text: "⚠ Remember to review the generated diff before committing." } }],
      turnId,
    ),
    null,
  );
});

test("server/fallback: agent.turn.after switches and resumes on soft quota warning banner, ignores normal completion", async () => {
  const now = Date.now();
  const h = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const exhaustedQuota: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0, resetTime: h(2), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.74, resetTime: h(24), disabled: false },
      ],
    },
  ];
  const healthyQuota: QuotaGroup[] = [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gemini-5h", name: "5h", window: "5h", remainingFraction: 0.98, resetTime: h(5), disabled: false },
        { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.99, resetTime: h(72), disabled: false },
      ],
    },
  ];

  const accounts = [
    makeAccount("a84bcc805", "8232", "exhausted@example.com", exhaustedQuota),
    makeAccount("a576d921e", "yuzifei7", "healthy@example.com", healthyQuota),
  ];

  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const fakeServer = {
    addHook: (name: string, fn: (...args: unknown[]) => unknown) => {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };

  const refreshed: string[] = [];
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
    onStatusUpdated: () => () => {},
    notifyChange() {},
    currentRevision: () => 1,
    workspaceDefaultFor: () => null,
    fallbackSettings: () => ({ enabled: true, retries: 1, strategy: "reset" as const, preemptiveThreshold: 0 }),
    assertAccountOpenable() {},
    isSystemHidden: () => false,
    isRemoving: () => false,
    isUnsafe: () => false,
    requireAccount: (id: string) => {
      const found = accounts.find((a) => a.id === id)!;
      return { ...found, unsafeDetail: null };
    },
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
    lastProbeTimedOut: () => false,
    quotaFor: async (id: string) => ({
      status: "signed-in" as const,
      quota: accounts.find((a) => a.id === id)?.quota ?? [],
      timedOut: false,
    }),
    hasSignInFile: async () => true,
    refreshOne: async (id: string) => {
      refreshed.push(id);
    },
  };

  const pending = new PendingSwitches(() => false);
  const controller = new FallbackController(mockService as never, pending, {
    supportsModel: () => true,
  });
  const unregister = controller.register(fakeServer as never);

  const agentState = {
    id: "child-1",
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    archivedAt: null,
    activeTurn: null,
    updatedAt: new Date().toISOString(),
    labels: {},
    metadata: { [ACCOUNT_METADATA_KEY]: "a84bcc805" } as Record<string, unknown>,
  };

  let tailEntries: Array<{ turnId?: string; item: { type: string; text?: string } }> = [];
  const appended: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  const reloaded: string[] = [];

  const fakePaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => (id === agentState.id ? { agent: { ...agentState, metadata: { ...agentState.metadata } } } : null),
        setMetadata: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete agentState.metadata[k];
            else agentState.metadata[k] = v;
          }
        },
        reload: async () => {
          reloaded.push(id);
          const queued = agentState.metadata[PENDING_ACCOUNT_METADATA_KEY] as { accountId: string; requestId: string } | undefined;
          if (queued) {
            const gen = pending.beginOpen(id, agentState.metadata);
            pending.commitOpenAccount(
              fakePaseo as never,
              {
                agentId: id,
                gen,
                openedAt: Date.now(),
                confirmed: false,
                persistedToHost: false,
                accountId: queued.accountId,
                forAccount: String(agentState.metadata[ACCOUNT_METADATA_KEY] ?? "default"),
                consumedRequestId: queued.requestId,
                sawClosedPhase: false,
                persistent: true,
              },
              false,
            );
            agentState.metadata[RUNTIME_ACCOUNT_METADATA_KEY] = {
              accountId: queued.accountId,
              forAccount: String(agentState.metadata[ACCOUNT_METADATA_KEY] ?? "default"),
              consumedRequestId: queued.requestId,
              confirmedAt: Date.now(),
            };
            delete agentState.metadata[PENDING_ACCOUNT_METADATA_KEY];
          }
        },
        send: async (prompt: string) => {
          sent.push(prompt);
        },
        timeline: {
          refetch: async () => ({ entries: tailEntries }),
          append: async (item: Record<string, unknown>) => {
            appended.push(item);
            return { seq: appended.length, epoch: "e1" };
          },
        },
      }),
    },
  };

  const turnBefore = hooks.get("agent.turn.before")!;
  const turnAfter = hooks.get("agent.turn.after")!;

  const flush = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 10));
  };

  // 1) Normal completed turn: no refresh, no switch, no resume.
  tailEntries = [{ turnId: "t-ok", item: { type: "assistant_message", text: "All tests passed." } }];
  await turnBefore({ agent: agentState, turnId: "t-ok" }, { paseo: fakePaseo });
  await turnAfter({ agent: agentState, turnId: "t-ok", outcome: { kind: "completed" } }, { paseo: fakePaseo });
  await flush();
  assert.deepEqual(refreshed, []);
  assert.deepEqual(reloaded, []);
  assert.deepEqual(sent, []);
  assert.deepEqual(appended, []);

  // 2) Soft quota warning emitted with outcome.kind === "completed": refresh -> cooldown -> switch -> Continue.
  tailEntries = [
    { turnId: "t-quota", item: { type: "user_message", text: "Continue work" } },
    {
      turnId: "t-quota",
      item: {
        type: "assistant_message",
        text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h52m4s.\n",
      },
    },
    { turnId: undefined, item: { type: "plugin" } },
  ];
  await turnBefore({ agent: agentState, turnId: "t-quota" }, { paseo: fakePaseo });
  await turnAfter({ agent: agentState, turnId: "t-quota", outcome: { kind: "completed" } }, { paseo: fakePaseo });
  await flush();

  assert.deepEqual(refreshed, ["a84bcc805"]);
  assert.deepEqual(reloaded, ["child-1"]);
  assert.equal(
    (agentState.metadata[RUNTIME_ACCOUNT_METADATA_KEY] as { accountId: string } | undefined)?.accountId,
    "a576d921e",
  );
  assert.ok(controller.cooldownsOf("a84bcc805").length > 0, "exhausted account should receive a cooldown");
  assert.deepEqual(sent, ["Continue."]);
  assert.equal(appended.length, 1);
  const firstAppended = appended[0] as { data?: { event?: string; to?: string } } | undefined;
  assert.equal(firstAppended?.data?.event, "switch");
  assert.equal(firstAppended?.data?.to, "yuzifei7");

  await unregister();
  controller.dispose();
  await pending.dispose();
});
