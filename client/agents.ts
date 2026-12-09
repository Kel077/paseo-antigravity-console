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
  cancelPendingSwitchRpc,
  contextUsageRpc,
  getOrchestratorRpc,
  isAntigravityProvider,
  isOrchestratorModel,
  isUnsupportedBackgroundFilterError,
  listAccountsRpc,
  pendingAccountIdFromMetadata,
  pendingQuestionsRpc,
  setOrchestratorRpc,
  subagentCountsRpc,
  switchAgentAccountRpc,
  type AccountsState,
  type AccountSummary,
  type ContextUsage,
  type ModelFamily,
  type OrchestratorState,
  type PendingQuestionInfo,
} from "../shared/contracts";
import { ContextPopover, contextStore } from "./context";
import { percent, tokens, usd } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { errorMessage, messages } from "./messages";
import { resolvePresets, shortModelLabel } from "./orchestrator";
import { accountSupportsModel, activeCooldownForModel, compactQuotaSummary } from "./quota";
import { TasksPopover, countSteps, tasksStore } from "./tools";
import { subscribeAccountRevisions } from "./useAccounts";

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

// Keep UUID precedence aligned with conversationIdFrom in server/context.ts.
function persistenceSessionKey(persistence: unknown): string | null {
  const record = persistence as Record<string, unknown> | null;
  if (!record || typeof record !== "object") return typeof persistence === "string" ? persistence.trim() || null : null;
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
  return strings.find(value => uuid.test(value)) ?? strings.map(value => value.trim()).find(Boolean) ?? null;
}

/** An empty icon that keeps menu labels aligned with the checked one. */
const BLANK_ICON = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M0 0h24v24H0z" fill="none"/></svg>',
};

type Counts = ReadonlyMap<string, number>;
type WorkspaceSubagents = ReadonlyMap<string, number>;
export interface WorkspacePendingQuestionSummary {
  count: number;
  firstAgentId: string;
  question: string;
}
type WorkspacePendingQuestions = ReadonlyMap<string, WorkspacePendingQuestionSummary>;
type Timer = ReturnType<typeof setTimeout>;

