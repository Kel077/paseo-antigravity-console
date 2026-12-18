import {
  ACCOUNT_METADATA_KEY,
  AUTO_ACCOUNT_ID,
  accountIdFromMetadata,
  isAntigravityProvider,
} from "../shared/contracts";

type Row = { value: string; label: string; efforts: string[] };
type Binding = { id: string; rows: Row[]; fallback?: string; auto: boolean };
type Scope = { agentId?: string; draftKey?: unknown };
type Entry = { provider: string; models?: any[]; shownModels?: unknown };
type Snapshot = { entries?: Entry[] };
const bindings = new Map<string, Set<Binding>>();
const mobileFocus = new Map<string, string>();
const mobileCache = new Map<string, Map<string, Row[]>>();
let detach: (() => void) | undefined;
let notify: ((host: string) => void) | undefined;

// Keep the host's cached catalog pristine. Each composer gets a separate projection.
export function project(entries: Entry[], rows: Row[]): Entry[] {
  return entries.map((entry) => {
    if (entry.provider !== "antigravity") return entry;
    const previous = entry.models ?? [];
    const current = previous.find((m) => m.isDefault)?.id;
    const preferred = rows.some((m) => m.value === current)
      ? current
      : rows[0]?.value;
    const models = rows.map(({ value: id, label, efforts }) => {
      const old = previous.find((m) => m.id === id);
      const thinkingOptions = [
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]
        .filter((e) => efforts.includes(e))
        .map((e) => ({ id: e, label: e[0].toUpperCase() + e.slice(1) }));
      return {
        ...old,
        id,
        label,
        isSelectable: old?.isSelectable ?? true,
        isDefault: id === preferred,
        thinkingOptions,
        defaultThinkingOptionId: efforts.includes(old?.defaultThinkingOptionId)
          ? old.defaultThinkingOptionId
          : (efforts[0] ?? null),
      };
    });
    return { ...entry, models };
  });
}

// Private Metro exports verified against Paseo 0.21.5. Do not patch an unknown layout.
export function install(load: (id: number) => any) {
  const draft = load(3501),
    controls = load(3526)?.AgentControls,
    modes = load(3593),
    snapshots = load(2996);
  const keys = load(2210),
    drafts = load(2209)?.useDraftStore,
    sessions = load(629);
  const cache = load(2207)?.queryClient;
  const draftFn = draft?.useAgentInputDraft,
    liveFn = controls?.type,
    modeFn = modes?.useLiveAgentModeControl,
    snapshotFn = snapshots?.useProvidersSnapshot;
  if (
    ![
      draftFn,
      liveFn,
      modeFn,
      snapshotFn,
      keys?.resolveDraftKey,
      drafts?.getState,
      sessions?.getSessionAgentBase,
      cache?.setQueriesData,
      snapshots?.providersSnapshotQueryRoot,
    ].every((fn) => typeof fn === "function") ||
    !String(draftFn).includes("useAgentFormState") ||
    !/useLiveAgentModeControl.{1,180}useProvidersSnapshot/s.test(String(liveFn)) ||
    !String(snapshotFn).includes("providersSnapshotQueryKey")
  )
    throw Error("Unsupported Paseo catalog bindings");
  let draftScope: Scope | undefined;
  const wrapDraft = (props: Scope) => {
    const outer = draftScope;
    draftScope = props;
    try {
      return draftFn(props);
    } finally {
      draftScope = outer;
    }
  };
  // React keeps the original memoized render function in mounted tabs. That function
  // resolves both hooks from Metro on every render. In the checked build the only
  // mode-hook call is immediately followed by the snapshot read in the same stack.
  let pending: {host: string; agentId: string} | undefined;
  const wrapMode = (host: string, agentId: string, ...args: unknown[]) => {
    pending = undefined;
    const result = modeFn(host, agentId, ...args);
    if (bindings.has(host)) {
      const ticket = {host, agentId};
      pending = ticket;
      void Promise.resolve().then(() => {
        if (pending === ticket) pending = undefined;
      });
    }
    return result;
  };
  const memo = new WeakMap<Entry[], WeakMap<Row[], Entry[]>>();
  const wrapSnapshot = (host: string, ...args: any[]) => {
    // Consume before invoking the host so errors or nested reads cannot reuse it.
    const ticket = pending;
    pending = undefined;
    const scope: Scope | undefined = draftScope ?? (ticket?.host === host ? ticket : undefined);
    const result = snapshotFn(host, ...args);
    const active = bindings.get(host);
    if (!active?.size || !scope || !result.entries?.length) return result;
    try {
      const list = Array.from(active).reverse();
      let id: unknown;
      if (scope.agentId) {
        const agent = sessions.getSessionAgentBase(host, scope.agentId);
        if (!agent?.provider) return result;
        // Only project the Antigravity rail. The current provider and its own
        // selected model remain untouched until the user commits the switch.
        id = isAntigravityProvider(agent.provider) || agent.metadata?.[ACCOUNT_METADATA_KEY] != null
          ? accountIdFromMetadata(agent.metadata)
          : list.find(x => x.fallback)?.fallback;
      } else if (scope.draftKey != null) {
        const key = keys.resolveDraftKey({
          draftKey: scope.draftKey,
          selectedServerId: host,
        });
        id =
          drafts.getState().metadataByDraftKey[key]?.[ACCOUNT_METADATA_KEY] ??
          list.find((x) => x.fallback)?.fallback;
      }
      // Different drafts may recommend different Auto accounts. Never guess across them.
      const matches = list.filter((x) => id === AUTO_ACCOUNT_ID ? x.auto : x.id === id);
      if (matches.some(x => x.id !== matches[0].id)) return result;
      const rows = matches[0]?.rows;
      if (!rows) return result;
      let byRows = memo.get(result.entries);
      if (!byRows) memo.set(result.entries, (byRows = new WeakMap()));
      let entries = byRows.get(rows);
      if (!entries) {
        entries = project(result.entries, rows);
        byRows.set(rows, entries);
      }
      return { ...result, entries };
    } catch {
      return result;
    }
  };
  function restore() {
    if (draft.useAgentInputDraft === wrapDraft)
      draft.useAgentInputDraft = draftFn;
    pending = undefined;
    if (modes.useLiveAgentModeControl === wrapMode)
      modes.useLiveAgentModeControl = modeFn;
    if (snapshots.useProvidersSnapshot === wrapSnapshot)
      snapshots.useProvidersSnapshot = snapshotFn;
  }
  try {
    draft.useAgentInputDraft = wrapDraft;
    modes.useLiveAgentModeControl = wrapMode;
    snapshots.useProvidersSnapshot = wrapSnapshot;
  } catch (e) {
    restore();
    throw e;
  }
  // Notify existing query observers without writing any account's models into shared state.
  notify = (host) =>
    cache.setQueriesData(
      { queryKey: snapshots.providersSnapshotQueryRoot(host), type: "active" },
      (old: Snapshot | undefined) =>
        old?.entries ? { ...old, entries: old.entries.slice() } : old,
    );
  return restore;
}

