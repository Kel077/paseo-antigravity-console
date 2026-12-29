import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_METADATA_KEY,
  PENDING_ACCOUNT_METADATA_KEY,
  RUNTIME_ACCOUNT_METADATA_KEY,
} from "../shared/contracts";
import { PendingSwitches, switchAgentAccount } from "../server/hooks";

test("server/hooks: switchAgentAccount cascades to direct children (idle now, running after-turn)", async () => {
  type FakeAgent = {
    id: string;
    provider: string;
    model: string;
    status: string;
    archivedAt: string | null;
    activeTurn: { turnId: string } | null;
    updatedAt: string;
    labels: Record<string, string>;
    metadata: Record<string, unknown>;
  };

  const store = new Map<string, FakeAgent>([
    [
      "parent-1",
      {
        id: "parent-1",
        provider: "antigravity",
        model: "gemini-pro-orchestrator-neon",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        updatedAt: new Date().toISOString(),
        labels: {},
        metadata: { [ACCOUNT_METADATA_KEY]: "default" },
      },
    ],
    [
      "child-idle",
      {
        id: "child-idle",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        updatedAt: new Date().toISOString(),
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: { [ACCOUNT_METADATA_KEY]: "default" },
      },
    ],
    [
      "child-running",
      {
        id: "child-running",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "running",
        archivedAt: null,
        activeTurn: { turnId: "t-1" },
        updatedAt: new Date().toISOString(),
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: { [ACCOUNT_METADATA_KEY]: "default" },
      },
    ],
    [
      "other-1",
      {
        id: "other-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        archivedAt: null,
        activeTurn: null,
        updatedAt: new Date().toISOString(),
        labels: {},
        metadata: { [ACCOUNT_METADATA_KEY]: "default" },
      },
    ],
  ]);

  const reloaded: string[] = [];
  const pending = new PendingSwitches(() => false);
  const fakePaseo = {
    agents: {
      list: async () => ({
        entries: [...store.values()].map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => {
          const agent = store.get(id);
          return agent ? { agent: { ...agent, metadata: { ...agent.metadata } } } : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const agent = store.get(id);
          if (!agent) return;
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete agent.metadata[k];
            else agent.metadata[k] = v;
          }
        },
        reload: async () => {
          const agent = store.get(id)!;
          reloaded.push(id);
          const queued = agent.metadata[PENDING_ACCOUNT_METADATA_KEY] as { accountId: string; requestId: string } | undefined;
          if (queued) {
            const gen = pending.beginOpen(id, agent.metadata);
            pending.commitOpenAccount(
              fakePaseo as never,
              {
                agentId: id,
                gen,
                openedAt: Date.now(),
                confirmed: false,
                persistedToHost: false,
                accountId: queued.accountId,
                forAccount: String(agent.metadata[ACCOUNT_METADATA_KEY] ?? "default"),
                consumedRequestId: queued.requestId,
                sawClosedPhase: false,
                persistent: true,
              },
              false,
            );
            agent.metadata[RUNTIME_ACCOUNT_METADATA_KEY] = {
              accountId: queued.accountId,
              forAccount: String(agent.metadata[ACCOUNT_METADATA_KEY] ?? "default"),
              consumedRequestId: queued.requestId,
              confirmedAt: Date.now(),
            };
            delete agent.metadata[PENDING_ACCOUNT_METADATA_KEY];
          }
        },
      }),
    },
  };

  const mockService = {
    init: async () => undefined,
    assertAccountOpenable() {},
    isSystemHidden: () => false,
    isRemoving: () => false,
    isUnsafe: () => false,
    requireAccount: (id: string) => ({ id, label: id, unsafeDetail: null }),
    labelOf: (id: string) => (id === "a10000001" ? "Account 1" : id),
    quotaFor: async () => ({ status: "signed-in" as const, quota: [], timedOut: false }),
    hasSignInFile: async () => true,
  };

  const outcome = await switchAgentAccount(fakePaseo as never, mockService as never, pending, {
    agentId: "parent-1",
    accountId: "a10000001",
    when: "now",
  });

  assert.equal(outcome.result, "switched");
  assert.deepEqual(reloaded, ["parent-1", "child-idle"]);
  assert.equal(
    (store.get("child-running")!.metadata[PENDING_ACCOUNT_METADATA_KEY] as { accountId: string } | undefined)?.accountId,
    "a10000001",
  );
  assert.equal(store.get("other-1")!.metadata[PENDING_ACCOUNT_METADATA_KEY], undefined);
  assert.equal(store.get("other-1")!.metadata[RUNTIME_ACCOUNT_METADATA_KEY], undefined);

  await pending.dispose();
});
