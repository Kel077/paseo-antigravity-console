import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { attachCatalog, install, project, startMobileCatalog, startNativeCatalog } from "../client/nativeCatalog";
import { ACCOUNT_METADATA_KEY, PENDING_ACCOUNT_METADATA_KEY } from "../shared/contracts";

const rows = [
  { value: "alpha", label: "Alpha", efforts: ["high", "low"] },
  { value: "beta", label: "Beta", efforts: [] },
];
const entries = [
  { provider: "antigravity", models: [{ id: "alpha", isDefault: true, defaultThinkingOptionId: "low" }] },
  { provider: "other", models: [] },
];

test("account picker preserves the host snapshot and groups effort levels", () => {
  const result = project(entries, rows);
  assert.equal(result[1], entries[1]);
  assert.equal(entries[0].models.length, 1);
  const models = result[0].models!;
  assert.deepEqual(models.map(m => m.id), ["alpha", "beta"]);
  assert.deepEqual(models[0].thinkingOptions.map((o: {id: string}) => o.id), ["low", "high"]);
  assert.equal(models[0].defaultThinkingOptionId, "low");
  assert.deepEqual(models[1].thinkingOptions, []);
  assert.equal(project(entries, rows.slice(1))[0].models![0].isDefault, true);
});

test("unsupported Metro layouts leave the host untouched", () => {
  const source = { useAgentInputDraft: () => null };
  const before = source.useAgentInputDraft;
  assert.throws(() => install(() => source), /Unsupported Paseo/);
  assert.equal(source.useAgentInputDraft, before);
});

test("drafts and pre-mounted tabs follow confirmed accounts, isolate hosts and restore exports", async () => {
  const original = { entries };
  const snapshot = {
    providersSnapshotQueryRoot: (host: string) => [host],
    useProvidersSnapshot: function providersSnapshotQueryKey(_host: string) { return original; },
  };
  const draft = {
    useAgentInputDraft: function useAgentFormState(p: {draftKey: string; host: string}) {
      return snapshot.useProvidersSnapshot(p.host);
    },
  };
  const modes = {useLiveAgentModeControl: (_host: string, _id: string) => "normal"};
  const controls = { type: function render(p: {agentId: string}) {
    modes.useLiveAgentModeControl("local", p.agentId);
    return snapshot.useProvidersSnapshot("local");
  }};
  const metadata = { [ACCOUNT_METADATA_KEY]: "profile", [PENDING_ACCOUNT_METADATA_KEY]: "default" };
  const mounted = controls.type;
  const queryClient = new QueryClient();
  const queryKey = ["local", "cwd", "/example"];
  const observer = new QueryObserver(queryClient, {
    queryKey, initialData: original, queryFn: async () => original,
    structuralSharing: false, staleTime: Infinity, gcTime: Infinity,
  });
  const renders: number[] = [];
  const unsubscribe = observer.subscribe(() => {
    renders.push(mounted({agentId: "agent"}).entries[0].models.length);
  });
  const saved = [draft.useAgentInputDraft, controls.type, snapshot.useProvidersSnapshot, modes.useLiveAgentModeControl];
  const modules: Record<number, unknown> = {
    3501: draft, 3593: modes, 3526: {AgentControls: controls}, 2996: snapshot,
    2210: {resolveDraftKey: (p: {draftKey: string}) => p.draftKey},
    2209: {useDraftStore: {getState: () => ({metadataByDraftKey: {d: metadata}})}},
    629: {getSessionAgentBase: (_host: string, id: string) =>
      id === "foreign" ? {provider: "codex", metadata: {}} : {provider: "antigravity", metadata}},
    2207: {queryClient},
  };
  const runtime = globalThis as typeof globalThis & {__r?: (id: number) => unknown};
  const previous = runtime.__r;
  runtime.__r = id => modules[id];
  const stop = startNativeCatalog();
  try {
    const release = attachCatalog("local", "profile", rows, "profile");
    attachCatalog("local", "default", rows.slice(0, 1));
    await Promise.resolve();
    assert.deepEqual(renders, [2], "already subscribed controls refresh without remounting");
    assert.deepEqual(queryClient.getQueryData(queryKey), original);
    const read = (host = "local") => draft.useAgentInputDraft({draftKey: "d", host});
    const live = () => mounted({agentId: "agent"});
    assert.equal(controls.type, mounted);
    const foreign = mounted({agentId: "foreign"});
    assert.equal(foreign.entries[0].models.length, 2);
    assert.equal(foreign.entries[1], original.entries[1]);
    assert.equal(modes.useLiveAgentModeControl("local", "agent"), "normal");
    assert.equal(snapshot.useProvidersSnapshot("other"), original);
    assert.equal(snapshot.useProvidersSnapshot("local"), original);
    modes.useLiveAgentModeControl("local", "agent");
    await Promise.resolve();
    assert.equal(snapshot.useProvidersSnapshot("local"), original);
    assert.equal(read().entries[0].models.length, 2);
    assert.equal(live().entries[0].models.length, 2);
    assert.equal(read("other"), original);
    assert.equal(snapshot.useProvidersSnapshot("local"), original);
    metadata[ACCOUNT_METADATA_KEY] = "default";
    assert.equal(read().entries[0].models.length, 1);
    assert.equal(live().entries[0].models.length, 1);
    metadata[ACCOUNT_METADATA_KEY] = "profile";
    assert.equal(read().entries[0].models.length, 2);
    release?.();
    assert.equal(read(), original);
    await Promise.resolve();
  } finally {
    unsubscribe();
    queryClient.clear();
    stop();
    if (previous) runtime.__r = previous;
    else delete runtime.__r;
  }
  assert.deepEqual([draft.useAgentInputDraft, controls.type, snapshot.useProvidersSnapshot, modes.useLiveAgentModeControl], saved);
});