const dirty = new Set<string>();
function refresh(host: string) {
  if (dirty.has(host)) return;
  dirty.add(host);
  void Promise.resolve()
    .then(() => {
      dirty.delete(host);
      notify?.(host);
    })
    .catch((e) => console.warn("[agy] Catalog refresh failed", e));
}

// Registration also covers composers mounted before the plugin loaded.
export function startNativeCatalog() {
  if (!detach) {
    try {
      const load = (globalThis as any).__r;
      if (typeof load !== "function") throw Error("Metro runtime unavailable");
      detach = install(load);
    } catch (e) {
      console.warn("[agy] Keeping original model list", e);
      return () => {};
    }
  }
  return () => {
    const hosts = Array.from(bindings.keys());
    bindings.clear();
    detach?.();
    detach = undefined;
    const update = notify;
    notify = undefined;
    for (const host of hosts) update?.(host);
  };
}

export function attachCatalog(
  host: string,
  id: string,
  rows: Row[],
  fallback?: string,
  auto = false,
) {
  if (!detach) return;
  const slot = { id, rows, fallback, auto };
  let active = bindings.get(host);
  if (!active) bindings.set(host, (active = new Set()));
  active.add(slot);
  refresh(host);
  return () => {
    active.delete(slot);
    if (!active.size) bindings.delete(host);
    refresh(host);
  };
}

// Mobile uses Hermes. Desktop Metro module numbers and Function#toString
// fingerprints are not portable. The plugin and host share React Query, but
// each plugin owns a separate QueryClient. Project only the active provider
// replica's observer result, never its cached data or serialized snapshot.
type MobileObserver = {
  hasListeners(): boolean;
  updateResult(): void;
  getCurrentQuery(): { queryKey: readonly unknown[] };
};
type ObserverPrototype = {
  createResult(this: MobileObserver, query: any, options: any): any;
};
type MobileBridge = {
  listeners: Set<(host: string, data: Snapshot) => Snapshot>;
  refresh(host: string): void;
  remove(): void;
};
const bridgeKey = Symbol.for("antigravity-accounts.mobile.snapshot.v1");

