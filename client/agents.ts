import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, type ComponentType } from "react";
import {
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  agentTasksRpc,
  contextUsageRpc,
  getOrchestratorRpc,
  isAntigravityProvider,
  isOrchestratorModel,
  isUnsupportedBackgroundFilterError,
  listAccountsRpc,
  pendingAccountIdFromMetadata,
  setOrchestratorRpc,
  subagentCountsRpc,
  switchAgentAccountRpc,
  watchAccountsSubscription,
  type AccountsState,
  type AccountSummary,
  type ContextUsage,
  type ModelFamily,
  type OrchestratorState,
} from "../shared/contracts";
import { ContextPopover, contextStore } from "./context";
import { percent, tokens, usd } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { errorMessage, messages } from "./messages";
import { resolvePresets, shortModelLabel } from "./orchestratorModel";
import { accountSupportsModel, activeCooldownForModel, compactQuotaSummary } from "./quota";
import { TasksPopover, countSteps, tasksStore } from "./tools";
import { isPageVisible, onPageVisibilityChange } from "./web";

type AgentRow = {
  id: string;
  workspaceId?: string | null;
  archivedAt?: unknown;
  persistence?: unknown;
  metadata?: Readonly<Record<string, unknown>> | null;
  provider: string;
  model?: string | null;
  title?: string | null;
  status: string;
};

export interface ObservedAgent {
  id: string;
  sessionKey: string | null;
  workspace: string | null;
  account: string;
  pendingAccount: string | null;
  running: boolean;
  model: string | null;
  title: string | null;
}

const persistenceKeyCache = new WeakMap<object, string | null>();
const modelSupportCache = new WeakMap<AccountSummary, Map<string, boolean | null>>();

function cachedAccountSupportsModel(account: AccountSummary, model: string | null): boolean | null {
  if (!model || !account.supportedModels) return null;
  let byModel = modelSupportCache.get(account);
  if (!byModel) {
    byModel = new Map();
    modelSupportCache.set(account, byModel);
  }
  if (byModel.has(model)) return byModel.get(model)!;
  const supported = accountSupportsModel(account, model);
  byModel.set(model, supported);
  return supported;
}

// Keep UUID precedence aligned with conversationIdFrom in server/context.ts.
function persistenceSessionKey(persistence: unknown): string | null {
  if (!persistence) return null;
  if (typeof persistence === "string") return persistence.trim() || null;
  if (typeof persistence !== "object") return null;
  if (persistenceKeyCache.has(persistence)) return persistenceKeyCache.get(persistence)!;
  const record = persistence as Record<string, unknown>;
  const meta = record.metadata as Record<string, unknown> | undefined;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const candidates: unknown[] = [];
  function addProvider(handle: unknown) {
    const data = (handle as { data?: Record<string, unknown> } | null)?.data;
    candidates.push(data?.sessionId, data?.conversationId);
  }
  addProvider(meta?.pluginProviderPersistence);
  for (const handle of [record.sessionId, record.nativeHandle]) {
    if (typeof handle === "string" && handle.startsWith("plugin:")) {
      try { addProvider(JSON.parse(handle.slice(7))); } catch { /* Try the legacy fields. */ }
    }
  }
  candidates.push(record.conversationId, record.nativeHandle, record.sessionId,
    meta?.conversationId, meta?.nativeHandle, meta?.sessionId);
  const strings = candidates.filter((value): value is string => typeof value === "string");
  const resolved = strings.find(value => uuid.test(value)) ?? strings.map(value => value.trim()).find(Boolean) ?? null;
  persistenceKeyCache.set(persistence, resolved);
  return resolved;
}

/** An empty icon that keeps menu labels aligned with the checked one. */
const BLANK_ICON = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M0 0h24v24H0z" fill="none"/></svg>',
};

type Counts = ReadonlyMap<string, number>;
type WorkspaceSubagents = ReadonlyMap<string, number>;
type Timer = ReturnType<typeof setTimeout>;