const CONTEXT_POLL_MS = 5000;
const IDLE_POLL_MS = 30_000;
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
  const contextPillSigs = new Map<string, string>();
  const subagentPillSigs = new Map<string, string>();
  const tasksPillSigs = new Map<string, string>();
  const orchestratorPillSigs = new Map<string, string>();
  const subagentCounts = new Map<string, { total: number; running: number }>();
  const pendingQuestionsByAgent = new Map<string, PendingQuestionInfo>();
  const scheduledSwitches = new Map<string, string>();
  const lastPolledAt = new Map<string, number>();
  const sessionGen = new Map<string, number>();
  const seenRecoveries = new Set<string>();
  const lastRecoveryToastByAccount = new Map<string, number>();
  let stopped = false;
  let seededRecoveries = false;
  let orchestrator: OrchestratorState | undefined;
  const nativeContext = new Set<string>();
  const listeners = new Set<() => void>();
  const presenters = new Map<symbol, ToastApi>();
  let pendingNotice: string | undefined;
  let counts: Counts | null = null;
  let memberSnapshot: readonly ObservedAgent[] = [];
  let workspaceSubagents: WorkspaceSubagents = new Map();
  let workspacePendingQuestions: WorkspacePendingQuestions = new Map();
  let accounts: AccountsState | undefined;
  let accountSignature = "";
  let modelCatalogSignature = "";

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
    const nextPending = new Map<string, WorkspacePendingQuestionSummary>();
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const running = subagentCounts.get(agent.id)?.running ?? 0;
      if (running > 0) next.set(agent.workspace, (next.get(agent.workspace) ?? 0) + running);
      // A running agent with an open question is waiting on Paseo's own question card, which the
      // host already flags; the badge is only for agy's chat fallback, where the turn has ended.
      const pendingQ = agent.running ? undefined : pendingQuestionsByAgent.get(agent.id);
      if (pendingQ) {
        const prev = nextPending.get(agent.workspace);
        if (prev) {
          prev.count += 1;
        } else {
          nextPending.set(agent.workspace, {
            count: 1,
            firstAgentId: agent.id,
            question: pendingQ.question,
          });
        }
      }
    }
    const subagentsChanged =
      workspaceSubagents.size !== next.size ||
      ![...next].every(([ws, n]) => workspaceSubagents.get(ws) === n);
    const questionsChanged =
      workspacePendingQuestions.size !== nextPending.size ||
      ![...nextPending].every(([ws, entry]) => {
        const cur = workspacePendingQuestions.get(ws);
        return cur?.count === entry.count && cur.firstAgentId === entry.firstAgentId && cur.question === entry.question;
      });
    if (!subagentsChanged && !questionsChanged) return;
    if (subagentsChanged) workspaceSubagents = next;
    if (questionsChanged) workspacePendingQuestions = nextPending;
    if (shouldEmit) emit();
  }

  async function switchTo(agentId: string, account: AccountSummary, when: "now" | "after-turn") {
    try {
      const result = await client.rpc(switchAgentAccountRpc, { agentId, accountId: account.id, when });
      if (result.result === "scheduled") scheduledSwitches.set(agentId, account.id);
      else scheduledSwitches.delete(agentId);
      const tracked = agents.get(agentId);
      if (tracked) renderAccountPill(tracked);
      notify(client.i18n.t(messages, result.result, { label: nameOf(result.accountLabel, account.kind) }));
    } catch (reason) {
      notify(errorMessage(reason));
    }
  }

  async function cancelScheduledSwitch(agentId: string) {
    try {
      const result = await client.rpc(cancelPendingSwitchRpc, { agentId });
      scheduledSwitches.delete(agentId);
      const tracked = agents.get(agentId);
      if (tracked) {
        tracked.pendingAccount = null;
        renderAccountPill(tracked);
      }
      if (result.cancelled) {
        notify(client.i18n.t(messages, "pendingSwitchCancelled"));
      }
    } catch (reason) {
      notify(errorMessage(reason));
    }
  }

  // ---- Account pill -------------------------------------------------------------------------

  function renderAccountPill(agent: ObservedAgent) {
    if (!agent.workspace) return;
    if (accounts?.hiddenPills?.account) {
      accountPills.get(agent.id)?.remove();
      accountPills.delete(agent.id);
      accountPillSigs.delete(agent.id);
      return;
    }
    const list = accounts?.accounts ?? [];
    const current = list.find((account) => account.id === agent.account);
    const healthy = !current || (current.usable && current.status !== "signed-out");
    const scheduledTarget = agent.pendingAccount ?? scheduledSwitches.get(agent.id);
    const scheduledAccount = scheduledTarget ? list.find((account) => account.id === scheduledTarget) : undefined;
    const labelCounts = new Map<string, number>();
    for (const account of list) {
      const display = nameOf(account.label, account.kind).toLowerCase();
      labelCounts.set(display, (labelCounts.get(display) ?? 0) + 1);
    }
    const choices: PluginButtonMenuEntry<PluginText>[] = list.map((account) => {
      const selected = account.id === agent.account;
      const queuedHere = scheduledTarget === account.id;
      const unavailable = !account.usable || account.status === "signed-out";
      const display = nameOf(account.label, account.kind);
      const duplicateName = (labelCounts.get(display.toLowerCase()) ?? 0) > 1;
      const disambiguator = duplicateName ? (account.email ?? account.id) : null;
      const planTag = shortPlan(account.plan, display);
      const quota = compactQuotaSummary(account, agent.model, client.i18n.locale);
      const cooling = activeCooldownForModel(account, agent.model);
      const supported = accountSupportsModel(account, agent.model);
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
    if (scheduledTarget && scheduledTarget !== agent.account) {
      choices.push({ kind: "separator", id: "pending-separator" });
      choices.push({
        kind: "item",
        id: "cancel-pending",
        title: messages.message("cancelPendingSwitch", {
          label: scheduledAccount ? nameOf(scheduledAccount.label, scheduledAccount.kind) : scheduledTarget,
        }),
        icon: "X",
        behavior: { kind: "action", onPress: () => cancelScheduledSwitch(agent.id) },
      });
    }
    if (choices.length) choices.push({ kind: "separator", id: "separator" });
    choices.push({
      kind: "item",
      id: "manage",
      title: messages.message("manage"),
      icon: "Settings2",
      behavior: { kind: "action", onPress: () => client.openScreen({ screenId: "accounts" }) },
    });
    const baseLabel = current ? nameOf(current.label, current.kind) : agent.account;
    const label =
      scheduledTarget && scheduledTarget !== agent.account
        ? `${baseLabel} → ${scheduledAccount ? nameOf(scheduledAccount.label, scheduledAccount.kind) : scheduledTarget}`
        : baseLabel;
    const choiceSig = choices
      .map((entry) =>
        entry.kind === "separator"
          ? "-"
          : `${entry.id}:${typeof entry.title === "string" ? entry.title : ""}:${typeof entry.icon === "string" ? entry.icon : ""}:${entry.disabled ? 1 : 0}`,
      )
      .join("|");
    const sig = `${agent.workspace}|${healthy ? 1 : 0}|${agent.running ? 1 : 0}|${scheduledTarget ?? ""}|${label}|${client.i18n.locale}|${choiceSig}`;
    const pill = accountPills.get(agent.id);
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
    if (!agent.workspace || label === null || accounts?.hiddenPills?.context) {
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

  function accountCatalogKnown(accountId: string, state: OrchestratorState): boolean {
    if (state.accountVariants?.[accountId]) return true;
    if (
      state.planners.some((family) => family.accounts.includes(accountId)) ||
      state.executors.some((family) => family.accounts.includes(accountId))
    ) {
      return true;
    }
    const summary = accounts?.accounts.find((entry) => entry.id === accountId);
    return Boolean(summary && summary.supportedModels !== null);
  }

  function effectiveOrchestrator(agent: ObservedAgent, state: OrchestratorState) {
    const override = agent.account !== SYSTEM_ACCOUNT_ID ? state.overrides[agent.account] : undefined;
    const savedPlanner: string | null = override && override.planner !== undefined ? override.planner : state.planner;
    const savedExecutor: string | null = override && override.executor !== undefined ? override.executor : state.executor;
    const catalogKnown = accountCatalogKnown(agent.account, state);
    const exactVariants = state.accountVariants?.[agent.account];
    const supportsLabel = (label: string | null, families: readonly ModelFamily[]) => {
      if (!label) return false;
      if (!catalogKnown) return true;
      if (exactVariants) return exactVariants.includes(label);
      const family = families.find((entry) => entry.variants.some((variant) => variant.label === label));
      return Boolean(family?.accounts.includes(agent.account));
    };
    return {
      isOverride: Boolean(override),
      catalogKnown,
      exactVariants,
      savedPlanner,
      savedExecutor,
      effectivePlanner: supportsLabel(savedPlanner, state.planners) ? savedPlanner : null,
      effectiveExecutor: supportsLabel(savedExecutor, state.executors) ? savedExecutor : null,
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
    catalogKnown: boolean,
    exactVariants: readonly string[] | undefined,
    overrideAccountId?: string,
  ): PluginButtonMenuEntry<PluginText>[] {
    const scope = overrideAccountId ? { accountId: overrideAccountId } : {};
    const entries: PluginButtonMenuEntry<PluginText>[] = families.map((family) => {
      const choose = (label: string) => ({
        kind: "action" as const,
        onPress: () => chooseOrchestrator(agent, { ...scope, [role]: label }),
      });
      const chosen = family.variants.some((variant) => variant.label === saved);
      const allowedVariants = exactVariants
        ? family.variants.filter((variant) => exactVariants.includes(variant.label))
        : family.variants;
      const missing = catalogKnown && (!family.accounts.includes(agent.account) || allowedVariants.length === 0);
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
          items: (allowedVariants.length ? allowedVariants : family.variants).map((variant) => ({
            kind: "item" as const,
            id: variant.id,
            title: variant.effort || variant.label,
            icon: variant.label === saved ? "Check" : BLANK_ICON,
            disabled: Boolean(exactVariants && !exactVariants.includes(variant.label)),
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
    const { isOverride, catalogKnown, exactVariants, savedPlanner, savedExecutor, effectivePlanner, effectiveExecutor } =
      effectiveOrchestrator(agent, state);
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
        .map(
          (f) =>
            `${f.id}:${!catalogKnown || f.accounts.includes(agent.account) ? 1 : 0}:${f.variants.map((v) => v.id).join(",")}`,
        )
        .join(";");
    const sig = `${agent.workspace}|${agent.account}|${catalogKnown ? 1 : 0}|${exactVariants?.join(",") ?? ""}|${isOverride ? 1 : 0}|${savedPlanner ?? ""}|${savedExecutor ?? ""}|${effectivePlanner ?? ""}|${effectiveExecutor ?? ""}|${client.i18n.locale}|${familiesSig(state.planners)}|${familiesSig(state.executors)}`;
    const pill = orchestratorPills.get(agent.id);
    if (pill && orchestratorPillSigs.get(agent.id) === sig) return;
    orchestratorPillSigs.set(agent.id, sig);

    const menuItems: PluginButtonMenuEntry<PluginText>[] = [
      {
        kind: "item",
        id: "planner",
        title: messages.message("orchestrator.planner"),
        icon: "Sparkles",
        behavior: {
          kind: "menu",
          items: roleMenu(agent, "planner", state.planners, savedPlanner, catalogKnown, exactVariants, overrideAccountId),
        },
      },
      {
        kind: "item",
        id: "executor",
        title: messages.message("orchestrator.executor"),
        icon: "Cpu",
        behavior: {
          kind: "menu",
          items: roleMenu(agent, "executor", state.executors, savedExecutor, catalogKnown, exactVariants, overrideAccountId),
        },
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

  async function readOrchestrator(refresh = false, background = false) {
    try {
      orchestrator = await client.rpc(getOrchestratorRpc, { refresh, background });
      agents.forEach(renderOrchestratorPill);
    } catch (error) {
      if (!lifetime.signal.aborted) console.warn("[antigravity-accounts] orchestrator settings unavailable", error);
    }
  }
  void readOrchestrator(false, true);
  const orchestratorTimer = setInterval(() => void readOrchestrator(false, true), 10 * 60_000);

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
          }
        }
        if (pendingTaskAgents.delete(id)) retry.push(id);
      }
      if (retry.length) void refreshTasks(retry);
    }
  }

  let tasksTimer: Timer | undefined;
  function syncTasksSoon() {
    if (tasksTimer !== undefined || lifetime.signal.aborted) return;
    tasksTimer = setTimeout(() => {
      tasksTimer = undefined;
      // Only fan out to active running agents first so an update_steps call doesn't re-read every idle agent.
      const runningIds = [...agents.values()]
        .filter((agent) => agent.workspace && agent.running)
        .map((agent) => agent.id);
      const targets =
        runningIds.length > 0
          ? runningIds
          : [...agents.values()].filter((agent) => agent.workspace).map((agent) => agent.id);
      if (targets.length > 0) void refreshTasks(targets);
    }, 400);
  }

  let polling = false;
  async function pollContext(forceAll = false) {
    const now = Date.now();
    const due: string[] = [];
    for (const agent of agents.values()) {
      if (!agent.workspace) continue;
      const prev = lastPolledAt.get(agent.id) ?? 0;
      const hasRunningSubagents = (subagentCounts.get(agent.id)?.running ?? 0) > 0;
      const hasPendingQuestion = pendingQuestionsByAgent.has(agent.id);
      if (forceAll || agent.running || hasRunningSubagents || hasPendingQuestion || prev === 0 || now - prev >= IDLE_POLL_MS) {
        due.push(agent.id);
      }
    }
    if (polling || lifetime.signal.aborted || due.length === 0) return;
    void refreshTasks(due);
    polling = true;
    try {
      for (const batch of chunk(due, POLL_BATCH_SIZE)) {
        if (lifetime.signal.aborted) break;
        const startGen = new Map(batch.map(id => [id, sessionGen.get(id) ?? 0]));
        const [contextRes, subagentRes, pendingRes] = await Promise.all([
          client.rpc(contextUsageRpc, { agentIds: batch }),
          client.rpc(subagentCountsRpc, { agentIds: batch }).catch(() => null),
          client.rpc(pendingQuestionsRpc, { agentIds: batch }).catch(() => null),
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
          if (pendingRes) {
            const pendingInfo = pendingRes.pending[id];
            if (pendingInfo) pendingQuestionsByAgent.set(id, pendingInfo);
            else pendingQuestionsByAgent.delete(id);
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
    soon = setTimeout(() => void pollContext(), 800);
  }
  const contextTimer = setInterval(() => void pollContext(), CONTEXT_POLL_MS);

  // ---- Accounts -----------------------------------------------------------------------------

  let cooldownTimer: Timer | undefined;
  function scheduleCooldownRefresh() {
    clearTimeout(cooldownTimer);
    if (lifetime.signal.aborted || !accounts) return;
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
      if (lifetime.signal.aborted) return;
      agents.forEach(renderAccountPill);
      scheduleCooldownRefresh();
    }, waitMs);
  }

  function applyAccounts(next: AccountsState) {
    if (lifetime.signal.aborted || (accounts && accounts.revision > next.revision)) return;
    const prevHidden = accounts?.hiddenPills;
    accounts = next;
    if (prevHidden?.account !== next.hiddenPills?.account || prevHidden?.context !== next.hiddenPills?.context) {
      agents.forEach((agent) => {
        renderAccountPill(agent);
        renderContextPill(agent);
      });
    }
    for (const [agentId, targetId] of scheduledSwitches.entries()) {
      const target = next.accounts.find((entry) => entry.id === targetId);
      if (!target || !target.usable || target.status === "signed-out") scheduledSwitches.delete(agentId);
    }
    const recoveries = next.recentRecoveries ?? [];
    if (!seededRecoveries) {
      seededRecoveries = true;
      for (const item of recoveries) seenRecoveries.add(`${item.accountId}:${item.pool}:${item.recoveredAt}`);
    } else {
      for (const item of recoveries) {
        const key = `${item.accountId}:${item.pool}:${item.recoveredAt}`;
        if (seenRecoveries.has(key)) continue;
        seenRecoveries.add(key);
        // Deduplicate paired Gemini/Argon group recoveries on the same account within 60 seconds
        // without suppressing an independent pool recovery (e.g. Claude/GPT).
        const nowMs = Date.now();
        const dedupeKey = `${item.accountId}:${item.pool === "argon" ? "gemini" : item.pool}`;
        const prevToast = lastRecoveryToastByAccount.get(dedupeKey) ?? 0;
        if (nowMs - prevToast < 60_000) continue;
        lastRecoveryToastByAccount.set(dedupeKey, nowMs);
        const account = next.accounts.find((entry) => entry.id === item.accountId);
        notify(
          client.i18n.t(messages, "quotaRecovered", {
            label: nameOf(item.label, account?.kind),
            pool: client.i18n.t(messages, `cooldownPool.${item.pool}`),
          }),
        );
      }
    }
    agents.forEach(renderAccountPill);
    agents.forEach(renderOrchestratorPill);
    scheduleCooldownRefresh();
    // Refresh Orchestrator model lists whenever account membership, sign-in state, or overrides change.
    const nextSignature = next.accounts
      .map((a) => `${a.id}:${a.status}:${a.email ?? ""}:${JSON.stringify(a.orchestratorOverride)}`)
      .join("|");
    const nextModelCatalogSig = next.accounts
      .map((a) => `${a.id}:${a.supportedModels ? a.supportedModels.length : "null"}`)
      .join("|");
    if (accountSignature && nextSignature !== accountSignature) {
      void readOrchestrator(true, true);
    } else if (modelCatalogSignature && nextModelCatalogSig !== modelCatalogSignature) {
      void readOrchestrator(false, true);
    }
    accountSignature = nextSignature;
    modelCatalogSignature = nextModelCatalogSig;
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

  const stopAccountWatch = subscribeAccountRevisions(client, (revision) => {
    if (lifetime.signal.aborted) return;
    if (revision > (accounts?.revision ?? -1)) void readAccounts();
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
      [...nextCounts].every(([accountId, count]) => counts!.get(accountId) === count);
    if (!sameCounts) counts = nextCounts;
    memberSnapshot = nextMembers;
    publishWorkspaceSubagents(false);
    emit();
  }

  function remove(id: string): boolean {
    const had = agents.delete(id);
    if (had) sessionGen.set(id, (sessionGen.get(id) ?? 0) + 1);
    confirmAfterSwitch.delete(id);
    pendingTaskAgents.delete(id);
    accountPills.get(id)?.remove();
    accountPills.delete(id);
    accountPillSigs.delete(id);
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
    pendingQuestionsByAgent.delete(id);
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
    if ((old && old.account !== member.account) || (old?.pendingAccount && !member.pendingAccount)) {
      scheduledSwitches.delete(row.id);
    }
    const sessionChanged = old !== undefined && old.sessionKey !== member.sessionKey;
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
    if (old && old.workspace !== member.workspace) remove(row.id);
    agents.set(row.id, member);
    if (sessionChanged) {
      sessionGen.set(row.id, (sessionGen.get(row.id) ?? 0) + 1);
      confirmAfterSwitch.add(row.id);
      tasksStore.delete(row.id);
    }
    renderTasksPill(member);
    if (sessionChanged) void refreshTasks([row.id]);
    renderAccountPill(member);
    renderContextPill(member);
    renderSubagentPill(member);
    renderOrchestratorPill(member);
    return true;
  }

  let reconnect: Timer | undefined;
  let observeDelayMs = 2000;
  let activeUnsubscribe: (() => void) | null = null;
  let activeRelease: (() => Promise<void>) | null = null;

  function scheduleObserveReconnect() {
    if (lifetime.signal.aborted || reconnect !== undefined) return;
    const delay = observeDelayMs;
    observeDelayMs = Math.min(15_000, Math.round(observeDelayMs * 1.8));
    reconnect = setTimeout(() => {
      reconnect = undefined;
      void observe();
    }, delay);
  }

  function detachAgentSubscription() {
    const unsub = activeUnsubscribe;
    const release = activeRelease;
    activeUnsubscribe = null;
    activeRelease = null;
    unsub?.();
    if (release) void release().catch(() => undefined);
  }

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
    detachAgentSubscription();
    try {
      const { subscription, includeBackground } = await subscribeToAgents();
      if (lifetime.signal.aborted) {
        void subscription.release().catch(() => undefined);
        return;
      }
      observeDelayMs = 2000;
      let snapshotGen = 0;
      let paging: { gen: number; touched: Set<string>; removed: Set<string> } | null = null;
      const release = () => subscription.release();
      activeRelease = release;
      activeUnsubscribe = subscription.subscribe({
        async snapshot({ entries, pageInfo }) {
          if (lifetime.signal.aborted || activeRelease !== release) return;
          observeDelayMs = 2000;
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
          const current = () => snapshotGen === activePaging.gen && !lifetime.signal.aborted && activeRelease === release;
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
          if (lifetime.signal.aborted || activeRelease !== release || message.type !== "agent_update") return;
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
        error(error) {
          if (lifetime.signal.aborted || activeRelease !== release) return;
          console.warn("[antigravity-accounts] agent subscription dropped; reconnecting", error);
          detachAgentSubscription();
          scheduleObserveReconnect();
        },
      });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      console.warn("[antigravity-accounts] agent observation unavailable", error);
      scheduleObserveReconnect();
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
      const state = await client.rpc(getOrchestratorRpc, { accountId: member.account });
      orchestrator = state;
      agents.forEach(renderOrchestratorPill);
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
    workspacePendingQuestions: () => workspacePendingQuestions,
    pendingQuestionAgents: () =>
      [...pendingQuestionsByAgent.entries()]
        .map(([agentId, info]) => {
          const agent = agents.get(agentId);
          return agent && !agent.running
            ? { agentId, workspaceId: agent.workspace, title: agent.title, info }
            : null;
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    activeConversationIds: () =>
      [...new Set([...agents.values()].map((agent) => agent.sessionKey).filter((id): id is string => Boolean(id)))],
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
      if (stopped) return;
      stopped = true;
      lifetime.abort();
      stopAccountWatch();
      detachAgentSubscription();
      clearTimeout(retry);
      clearTimeout(reconnect);
      clearTimeout(soon);
      clearTimeout(cooldownTimer);
      clearTimeout(tasksTimer);
      pendingTaskAgents.clear();
      confirmAfterSwitch.clear();
      readingTasks.clear();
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
      contextPillSigs.clear();
      subagentPillSigs.clear();
      tasksPillSigs.clear();
      orchestratorPillSigs.clear();
      subagentCounts.clear();
      pendingQuestionsByAgent.clear();
      scheduledSwitches.clear();
      lastPolledAt.clear();
      sessionGen.clear();
      seenRecoveries.clear();
      lastRecoveryToastByAccount.clear();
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
