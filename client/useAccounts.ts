import {
  useRpc,
  type PluginClientContext,
  type PluginSubscriptionHandle,
  type PluginSubscriptionState,
} from "@getpaseo/plugin/client";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { listAccountsRpc, watchAccountsSubscription, type AccountsState } from "../shared/contracts";

const key = ["antigravity-accounts", "state"] as const;
const CONNECTING: PluginSubscriptionState = { status: "connecting" };
const LIVE: PluginSubscriptionState = { status: "live" };
const CLOSED: PluginSubscriptionState = { status: "closed" };

export const AccountsClientContext = createContext<PluginClientContext | null>(null);

/** Fallback client reference for host-rendered popovers mounted outside our React context tree. */
let activeAccountsClient: PluginClientContext | null = null;

export function registerAccountsClient(client: PluginClientContext): () => void {
  activeAccountsClient = client;
  return () => {
    if (activeAccountsClient === client) activeAccountsClient = null;
  };
}

interface SharedWatch {
  refs: number;
  observed: number;
  state: PluginSubscriptionState;
  listeners: Set<() => void>;
  revisionListeners: Set<(revision: number) => void>;
  dispose: () => void;
}

const sharedByClient = new WeakMap<PluginClientContext, SharedWatch>();
const sharedCachesByClient = new WeakMap<PluginClientContext, Set<QueryClient>>();

function acquireSharedWatch(client: PluginClientContext, cache?: QueryClient): SharedWatch {
  if (cache) {
    let caches = sharedCachesByClient.get(client);
    if (!caches) {
      caches = new Set();
      sharedCachesByClient.set(client, caches);
    }
    caches.add(cache);
  }
  const existing = sharedByClient.get(client);
  if (existing) {
    existing.refs += 1;
    return existing;
  }
  const listeners = new Set<() => void>();
  const revisionListeners = new Set<(revision: number) => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  let active = true;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = 2000;
  let rawHandle: PluginSubscriptionHandle | null = null;

  const invalidateAll = (revision?: number) => {
    const caches = sharedCachesByClient.get(client);
    if (!caches) return;
    for (const queryClient of caches) {
      if (revision === undefined || revision > (queryClient.getQueryData<AccountsState>(key)?.revision ?? -1)) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    }
  };

  const entry: SharedWatch = {
    refs: 1,
    observed: -1,
    state: CONNECTING,
    listeners,
    revisionListeners,
    dispose: () => {
      active = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      rawHandle?.();
      rawHandle = null;
    },
  };

  const scheduleReconnect = () => {
    if (!active || reconnectTimer) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(15_000, Math.round(retryDelayMs * 1.8));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!active) return;
      connect(true);
    }, delay);
  };

  const connect = (isReconnect: boolean) => {
    if (!active) return;
    rawHandle?.();
    rawHandle = null;
    entry.state = CONNECTING;
    notify();
    try {
      const handle = client.subscribe(
        watchAccountsSubscription,
        {},
        ({ revision }) => {
          retryDelayMs = 2000;
          entry.observed = Math.max(entry.observed, revision);
          if (entry.state.status !== "live") {
            entry.state = LIVE;
            notify();
          }
          invalidateAll(revision);
          for (const listener of revisionListeners) listener(revision);
        },
        {
          onClosed: ({ error }) => {
            if (!active || rawHandle !== handle) return;
            rawHandle = null;
            entry.state = error ? { status: "error", error } : CLOSED;
            notify();
            scheduleReconnect();
          },
        },
      );
      rawHandle = handle;
      void handle.ready.then(
        () => {
          if (!active || rawHandle !== handle) return;
          retryDelayMs = 2000;
          entry.state = LIVE;
          notify();
          if (isReconnect) {
            invalidateAll();
            for (const listener of revisionListeners) listener(entry.observed + 1);
          }
        },
        (error: unknown) => {
          if (!active || rawHandle !== handle) return;
          rawHandle = null;
          entry.state = {
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          };
          notify();
          scheduleReconnect();
        },
      );
    } catch (error) {
      entry.state = {
        status: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      };
      notify();
      scheduleReconnect();
    }
  };

  sharedByClient.set(client, entry);
  connect(false);
  return entry;
}

function releaseSharedWatch(client: PluginClientContext, entry: SharedWatch): void {
  entry.refs -= 1;
  if (entry.refs <= 0) {
    if (sharedByClient.get(client) === entry) sharedByClient.delete(client);
    entry.listeners.clear();
    entry.revisionListeners.clear();
    entry.dispose();
  }
}

/** Shares the single auto-reconnecting accounts watch subscription with non-React modules (e.g. agents.ts). */
export function subscribeAccountRevisions(
  client: PluginClientContext,
  onRevision: (revision: number) => void,
): () => void {
  const shared = acquireSharedWatch(client);
  shared.revisionListeners.add(onRevision);
  return () => {
    shared.revisionListeners.delete(onRevision);
    releaseSharedWatch(client, shared);
  };
}

export function useAccounts() {
  const list = useRpc(listAccountsRpc);
  const cache = useQueryClient();
  const contextClient = useContext(AccountsClientContext);
  const client = contextClient ?? activeAccountsClient;
  const [watch, setWatch] = useState<PluginSubscriptionState>(CONNECTING);
  const observed = useRef(-1);

  const query = useQuery({
    queryKey: key,
    queryFn: () => list({}),
    staleTime: Infinity,
    structuralSharing(old: unknown, next: unknown) {
      const previous = old as AccountsState | undefined;
      return previous && previous.revision > (next as AccountsState).revision ? previous : next;
    },
  });

  useEffect(() => {
    if (!client) return;
    const shared = acquireSharedWatch(client, cache);
    observed.current = Math.max(observed.current, shared.observed);
    setWatch(shared.state);
    const onState = () => {
      observed.current = Math.max(observed.current, shared.observed);
      setWatch(shared.state);
    };
    shared.listeners.add(onState);
    const current = cache.getQueryData<AccountsState>(key);
    if (current && current.revision < shared.observed) {
      void cache.invalidateQueries({ queryKey: key });
    }
    return () => {
      shared.listeners.delete(onState);
      releaseSharedWatch(client, shared);
    };
  }, [client, cache]);

  // An event can arrive before the very first list request resolves.
  useEffect(() => {
    if (!client || !query.data) return;
    const shared = sharedByClient.get(client);
    const seen = Math.max(observed.current, shared?.observed ?? -1);
    if (query.data.revision < seen) void cache.invalidateQueries({ queryKey: key });
  }, [client, cache, query.data, query.dataUpdatedAt]);

  // Guard against out-of-order RPC responses overwriting a newer revision in the cache.
  const accept = useCallback(
    (state: AccountsState) => {
      cache.setQueryData<AccountsState>(key, (previous) =>
        previous && previous.revision > state.revision ? previous : state,
      );
    },
    [cache],
  );
  return { ...query, watch, accept };
}