const CONTEXT_POLL_MS = 5000;
const IDLE_POLL_MS = 10 * 60_000;
const POLL_BATCH_SIZE = 100;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export function observeAgents(
  client: PluginClientContext,
  SubagentsPopover: ComponentType<PluginButtonContentProps>,
) {
  const lifetime = new AbortController();
  const agents = new Map<string, ObservedAgent>();
  const accountPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const contextPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const subagentPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const tasksPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const orchestratorPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const accountPillSigs = new Map<string, string>();
  const accountPillFastKeys = new Map<string, string>();
  const contextPillSigs = new Map<string, string>();
  const subagentPillSigs = new Map<string, string>();
  const tasksPillSigs = new Map<string, string>();
  const orchestratorPillSigs = new Map<string, string>();
  const subagentCounts = new Map<string, { total: number; running: number }>();
  const scheduledSwitches = new Map<string, string>();
  const lastPolledAt = new Map<string, number>();
  const tasksConfirmedIdle = new Set<string>();
  const sessionGen = new Map<string, number>();
  let orchestrator: OrchestratorState | undefined;
  const nativeContext = new Set<string>();
  const listeners = new Set<() => void>();
  const presenters = new Map<symbol, ToastApi>();
  let pendingNotice: string | undefined;
  let counts: Counts | null = null;
  let memberSnapshot: readonly ObservedAgent[] = [];
  let workspaceSubagents: WorkspaceSubagents = new Map();
  let accounts: AccountsState | undefined;
  let accountSignature = "";
  let accountLabelCounts: ReadonlyMap<string, number> = new Map();
  let accountLabelCountsLocale = "";
  let cooldownEpoch = 0;
  let pendingPollOnVisible = false;
  let pendingForcePollOnVisible = false;
  let pendingTasksSyncOnVisible = false;

  // Commands have no toast API of their own; mounted plugin surfaces lend theirs.
  function notify(message: string) {
    if (lifetime.signal.aborted) return;
    const presenter = presenters.values().next().value;
    if (presenter) presenter.show(message, { durationMs: 5000 });
    else pendingNotice = message;
  }

  function useNotifications() {
    const toast = useToast();
    useEffect(() => {
      const key = Symbol();
      presenters.set(key, toast);
      if (pendingNotice) {
        notify(pendingNotice);
        pendingNotice = undefined;
      }
      return () => {
        presenters.delete(key);
      };
    }, [toast]);
  }

  const nameOf = (label: string, kind?: AccountSummary["kind"]) =>
    displayLabel(label, (key) => client.i18n.t(messages, key), kind);

  function emit() {
    listeners.forEach((listener) => listener());
  }

  function publishWorkspaceSubagents(shouldEmit = true) {
    const next = new Map<string, number>();
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const running = subagentCounts.get(agent.id)?.running ?? 0;
      if (running > 0) next.set(agent.workspace, (next.get(agent.workspace) ?? 0) + running);
    }
    if (
      workspaceSubagents.size === next.size &&
      [...next].every(([ws, n]) => workspaceSubagents.get(ws) === n)
    ) {
      return;
    }
    workspaceSubagents = next;
    if (shouldEmit) emit();
  }

  async function switchTo(agentId: string, account: AccountSummary, when: "now" | "after-turn") {
    const result = await client.rpc(switchAgentAccountRpc, { agentId, accountId: account.id, when });
    if (result.result === "scheduled") scheduledSwitches.set(agentId, account.id);
    else scheduledSwitches.delete(agentId);
    const tracked = agents.get(agentId);
    if (tracked) renderAccountPill(tracked);
    notify(client.i18n.t(messages, result.result, { label: nameOf(result.accountLabel, account.kind) }));
  }

  // ---- Account pill -------------------------------------------------------------------------

  function renderAccountPill(agent: ObservedAgent) {
    if (!agent.workspace) return;
    const scheduledTarget = agent.running ? (agent.pendingAccount ?? scheduledSwitches.get(agent.id)) : undefined;
    const locale = client.i18n.locale;
    const pill = accountPills.get(agent.id);
    const fastKey = `${accounts?.revision ?? -1}|${cooldownEpoch}|${agent.workspace}|${agent.account}|${agent.running ? 1 : 0}|${agent.model ?? ""}|${scheduledTarget ?? ""}|${locale}`;
    if (pill && accountPillFastKeys.get(agent.id) === fastKey) return;
    accountPillFastKeys.set(agent.id, fastKey);

    const list = accounts?.accounts ?? [];
    if (accountLabelCountsLocale !== locale) {
      const rebuilt = new Map<string, number>();
      for (const account of list) {
        const display = nameOf(account.label, account.kind).toLowerCase();
        rebuilt.set(display, (rebuilt.get(display) ?? 0) + 1);
      }
      accountLabelCounts = rebuilt;
      accountLabelCountsLocale = locale;
    }
    const current = list.find((account) => account.id === agent.account);
    const healthy = !current || (current.usable && current.status !== "signed-out");
    const now = Date.now();
    const choices: PluginButtonMenuEntry<PluginText>[] = list.map((account) => {
      const selected = account.id === agent.account;
      const queuedHere = scheduledTarget === account.id;
      const unavailable = !account.usable || account.status === "signed-out";
      const display = nameOf(account.label, account.kind);
      const duplicateName = (accountLabelCounts.get(display.toLowerCase()) ?? 0) > 1;
      const disambiguator = duplicateName ? (account.email ?? account.id) : null;
      const planTag = shortPlan(account.plan, display);
      const quota = compactQuotaSummary(account, agent.model, locale);
      const cooling = activeCooldownForModel(account, agent.model, now);
      const supported = cachedAccountSupportsModel(account, agent.model);
      const action = (when: "now" | "after-turn") => ({
        kind: "action" as const,
        onPress: () => switchTo(agent.id, account, when),
      });
      return {
        kind: "item",
        id: account.id,
        title: [
          display,
          disambiguator,
          account.note,
          quota,
          supported === false ? client.i18n.t(messages, "modelUnsupported") : null,
          cooling ? client.i18n.t(messages, "coolingShort") : null,
          planTag,
        ]
          .filter(Boolean)
          .join(" · "),
        icon: selected
          ? "Check"
          : queuedHere
            ? "Clock"
            : unavailable
              ? "UserX"
              : supported === false || cooling
                ? "TriangleAlert"
                : "UserRound",
        disabled: (selected && !scheduledTarget) || unavailable,
        behavior:
          agent.running && !selected
            ? {
                kind: "menu",
                items: [
                  { kind: "item", id: "now", title: messages.message("now"), icon: "Zap", behavior: action("now") },
                  { kind: "item", id: "after", title: messages.message("after"), icon: "Clock", behavior: action("after-turn") },
                ],
              }
            : action("now"),
      };
    });
    if (choices.length) choices.push({ kind: "separator", id: "separator" });
    choices.push({
      kind: "item",
      id: "manage",
      title: messages.message("manage"),
      icon: "Settings2",
      behavior: { kind: "action", onPress: () => client.openScreen({ screenId: "accounts" }) },
    });
    const label = current ? nameOf(current.label, current.kind) : agent.account;
    const choiceSig = choices
      .map((entry) =>
        entry.kind === "separator"
          ? "-"
          : `${entry.id}:${typeof entry.title === "string" ? entry.title : ""}:${typeof entry.icon === "string" ? entry.icon : ""}:${entry.disabled ? 1 : 0}`,
      )
      .join("|");
    const sig = `${agent.workspace}|${healthy ? 1 : 0}|${agent.running ? 1 : 0}|${scheduledTarget ?? ""}|${label}|${locale}|${choiceSig}`;
    if (pill && accountPillSigs.get(agent.id) === sig) return;
    accountPillSigs.set(agent.id, sig);
    const button: PluginButton<PluginText> = {
      icon: healthy ? "UserRound" : "UserX",
      title: healthy ? messages.message("pill") : messages.message("pillSignedOut"),
      label,
      behavior: { kind: "menu", items: choices },
    };
    if (pill) pill.update(button);
    else {
      accountPills.set(
        agent.id,
        client.addComposerPill({ id: "account", agentId: agent.id, workspaceId: agent.workspace, button }),
      );
    }
  }

  // ---- Context & Session totals pill --------------------------------------------------------

  function contextLabel(usage: ContextUsage | null | undefined, isNative: boolean): PluginText | null {
    if (isNative) {
      const session = usage?.session;
      if (!session || session.requests <= 0) return null;
      const totalTokens = session.input + session.cached + session.output;
      if (session.pricedRequests > 0) {
        return `${usd(session.cost, client.i18n.locale)} · ${tokens(totalTokens)}`;
      }
      return tokens(totalTokens);
    }
    if (!usage) return messages.message("context.labelEmpty");
    if (!usage.size) return messages.message("context.labelNoSize", { used: tokens(usage.used) });
    return messages.message("context.label", {
      used: tokens(usage.used),
      size: tokens(usage.size),
      pct: percent(usage.used / usage.size, client.i18n.locale),
    });
  }

  function renderContextPill(agent: ObservedAgent) {
    const isNative = nativeContext.has(agent.id);
    const usage = contextStore.get(agent.id);
    const label = agent.workspace ? contextLabel(usage, isNative) : null;
    if (!agent.workspace || label === null) {
      contextPills.get(agent.id)?.remove();
      contextPills.delete(agent.id);
      contextPillSigs.delete(agent.id);
      return;
    }
    const session = usage?.session;
    const sessionSig = session
      ? `${session.requests}:${session.input}:${session.cached}:${session.output}:${session.pricedRequests}:${session.cost}`
      : "";
    const sig = usage
      ? `${agent.workspace}|${isNative ? 1 : 0}|${usage.used}|${usage.size ?? ""}|${sessionSig}|${client.i18n.locale}`
      : `${agent.workspace}|${isNative ? 1 : 0}|empty|${client.i18n.locale}`;
    const pill = contextPills.get(agent.id);
    if (pill && contextPillSigs.get(agent.id) === sig) return;
    contextPillSigs.set(agent.id, sig);
    const button: PluginButton<PluginText> = {
      icon: isNative ? "Activity" : "Gauge",
      title: isNative ? messages.message("context.sessionTitle") : messages.message("context.title"),
      label,
      behavior: { kind: "popover", Content: ContextPopover },
    };
    if (pill) pill.update({ icon: button.icon, title: button.title, label: button.label });
    else {
      contextPills.set(
        agent.id,
        client.addComposerPill({ id: "context", agentId: agent.id, workspaceId: agent.workspace, button }),
      );
    }
  }

  // ---- Subagent pill ------------------------------------------------------------------------

  function renderSubagentPill(agent: ObservedAgent) {
    const count = subagentCounts.get(agent.id);
    if (!agent.workspace || !count?.total) {
      subagentPills.get(agent.id)?.remove();
      subagentPills.delete(agent.id);
      subagentPillSigs.delete(agent.id);
      return;
    }
    const sig = `${agent.workspace}|${count.running}|${count.total}`;
    const pill = subagentPills.get(agent.id);
    if (pill && subagentPillSigs.get(agent.id) === sig) return;
    subagentPillSigs.set(agent.id, sig);
    const label = count.running
      ? messages.message("subagents.pillLabel", { running: count.running, total: count.total })
      : messages.message("subagents.pillLabelIdle", { total: count.total });
    if (pill) {
      pill.update({ label });
      return;
    }
    const workspace = agent.workspace;
    subagentPills.set(
      agent.id,
      client.addComposerPill({
        id: "subagents",
        agentId: agent.id,
        workspaceId: workspace,
        button: {
          icon: "Bot",
          title: messages.message("subagents.pill"),
          label,
          behavior: { kind: "popover", Content: SubagentsPopover },
        },
      }),
    );
  }

  // ---- Tasks pill ---------------------------------------------------------------------------

  function renderTasksPill(agent: ObservedAgent) {
    const snapshot = tasksStore.get(agent.id);
    const steps = snapshot?.steps;
    if (!agent.workspace || !steps?.length) {
      tasksPills.get(agent.id)?.remove();
      tasksPills.delete(agent.id);
      tasksPillSigs.delete(agent.id);
      return;
    }
    const { done, total } = countSteps(steps);
    const sig = `${agent.workspace}|${done}/${total}`;
    const pill = tasksPills.get(agent.id);
    if (pill && tasksPillSigs.get(agent.id) === sig) return;
    tasksPillSigs.set(agent.id, sig);
    const label = `${done}/${total}`;
    if (pill) {
      pill.update({ label });
      return;
    }
    tasksPills.set(
      agent.id,
      client.addComposerPill({
        id: "tasks",
        agentId: agent.id,
        workspaceId: agent.workspace,
        button: {
          icon: "ListChecks",
          title: messages.message("tasks.title"),
          label,
          behavior: { kind: "popover", Content: TasksPopover },
        },
      }),
    );
  }

  // ---- Orchestrator pill --------------------------------------------------------------------

  function effectiveOrchestrator(agent: ObservedAgent, state: OrchestratorState) {
    const override = agent.account !== SYSTEM_ACCOUNT_ID ? state.overrides[agent.account] : undefined;
    const savedPlanner = override ? override.planner : state.planner;
    const savedExecutor = override ? override.executor : state.executor;
    const plannerFamily = state.planners.find((family) => family.variants.some((variant) => variant.label === savedPlanner));
    const executorFamily = state.executors.find((family) => family.variants.some((variant) => variant.label === savedExecutor));
    return {
      isOverride: Boolean(override),
      savedPlanner,
      savedExecutor,
      effectivePlanner: plannerFamily && plannerFamily.accounts.includes(agent.account) ? savedPlanner : null,
      effectiveExecutor: executorFamily && executorFamily.accounts.includes(agent.account) ? savedExecutor : null,
    };
  }

  async function chooseOrchestrator(
    agent: ObservedAgent,
    patch: { planner?: string | null; executor?: string | null; accountId?: string; inheritGlobal?: boolean },
  ) {
    try {
      const { state, applied } = await client.rpc(setOrchestratorRpc, { ...patch, applyTo: agent.id });
      orchestrator = state;
      agents.forEach(renderOrchestratorPill);
      notify(client.i18n.t(messages, `orchestrator.applied.${applied}`));
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  function roleMenu(
    agent: ObservedAgent,
    role: "planner" | "executor",
    families: readonly ModelFamily[],
    saved: string | null,
    overrideAccountId?: string,
  ): PluginButtonMenuEntry<PluginText>[] {
    const scope = overrideAccountId ? { accountId: overrideAccountId } : {};
    const entries: PluginButtonMenuEntry<PluginText>[] = families.map((family) => {
      const choose = (label: string) => ({
        kind: "action" as const,
        onPress: () => chooseOrchestrator(agent, { ...scope, [role]: label }),
      });
      const chosen = family.variants.some((variant) => variant.label === saved);
      const missing = !family.accounts.includes(agent.account);
      if (family.variants.length === 1) {
        const only = family.variants[0]!;
        return {
          kind: "item",
          id: family.id,
          title: only.label,
          icon: chosen ? "Check" : BLANK_ICON,
          disabled: missing,
          behavior: choose(only.label),
        };
      }
      return {
        kind: "item",
        id: family.id,
        title: family.label,
        icon: chosen ? "Check" : BLANK_ICON,
        disabled: missing,
        behavior: {
          kind: "menu",
          items: family.variants.map((variant) => ({
            kind: "item" as const,
            id: variant.id,
            title: variant.effort || variant.label,
            icon: variant.label === saved ? "Check" : BLANK_ICON,
            behavior: choose(variant.label),
          })),
        },
      };
    });
    entries.push({ kind: "separator", id: `${role}-separator` });
    entries.push({
      kind: "item",
      id: `${role}-default`,
      title: messages.message("orchestrator.default"),
      icon: saved ? BLANK_ICON : "Check",
      behavior: { kind: "action", onPress: () => chooseOrchestrator(agent, { ...scope, [role]: null }) },
    });
    return entries;
  }

  function renderOrchestratorPill(agent: ObservedAgent) {
    if (!agent.workspace || !isOrchestratorModel(agent.model) || !orchestrator) {
      orchestratorPills.get(agent.id)?.remove();
      orchestratorPills.delete(agent.id);
      orchestratorPillSigs.delete(agent.id);
      return;
    }
    const state = orchestrator;
    const { isOverride, savedPlanner, savedExecutor, effectivePlanner, effectiveExecutor } = effectiveOrchestrator(agent, state);
    const overrideAccountId = isOverride ? agent.account : undefined;
    let label: PluginText;
    if (effectivePlanner && effectiveExecutor) {
      label = `${shortModelLabel(effectivePlanner)} / ${shortModelLabel(effectiveExecutor)}`;
    } else if (effectivePlanner) {
      label = shortModelLabel(effectivePlanner);
    } else if (effectiveExecutor) {
      label = `${client.i18n.t(messages, "orchestrator.pillDefault")} / ${shortModelLabel(effectiveExecutor)}`;
    } else {
      label = messages.message("orchestrator.pillDefault");
    }

    const familiesSig = (families: readonly ModelFamily[]) =>
      families
        .map((f) => `${f.id}:${f.accounts.includes(agent.account) ? 1 : 0}:${f.variants.map((v) => v.id).join(",")}`)
        .join(";");
    const sig = `${agent.workspace}|${agent.account}|${isOverride ? 1 : 0}|${savedPlanner ?? ""}|${savedExecutor ?? ""}|${effectivePlanner ?? ""}|${effectiveExecutor ?? ""}|${client.i18n.locale}|${familiesSig(state.planners)}|${familiesSig(state.executors)}`;
    const pill = orchestratorPills.get(agent.id);
    if (pill && orchestratorPillSigs.get(agent.id) === sig) return;
    orchestratorPillSigs.set(agent.id, sig);

    const menuItems: PluginButtonMenuEntry<PluginText>[] = [
      {
        kind: "item",
        id: "planner",
        title: messages.message("orchestrator.planner"),
        icon: "Sparkles",
        behavior: { kind: "menu", items: roleMenu(agent, "planner", state.planners, savedPlanner, overrideAccountId) },
      },
      {
        kind: "item",
        id: "executor",
        title: messages.message("orchestrator.executor"),
        icon: "Cpu",
        behavior: { kind: "menu", items: roleMenu(agent, "executor", state.executors, savedExecutor, overrideAccountId) },
      },
      { kind: "separator", id: "separator" },
      {
        kind: "item",
        id: "manage",
        title: messages.message("orchestrator.manage"),
        icon: "Settings2",
        behavior: { kind: "action", onPress: () => client.openScreen({ screenId: "accounts" }) },
      },
    ];

    const button: PluginButton<PluginText> = {
      icon: "Workflow",
      title: isOverride ? messages.message("orchestrator.pillOverride") : messages.message("orchestrator.pillTitle"),
      label,
      behavior: { kind: "menu", items: menuItems },
    };
    if (pill) pill.update(button);
    else {
      orchestratorPills.set(
        agent.id,
        client.addComposerPill({ id: "orchestrator", agentId: agent.id, workspaceId: agent.workspace, button }),
      );
    }
  }

  async function readOrchestrator(refresh = false) {
    try {
      orchestrator = await client.rpc(getOrchestratorRpc, { refresh });
      agents.forEach(renderOrchestratorPill);
    } catch (error) {
      if (!lifetime.signal.aborted) console.warn("[antigravity-accounts] orchestrator settings unavailable", error);
    }
  }
  void readOrchestrator();
  const orchestratorTimer = setInterval(() => {
    if (!isPageVisible()) return;
    void readOrchestrator();
  }, 10 * 60_000);

  const pendingTaskAgents = new Set<string>();
  const readingTasks = new Map<string, number>();
  const confirmAfterSwitch = new Set<string>();
  async function refreshTasks(ids: Iterable<string>) {
    for (const batch of chunk([...new Set(ids)], POLL_BATCH_SIZE)) {
      if (lifetime.signal.aborted) return;
      const startGen = new Map<string, number>();
      for (const id of batch) {
        if (!agents.has(id)) continue;
        const gen = sessionGen.get(id) ?? 0;
        if (readingTasks.get(id) === gen) {
          pendingTaskAgents.add(id);
        } else {
          readingTasks.set(id, gen);
          startGen.set(id, gen);
          pendingTaskAgents.delete(id);
        }
      }
      if (!startGen.size) continue;
      const agentIds = [...startGen.keys()];
      const response = await client.rpc(agentTasksRpc, { agentIds }).catch(() => null);
      if (lifetime.signal.aborted) return;
      const retry: string[] = [];
      for (const [id, gen] of startGen) {
        if (readingTasks.get(id) !== gen) continue;
        readingTasks.delete(id);
        const agent = agents.get(id);
        if (!agent || (sessionGen.get(id) ?? 0) !== gen) continue;
        const snapshot = response?.tasks[id];
        if (snapshot !== undefined && !response?.unavailable?.includes(id)) {
          // The first RPC may join a host refresh already in flight at the switch.
          // Confirm a nonempty result once that shared refresh has completed.
          if (confirmAfterSwitch.delete(id) && snapshot !== null) {
            pendingTaskAgents.add(id);
          } else {
            const previous = tasksStore.get(id);
            tasksStore.set(id, snapshot);
            if (previous !== tasksStore.get(id)) renderTasksPill(agent);
            if (!agent.running && !pendingTaskAgents.has(id)) {
              tasksConfirmedIdle.add(id);
            }
          }
        }
        if (pendingTaskAgents.delete(id)) retry.push(id);
      }
      if (retry.length) void refreshTasks(retry);
    }
  }

  let tasksTimer: Timer | undefined;
  function syncTasksSoon() {
    if (lifetime.signal.aborted) return;
    if (!isPageVisible()) {
      pendingTasksSyncOnVisible = true;
      return;
    }
    if (tasksTimer !== undefined) return;
    tasksTimer = setTimeout(() => {
      tasksTimer = undefined;
      if (!isPageVisible()) {
        pendingTasksSyncOnVisible = true;
        return;
      }
      const candidates: string[] = [];
      for (const agent of agents.values()) {
        if (!agent.workspace) continue;
        if (agent.running || !tasksConfirmedIdle.has(agent.id)) {
          candidates.push(agent.id);
        }
      }
      if (candidates.length > 0) void refreshTasks(candidates);
    }, 400);
  }

  let polling = false;
  async function pollContext(forceAll = false) {
    if (lifetime.signal.aborted) return;
    if (!isPageVisible()) {
      pendingPollOnVisible = true;
      if (forceAll) pendingForcePollOnVisible = true;
      return;
    }
    const now = Date.now();
    const due: string[] = [];
    const dueTasks: string[] = [];
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const prev = lastPolledAt.get(agent.id) ?? 0;
      const hasRunningSubagents = (subagentCounts.get(agent.id)?.running ?? 0) > 0;
      if (forceAll || agent.running || hasRunningSubagents || prev === 0 || now - prev >= IDLE_POLL_MS) {
        due.push(agent.id);
        if (forceAll || agent.running || prev === 0 || !tasksConfirmedIdle.has(agent.id)) {
          dueTasks.push(agent.id);
        }
      }
    }
    if (polling || due.length === 0) return;
    if (dueTasks.length > 0) void refreshTasks(dueTasks);
    polling = true;
    try {
      for (const batch of chunk(due, POLL_BATCH_SIZE)) {
        if (lifetime.signal.aborted) break;
        const startGen = new Map(batch.map(id => [id, sessionGen.get(id) ?? 0]));
        const [contextRes, subagentRes] = await Promise.all([
          client.rpc(contextUsageRpc, { agentIds: batch }),
          client.rpc(subagentCountsRpc, { agentIds: batch }).catch(() => null),
        ]);
        if (lifetime.signal.aborted) break;
        const nativeSet = new Set(contextRes.native);
        for (const id of batch) {
          // Guard against writing back to agents that were archived or removed while the RPC was in flight.
          const agent = agents.get(id);
          if (!agent || (sessionGen.get(id) ?? 0) !== startGen.get(id)) continue;
          lastPolledAt.set(id, Date.now());
          const prevNative = nativeContext.has(id);
          const nextNative = nativeSet.has(id);
          const nativeChanged = prevNative !== nextNative;
          if (nextNative) nativeContext.add(id);
          else nativeContext.delete(id);

          const prevUsage = contextStore.get(id) ?? null;
          const nextUsage = contextRes.usage[id] ?? null;
          const prevSession = prevUsage?.session ?? null;
          const nextSession = nextUsage?.session ?? null;
          const sessionChanged =
            (prevSession === null) !== (nextSession === null) ||
            (prevSession !== null &&
              nextSession !== null &&
              (prevSession.requests !== nextSession.requests ||
                prevSession.input !== nextSession.input ||
                prevSession.cached !== nextSession.cached ||
                prevSession.output !== nextSession.output ||
                prevSession.cost !== nextSession.cost ||
                prevSession.pricedRequests !== nextSession.pricedRequests));
          const usageChanged =
            (prevUsage === null) !== (nextUsage === null) ||
            sessionChanged ||
            (prevUsage !== null &&
              nextUsage !== null &&
              (prevUsage.used !== nextUsage.used ||
                prevUsage.size !== nextUsage.size ||
                prevUsage.input !== nextUsage.input ||
                prevUsage.cached !== nextUsage.cached ||
                prevUsage.output !== nextUsage.output ||
                prevUsage.sizeSource !== nextUsage.sizeSource ||
                prevUsage.updatedAt !== nextUsage.updatedAt ||
                prevUsage.model !== nextUsage.model));
          if (usageChanged || nativeChanged) {
            contextStore.set(id, nextUsage, nextNative);
          }

          // Only overwrite subagent counts when the RPC succeeded, avoiding flicker on transient failures.
          let subagentChanged = false;
          if (subagentRes) {
            const prevCount = subagentCounts.get(id);
            const found = subagentRes.counts[id];
            if (found) {
              if (!prevCount || prevCount.total !== found.total || prevCount.running !== found.running) {
                subagentCounts.set(id, found);
                subagentChanged = true;
              }
            } else if (prevCount) {
              subagentCounts.delete(id);
              subagentChanged = true;
            }
          }
          if (nativeChanged || usageChanged || (!nextNative && !contextPills.has(id))) {
            renderContextPill(agent);
          }
          if (subagentChanged) {
            renderSubagentPill(agent);
          }
        }
      }
      publishWorkspaceSubagents();
    } catch (error) {
      if (!lifetime.signal.aborted) console.warn("[antigravity-accounts] context refresh failed", error);
    } finally {
      polling = false;
    }
  }

  let soon: Timer | undefined;
  function pollSoon() {
    clearTimeout(soon);
    if (!isPageVisible()) {
      pendingPollOnVisible = true;
      return;
    }
    soon = setTimeout(() => void pollContext(), 800);
  }
  const removeVisibilityListener = onPageVisibilityChange((visible) => {
    if (!visible || lifetime.signal.aborted) return;
    cooldownEpoch += 1;
    agents.forEach(renderAccountPill);
    scheduleCooldownRefresh();
    if (pendingTasksSyncOnVisible) {
      pendingTasksSyncOnVisible = false;
      syncTasksSoon();
    }
    if (pendingPollOnVisible || pendingForcePollOnVisible) {
      const force = pendingForcePollOnVisible;
      pendingPollOnVisible = false;
      pendingForcePollOnVisible = false;
      void pollContext(force);
    } else {
      void pollContext();
    }
  });
  const contextTimer = setInterval(() => {
    if (!isPageVisible()) return;
    void pollContext();
  }, CONTEXT_POLL_MS);

  // ---- Accounts -----------------------------------------------------------------------------

  let cooldownTimer: Timer | undefined;
  function scheduleCooldownRefresh() {
    clearTimeout(cooldownTimer);
    if (lifetime.signal.aborted || !accounts || !isPageVisible()) return;
    const now = Date.now();
    let earliest = Infinity;
    for (const account of accounts.accounts) {
      for (const cooldown of account.cooldowns) {
        const until = Date.parse(cooldown.until);
        if (Number.isFinite(until) && until > now && until < earliest) earliest = until;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const waitMs = Math.min(2_147_483_647, Math.max(250, earliest - now + 250));
    cooldownTimer = setTimeout(() => {
      if (lifetime.signal.aborted || !isPageVisible()) return;
      cooldownEpoch += 1;
      agents.forEach(renderAccountPill);
      scheduleCooldownRefresh();
    }, waitMs);
  }

  function applyAccounts(next: AccountsState) {
    if (lifetime.signal.aborted || (accounts && accounts.revision > next.revision)) return;
    accounts = next;
    const locale = client.i18n.locale;
    const rebuiltLabels = new Map<string, number>();
    for (const account of next.accounts) {
      const display = nameOf(account.label, account.kind).toLowerCase();
      rebuiltLabels.set(display, (rebuiltLabels.get(display) ?? 0) + 1);
    }
    accountLabelCounts = rebuiltLabels;
    accountLabelCountsLocale = locale;
    for (const [agentId, targetId] of scheduledSwitches.entries()) {
      const target = next.accounts.find((entry) => entry.id === targetId);
      if (!target || !target.usable || target.status === "signed-out") scheduledSwitches.delete(agentId);
    }
    agents.forEach(renderAccountPill);
    scheduleCooldownRefresh();
    // Refresh Orchestrator model lists whenever account membership, sign-in state, or overrides change.
    const nextSignature = next.accounts
      .map((a) => `${a.id}:${a.status}:${a.email ?? ""}:${JSON.stringify(a.orchestratorOverride)}`)
      .join("|");
    if (accountSignature && nextSignature !== accountSignature) {
      void readOrchestrator(true);
    }
    accountSignature = nextSignature;
  }

  let retry: Timer | undefined;
  async function readAccounts() {
    try {
      applyAccounts(await client.rpc(listAccountsRpc, {}));
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn("[antigravity-accounts] account list unavailable", error);
      clearTimeout(retry);
      retry = setTimeout(readAccounts, 5000);
    }
  }

  const watch = client.subscribe(
    watchAccountsSubscription,
    {},
    ({ revision }) => {
      if (revision > (accounts?.revision ?? -1)) void readAccounts();
    },
    { signal: lifetime.signal },
  );
  void watch.ready.catch((error: unknown) => {
    if (!lifetime.signal.aborted) console.warn("[antigravity-accounts] account watch unavailable", error);
  });
  void readAccounts();

  // ---- Agents -------------------------------------------------------------------------------

  function publishAgents() {
    const nextCounts = new Map<string, number>();
    const nextMembers: ObservedAgent[] = [];
    for (const member of agents.values()) {
      nextMembers.push(member);
      nextCounts.set(member.account, (nextCounts.get(member.account) ?? 0) + 1);
    }
    const sameCounts =
      counts !== null &&
      counts.size === nextCounts.size &&
      [...nextCounts].every(([accId, n]) => counts!.get(accId) === n);
    if (!sameCounts) {
      counts = nextCounts;
    }
    memberSnapshot = nextMembers;
    publishWorkspaceSubagents(false);
    emit();
  }

  function remove(id: string): boolean {
    const had = agents.delete(id);
    if (had) sessionGen.set(id, (sessionGen.get(id) ?? 0) + 1);
    confirmAfterSwitch.delete(id);
    pendingTaskAgents.delete(id);
    tasksConfirmedIdle.delete(id);
    accountPills.get(id)?.remove();
    accountPills.delete(id);
    accountPillSigs.delete(id);
    accountPillFastKeys.delete(id);
    contextPills.get(id)?.remove();
    contextPills.delete(id);
    contextPillSigs.delete(id);
    subagentPills.get(id)?.remove();
    subagentPills.delete(id);
    subagentPillSigs.delete(id);
    tasksPills.get(id)?.remove();
    tasksPills.delete(id);
    tasksPillSigs.delete(id);
    orchestratorPills.get(id)?.remove();
    orchestratorPills.delete(id);
    orchestratorPillSigs.delete(id);
    subagentCounts.delete(id);
    scheduledSwitches.delete(id);
    lastPolledAt.delete(id);
    nativeContext.delete(id);
    contextStore.delete(id);
    tasksStore.delete(id);
    return had;
  }

  function upsert(row: AgentRow): boolean {
    if (row.archivedAt || !isAntigravityProvider(row.provider)) return remove(row.id);
    const member: ObservedAgent = {
      id: row.id,
      sessionKey: persistenceSessionKey(row.persistence),
      workspace: row.workspaceId ?? null,
      account: accountIdFromMetadata(row.metadata),
      pendingAccount: pendingAccountIdFromMetadata(row.metadata),
      running: row.status === "running" || row.status === "initializing",
      model: row.model ?? null,
      title: row.title ?? null,
    };
    const old = agents.get(row.id);
    if (!member.running || (old && old.account !== member.account) || (old?.pendingAccount && !member.pendingAccount)) {
      scheduledSwitches.delete(row.id);
    }
    const sessionChanged = old !== undefined && old.sessionKey !== member.sessionKey;
    if (member.running || sessionChanged) {
      tasksConfirmedIdle.delete(row.id);
    }
    // A status change usually means a turn started or ended: context changes then.
    if (!old || sessionChanged || old.running !== member.running) {
      lastPolledAt.delete(row.id);
      pollSoon();
    }
    if (
      old &&
      !sessionChanged &&
      old.workspace === member.workspace &&
      old.account === member.account &&
      old.pendingAccount === member.pendingAccount &&
      old.running === member.running &&
      old.model === member.model &&
      old.title === member.title
    ) {
      return false;
    }
    const workspaceChanged = !old || old.workspace !== member.workspace;
    const accountChanged = !old || old.account !== member.account;
    const pendingChanged = !old || old.pendingAccount !== member.pendingAccount;
    const runningChanged = !old || old.running !== member.running;
    const modelChanged = !old || old.model !== member.model;

    if (old && old.workspace !== member.workspace) remove(row.id);
    agents.set(row.id, member);
    if (sessionChanged) {
      sessionGen.set(row.id, (sessionGen.get(row.id) ?? 0) + 1);
      confirmAfterSwitch.add(row.id);
      tasksStore.delete(row.id);
    }
    if (workspaceChanged || sessionChanged) {
      renderTasksPill(member);
    }
    if (sessionChanged && isPageVisible()) {
      void refreshTasks([row.id]);
    }
    if (workspaceChanged || accountChanged || pendingChanged || runningChanged || modelChanged) {
      renderAccountPill(member);
    }
    if (workspaceChanged) {
      renderContextPill(member);
      renderSubagentPill(member);
    }
    if (workspaceChanged || accountChanged || modelChanged) {
      renderOrchestratorPill(member);
    }
    return true;
  }

  let reconnect: Timer | undefined;
  async function subscribeToAgents() {
    const options = { subscribe: {}, signal: lifetime.signal };
    try {
      const { subscription } = await client.paseo.agents.list({ ...options, filter: { includeBackground: true } });
      return { subscription, includeBackground: true };
    } catch (error) {
      if (lifetime.signal.aborted || !isUnsupportedBackgroundFilterError(error)) throw error;
      const { subscription } = await client.paseo.agents.list(options);
      return { subscription, includeBackground: false };
    }
  }

  async function observe() {
    try {
      const { subscription, includeBackground } = await subscribeToAgents();
      if (lifetime.signal.aborted) return;
      let snapshotGen = 0;
      let paging: { gen: number; touched: Set<string>; removed: Set<string> } | null = null;
      subscription.subscribe({
        async snapshot({ entries, pageInfo }) {
          if (lifetime.signal.aborted) return;
          const gen = ++snapshotGen;
          let changed = false;
          const seenIds = new Set(entries.map(({ agent }) => agent.id));
          for (const { agent } of entries) {
            if (upsert(agent)) changed = true;
          }
          if (!pageInfo?.hasMore || !pageInfo.nextCursor) {
            paging = null;
            for (const id of agents.keys()) {
              if (!seenIds.has(id) && remove(id)) changed = true;
            }
            if (changed || counts === null) publishAgents();
            return;
          }
          const activePaging = { gen, touched: new Set<string>(), removed: new Set<string>() };
          paging = activePaging;
          if (changed || counts === null) publishAgents();
          const current = () => snapshotGen === activePaging.gen && !lifetime.signal.aborted;
          const seenCursors = new Set<string>();
          let cursor = pageInfo.nextCursor;
          let filtered = includeBackground;
          try {
            while (current()) {
              if (seenCursors.has(cursor)) throw new Error("Repeated agent directory cursor");
              seenCursors.add(cursor);
              const options = { page: { limit: 200, cursor }, signal: lifetime.signal };
              let page;
              try {
                page = await client.paseo.agents.list(filtered ? { ...options, filter: { includeBackground: true } } : options);
              } catch (error) {
                if (!current() || !filtered || !isUnsupportedBackgroundFilterError(error)) throw error;
                filtered = false;
                page = await client.paseo.agents.list(options);
              }
              if (!current()) return;
              for (const { agent } of page.entries) {
                seenIds.add(agent.id);
                if (!activePaging.touched.has(agent.id) && !activePaging.removed.has(agent.id)) upsert(agent);
              }
              if (!page.pageInfo.hasMore) break;
              if (!page.pageInfo.nextCursor) throw new Error("Missing agent directory cursor");
              cursor = page.pageInfo.nextCursor;
            }
            if (!current()) return;
            for (const id of agents.keys()) if (!seenIds.has(id) && !activePaging.touched.has(id)) remove(id);
          } catch (error) {
            if (!current()) return;
            console.warn("[antigravity-accounts] agent directory pagination failed", error);
          } finally {
            if (paging === activePaging) {
              paging = null;
              if (current()) publishAgents();
            }
          }
        },
        update(message) {
          if (lifetime.signal.aborted || message.type !== "agent_update") return;
          const update = message.payload;
          let changed: boolean;
          if (update.kind === "remove") {
            paging?.removed.add(update.agentId);
            paging?.touched.delete(update.agentId);
            changed = remove(update.agentId);
          } else {
            paging?.touched.add(update.agent.id);
            paging?.removed.delete(update.agent.id);
            changed = upsert(update.agent);
          }
          if (changed) publishAgents();
        },
      });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn("[antigravity-accounts] agent observation unavailable", error);
      reconnect = setTimeout(observe, 5000);
    }
  }
  void observe();

  // ---- /account & /orchestrator -------------------------------------------------------------

  const slashAccount = client.addSlashCommand({
    name: "account",
    context: "agent",
    description: messages.message("slash"),
    argumentHint: messages.message("hint"),
    async onSubmit({ agent, args }) {
      if (!isAntigravityProvider(agent.provider)) return notify(client.i18n.t(messages, "only"));
      const state = await client.rpc(listAccountsRpc, {});
      applyAccounts(state);
      const list = state.accounts;
      const current = accountIdFromMetadata(agent.metadata);
      const input = args.trim().toLowerCase();
      if (!input) {
        const curAccount = list.find((account) => account.id === current);
        return notify(
          client.i18n.t(messages, "choices", {
            label: curAccount ? nameOf(curAccount.label, curAccount.kind) : current,
            list: list
              .map((account, index) => {
                const unavailable = !account.usable || account.status === "signed-out";
                const quota = unavailable ? null : compactQuotaSummary(account, agent.model, client.i18n.locale);
                const status = unavailable ? client.i18n.t(messages, `status.${account.status}`) : null;
                const extras = [account.note, status, quota].filter(Boolean).join(" · ");
                return `${index + 1}. ${nameOf(account.label, account.kind)}${extras ? ` (${extras})` : ""}`;
              })
              .join("\n"),
          }),
        );
      }
      const named = (account: AccountSummary) => nameOf(account.label, account.kind).toLowerCase();
      let matches = list.filter((account) => named(account) === input || account.label.toLowerCase() === input);
      if (/^\d+$/.test(input)) matches = list.slice(Number(input) - 1, Number(input));
      else if (!matches.length) matches = list.filter((account) => named(account).startsWith(input));
      if (matches.length !== 1) return notify(client.i18n.t(messages, matches.length ? "ambiguous" : "noMatch"));
      const target = matches[0]!;
      if (!target.usable || target.status === "signed-out") {
        return notify(target.statusDetail || client.i18n.t(messages, "unusable"));
      }
      const busy = agent.status === "running" || agent.status === "initializing";
      await switchTo(agent.id, target, busy ? "after-turn" : "now");
    },
  });

  const slashOrchestrator = client.addSlashCommand({
    name: "orchestrator",
    context: "agent",
    description: messages.message("orchestrator.slash"),
    argumentHint: messages.message("orchestrator.slashHint"),
    async onSubmit({ agent, args }) {
      if (!isAntigravityProvider(agent.provider)) return notify(client.i18n.t(messages, "only"));
      const state = await client.rpc(getOrchestratorRpc, {});
      orchestrator = state;
      const member = agents.get(agent.id) ?? {
        id: agent.id,
        sessionKey: null,
        workspace: agent.workspaceId ?? null,
        account: accountIdFromMetadata(agent.metadata),
        pendingAccount: pendingAccountIdFromMetadata(agent.metadata),
        running: agent.status === "running" || agent.status === "initializing",
        model: agent.model ?? null,
        title: agent.title ?? null,
      };
      const input = args.trim();
      const eff = effectiveOrchestrator(member, state);
      const scope = eff.isOverride ? { accountId: member.account } : {};
      if (!input) {
        return notify(
          client.i18n.t(messages, "orchestrator.slashCurrent", {
            planner: eff.savedPlanner ?? client.i18n.t(messages, "orchestrator.default"),
            executor: eff.savedExecutor ?? client.i18n.t(messages, "orchestrator.default"),
          }),
        );
      }
      const lower = input.toLowerCase();
      const presets = resolvePresets(state);
      const preset = presets.find((p) => p.id === lower);
      if (preset) {
        await chooseOrchestrator(member, { ...scope, planner: preset.planner, executor: preset.executor });
        return;
      }
      const [first, ...rest] = input.split(/\s+/);
      const role = first?.toLowerCase() === "planner" || first?.toLowerCase() === "executor" ? (first.toLowerCase() as "planner" | "executor") : null;
      const query = (role ? rest.join(" ") : input).trim().toLowerCase();
      const findVariant = (families: readonly ModelFamily[]) => {
        if (query === "default" || query === "reset") return null;
        for (const family of families) {
          for (const variant of family.variants) {
            if (
              variant.label.toLowerCase() === query ||
              variant.id.toLowerCase() === query ||
              shortModelLabel(variant.label).toLowerCase() === query
            ) {
              return variant.label;
            }
          }
        }
        for (const family of families) {
          for (const variant of family.variants) {
            if (variant.label.toLowerCase().includes(query) || variant.id.toLowerCase().includes(query)) {
              return variant.label;
            }
          }
        }
        return undefined;
      };
      if (role) {
        const picked = findVariant(role === "planner" ? state.planners : state.executors);
        if (picked === undefined) return notify(client.i18n.t(messages, "orchestrator.slashNoMatch"));
        await chooseOrchestrator(member, { ...scope, [role]: picked });
        return;
      }
      const asPlanner = findVariant(state.planners);
      if (asPlanner !== undefined) {
        await chooseOrchestrator(member, { ...scope, planner: asPlanner });
        return;
      }
      const asExecutor = findVariant(state.executors);
      if (asExecutor !== undefined) {
        await chooseOrchestrator(member, { ...scope, executor: asExecutor });
        return;
      }
      notify(client.i18n.t(messages, "orchestrator.slashNoMatch"));
    },
  });

  return {
    useNotifications,
    notify,
    counts: () => counts,
    members: () => memberSnapshot,
    workspaceRunningSubagents: () => workspaceSubagents,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshContext: () => pollContext(true),
    /** Debounced fast sync triggered when a timeline `update_steps` call completes. */
    syncTasksSoon,
    /** Settings changed elsewhere (the console screen): redraw the Orchestrator pills. */
    setOrchestrator(state: OrchestratorState) {
      orchestrator = state;
      agents.forEach(renderOrchestratorPill);
    },
    stop() {
      lifetime.abort();
      removeVisibilityListener();
      clearTimeout(retry);
      clearTimeout(reconnect);
      clearTimeout(soon);
      clearTimeout(cooldownTimer);
      clearTimeout(tasksTimer);
      pendingTaskAgents.clear();
      confirmAfterSwitch.clear();
      readingTasks.clear();
      tasksConfirmedIdle.clear();
      clearInterval(contextTimer);
      clearInterval(orchestratorTimer);
      slashAccount();
      slashOrchestrator();
      accountPills.forEach((pill) => pill.remove());
      contextPills.forEach((pill) => pill.remove());
      subagentPills.forEach((pill) => pill.remove());
      tasksPills.forEach((pill) => pill.remove());
      orchestratorPills.forEach((pill) => pill.remove());
      accountPills.clear();
      contextPills.clear();
      subagentPills.clear();
      tasksPills.clear();
      orchestratorPills.clear();
      accountPillSigs.clear();
      accountPillFastKeys.clear();
      contextPillSigs.clear();
      subagentPillSigs.clear();
      tasksPillSigs.clear();
      orchestratorPillSigs.clear();
      subagentCounts.clear();
      scheduledSwitches.clear();
      lastPolledAt.clear();
      sessionGen.clear();
      agents.clear();
      listeners.clear();
      presenters.clear();
      contextStore.clear();
      tasksStore.clear();
      pendingNotice = undefined;
    },
  };
}

export type AgentObservation = ReturnType<typeof observeAgents>;
