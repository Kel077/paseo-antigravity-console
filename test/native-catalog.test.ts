import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { attachCatalog, install, project, startNativeCatalog } from "../client/nativeCatalog";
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