test("mobile native snapshots follow a visible account without modifying the cache", async () => {
  const client = new QueryClient();
  const original = { entries };
  const before = QueryObserver.prototype["createResult"];
  const stop = startMobileCatalog(QueryObserver);
  function observe(host: string, enabled = true, event = "providers_snapshot_update") {
    const observer = new QueryObserver<typeof original>(client, {
      queryKey: ["providersSnapshot", host, "home"],
      enabled, initialData: original, staleTime: Infinity, structuralSharing: false,
      meta: { serverDataPolicy: { pushEvent: event } },
    });
    const unsubscribe = observer.subscribe(() => {});
    return { observer, unsubscribe, read: () => observer.getCurrentResult().data! };
  }
  const main = observe("local"), other = observe("other"), inactive = observe("local", false);
  const unrelated = observe("local", true, "other");
  try {
    const release = attachCatalog("local", "one", rows);
    await Promise.resolve();
    assert.equal(main.read().entries[0].models.length, 2);
    assert.equal(other.read(), original);
    assert.equal(inactive.read(), original);
    assert.equal(unrelated.read(), original);
    assert.equal(client.getQueryData(["providersSnapshot", "local", "home"]), original);
    const first = main.read();
    main.observer.updateResult();
    assert.equal(main.read(), first);
    const releaseOther = attachCatalog("local", "two", rows.slice(1));
    await Promise.resolve();
    assert.equal(main.read(), original);
    release?.();
    await Promise.resolve();
    assert.equal(main.read().entries[0].models[0]?.id, "beta");
    client.setQueryData(["providersSnapshot", "local", "home"], {...original});
    assert.equal(main.read().entries[0].models[0]?.id, "beta");
    releaseOther?.();
    await Promise.resolve();
    assert.equal(main.read().entries, entries);
    attachCatalog("local", "one", rows);
    await Promise.resolve();
    assert.equal(main.read().entries[0].models.length, 2);
  } finally {
    stop();
    for (const item of [main, other, inactive, unrelated]) item.unsubscribe();
    client.clear();
  }
  assert.equal(main.read().entries, entries);
  assert.equal(QueryObserver.prototype["createResult"], before);
});

test("mobile focused sheet overrides retained background tabs and survives sheet page switch", async () => {
  const {
    startMobileCatalog,
    attachCatalog,
    focusMobileCatalog,
    cacheMobileCatalog,
    clearMobileFocus,
  } = await import("../client/nativeCatalog");
  const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
  const entries = [
    {
      provider: "antigravity",
      models: [{ id: "base", label: "Base", isDefault: true, isSelectable: true }],
    },
  ];
  const original = { entries };
  const client = new QueryClient();
  client.setQueryData(["providersSnapshot", "local", "home"], original);
  const stop = startMobileCatalog(QueryObserver);
  // Create observer before subscribing (first createResult runs while hasListeners() is false).
  const observer = new QueryObserver(client, {
    queryKey: ["providersSnapshot", "local", "home"],
    queryFn: () => original,
    meta: { serverDataPolicy: { pushEvent: "providers_snapshot_update" } },
  });
  const unsub = observer.subscribe(() => {});
  const rowsA = [
    { value: "alpha", label: "Alpha", efforts: ["medium"] },
    { value: "beta", label: "Beta", efforts: ["high"] },
  ];
  const rowsB = [{ value: "solo", label: "Solo", efforts: ["low"] }];
  try {
    // Two retained background tabs with different accounts would conflict via attachCatalog alone.
    const rel1 = attachCatalog("local", "acct-a", rowsA);
    const rel2 = attachCatalog("local", "acct-b", rowsB);
    await Promise.resolve();
    assert.equal((observer.getCurrentResult().data as any).entries[0].models.length, 1);

    // Opening the drawer on acct-a focuses it even before rows arrive (draft or fast tap to Model page).
    focusMobileCatalog("local", "acct-a");
    cacheMobileCatalog("local", "acct-a", rowsA);
    await Promise.resolve();
    assert.deepEqual(
      (observer.getCurrentResult().data as any).entries[0].models.map((m: any) => m.id),
      ["alpha", "beta"],
    );

    // Unmounting background tabs (or unmounting AgentSheetHome when navigating to MobileModelPageView)
    // preserves the focused account's catalog.
    rel1?.();
    rel2?.();
    await Promise.resolve();
    assert.deepEqual(
      (observer.getCurrentResult().data as any).entries[0].models.map((m: any) => m.id),
      ["alpha", "beta"],
    );

    // Opening the drawer on acct-b switches the focused projection immediately.
    focusMobileCatalog("local", "acct-b", rowsB);
    await Promise.resolve();
    assert.deepEqual(
      (observer.getCurrentResult().data as any).entries[0].models.map((m: any) => m.id),
      ["solo"],
    );

    // Focusing an uncached account never borrows a background tab's binding while loading.
    const relBg = attachCatalog("local", "acct-a", rowsA);
    focusMobileCatalog("local", "acct-uncached");
    await Promise.resolve();
    assert.deepEqual(
      (observer.getCurrentResult().data as any).entries[0].models.map((m: any) => m.id),
      ["base"],
    );

    // Clearing focus (e.g. ambiguous draft with workspace defaults) drops the stale focused account.
    relBg?.();
    focusMobileCatalog("local", "acct-a", rowsA);
    await Promise.resolve();
    assert.equal((observer.getCurrentResult().data as any).entries[0].models.length, 2);
    clearMobileFocus("local");
    await Promise.resolve();
    assert.deepEqual(
      (observer.getCurrentResult().data as any).entries[0].models.map((m: any) => m.id),
      ["base"],
    );
  } finally {
    stop();
    unsub();
    client.clear();
  }
});