function mobileBridge(proto: ObserverPrototype): MobileBridge {
  const original = proto.createResult;
  if (typeof original !== "function") throw Error("Unsupported query observer");
  const existing = (original as any)[bridgeKey] as MobileBridge | undefined;
  if (existing) return existing;
  const listeners: MobileBridge["listeners"] = new Set();
  const observers = new Set<MobileObserver>();
  const everSubscribed = new WeakSet<MobileObserver>();
  function pruneObservers() {
    for (const observer of observers) {
      if (observer.hasListeners()) {
        everSubscribed.add(observer);
      } else if (everSubscribed.has(observer)) {
        observers.delete(observer);
      }
    }
    if (observers.size > 64) {
      for (const observer of observers) {
        if (!observer.hasListeners()) observers.delete(observer);
      }
    }
  }
  function wrapped(this: MobileObserver, query: any, options: any) {
    const result = original.call(this, query, options);
    const key = query?.queryKey;
    if (key?.[0] !== "providersSnapshot" || typeof key[1] !== "string" ||
        (key[2] !== "home" && key[2] !== "cwd") ||
        options?.meta?.serverDataPolicy?.pushEvent !== "providers_snapshot_update" ||
        options.enabled === false || options.select || !Array.isArray(result?.data?.entries)) return result;
    try {
      pruneObservers();
      observers.add(this);
      if (this.hasListeners()) everSubscribed.add(this);
      for (const listener of listeners) {
        const data = listener(key[1], result.data);
        if (data !== result.data) return { ...result, data };
      }
    } catch { /* Keep the original picker on incompatible builds. */ }
    return result;
  }
  const bridge: MobileBridge = {
    listeners,
    refresh(host) {
      pruneObservers();
      for (const observer of [...observers]) {
        if (observer.hasListeners() && observer.getCurrentQuery().queryKey[1] === host) {
          everSubscribed.add(observer);
          observer.updateResult();
        }
      }
    },
    remove() {
      if (listeners.size) return;
      if (proto.createResult === wrapped) proto.createResult = original;
      observers.clear();
    },
  };
  Object.defineProperty(wrapped, bridgeKey, {value: bridge});
  proto.createResult = wrapped;
  return bridge;
}

export function cacheMobileCatalog(host: string, id: string, rows: Row[]) {
  if (!detach || !rows.length) return;
  let byAccount = mobileCache.get(host);
  if (!byAccount) mobileCache.set(host, (byAccount = new Map()));
  byAccount.set(id, rows);
  if (mobileFocus.get(host) === id) refresh(host);
}

export function focusMobileCatalog(host: string, id: string, rows?: Row[]) {
  if (!detach) return;
  if (rows?.length) {
    let byAccount = mobileCache.get(host);
    if (!byAccount) mobileCache.set(host, (byAccount = new Map()));
    byAccount.set(id, rows);
  }
  mobileFocus.set(host, id);
  refresh(host);
}

export function clearMobileFocus(host: string) {
  if (!detach) return;
  if (mobileFocus.delete(host)) refresh(host);
}

export function startMobileCatalog(observerClass: { prototype: unknown }) {
  try {
    const bridge = mobileBridge(observerClass.prototype as ObserverPrototype);
    const memo = new WeakMap<Snapshot, WeakMap<Row[], Snapshot>>();
    const read = (host: string, data: Snapshot) => {
      if (!data.entries?.some(e => e.provider === "antigravity")) return data;
      let rows: Row[] | undefined;
      const focusedId = mobileFocus.get(host);
      if (focusedId) {
        rows = mobileCache.get(host)?.get(focusedId);
        // Never borrow another background tab's catalog while the focused account is still loading.
        if (!rows) return data;
      } else {
        const slots = bindings.get(host);
        if (!slots?.size) return data;
        const list = Array.from(slots);
        const { id } = list[0];
        // Without an explicitly opened sheet, never guess between competing accounts.
        if (list.some(slot => slot.id !== id)) return data;
        rows = list[0].rows;
      }
      let byRows = memo.get(data);
      if (!byRows) memo.set(data, byRows = new WeakMap());
      let next = byRows.get(rows);
      if (!next) {
        next = {...data, entries: project(data.entries, rows)};
        byRows.set(rows, next);
      }
      return next;
    };
    bridge.listeners.add(read);
    notify = bridge.refresh;
    detach = () => {
      bridge.listeners.delete(read);
      try {
        const hosts = new Set<string>([
          ...bindings.keys(),
          ...mobileFocus.keys(),
          ...mobileCache.keys(),
        ]);
        for (const host of hosts) bridge.refresh(host);
      } finally {
        bridge.remove();
      }
    };
    return () => {
      detach?.();
      bindings.clear();
      mobileFocus.clear();
      mobileCache.clear();
      detach = notify = undefined;
    };
  } catch (error) {
    console.warn("[agy] Keeping original mobile model list", error);
    return () => {};
  }
}
