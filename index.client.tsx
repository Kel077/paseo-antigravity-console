import {
  useTranslation,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginScreenParams,
  type PluginSidebarItemProps,
  type PluginSurfaceProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { Platform } from "react-native";
import { QueryObserver } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { AccountsScreen } from "./client/AccountsScreen";
import { observeAgents } from "./client/agents";
import { ARTIFACTS_PANEL_ID, artifactsAttachmentSource, createArtifactsView } from "./client/artifacts";
import { AgentContextItem } from "./client/bottom/ContextItem";
import { ObservationContext } from "./client/bottom/ObservationContext";
import { AgentSpeedItem } from "./client/bottom/SpeedItem";
import { startNativeCatalog, startMobileCatalog } from "./client/nativeCatalog";
import { CatalogSync, VisibleCatalog } from "./client/AccountModels";
import { ComposerAccount } from "./client/composer";
import { antigravityLogoSvg } from "./client/logo";
import { errorMessage, messages } from "./client/messages";
import { QuotaSidebarItem } from "./client/sidebar";
import { SUBAGENT_PANEL_ID, createSubagentViews } from "./client/subagents";
import { AskQuestionRow } from "./client/questions";
import { FallbackNote } from "./client/timeline";
import { CompactToolRow, LegacyUpdateStepsRow, UpdateStepsRow } from "./client/tools";
import { registerSubagentTransforms } from "./client/transform";
import { AccountsClientContext, registerAccountsClient } from "./client/useAccounts";
import {
  ASK_QUESTION_TIMELINE_KIND,
  COMPACT_TOOL_TIMELINE_KIND,
  FALLBACK_TIMELINE_KIND,
  SUBAGENT_LIST_TIMELINE_KIND,
  SUBAGENT_TIMELINE_KIND,
  UPDATE_STEPS_TIMELINE_KIND,
  askQuestionCardSchema,
  compactToolCardSchema,
  fallbackEventSchema,
  refreshAccountsRpc,
  subagentCardSchema,
  subagentCheckSchema,
  updateStepsCardSchema,
} from "./shared/contracts";

const settingsLogo = { svg: antigravityLogoSvg("settings") };
const commandLogo = { svg: antigravityLogoSvg("command") };

export default function contribute(client: PluginClientContext) {
  const unregisterAccountsClient = registerAccountsClient(client);
  const subagents = createSubagentViews(client);
  const artifacts = createArtifactsView(client);
  const observation = observeAgents(client, subagents.SubagentsPopover);
  const title = messages.message("title");

  function Screen(props: PluginSurfaceProps & { params?: PluginScreenParams }) {
    observation.useNotifications();
    return (
      <AccountsClientContext.Provider value={client}>
        <AccountsScreen {...props} observation={observation} />
      </AccountsClientContext.Provider>
    );
  }
  function Sidebar(props: PluginSidebarItemProps) {
    observation.useNotifications();
    return (
      <AccountsClientContext.Provider value={client}>
        <QuotaSidebarItem {...props} />
      </AccountsClientContext.Provider>
    );
  }
  function AccountComposerItem(props: PluginComposerItemProps) {
    observation.useNotifications();
    return (
      <AccountsClientContext.Provider value={client}>
        <ObservationContext.Provider value={observation}>
          <CatalogSync host={props.host.id} />
          <ComposerAccount {...props} />
        </ObservationContext.Provider>
      </AccountsClientContext.Provider>
    );
  }
  function ContextComposerItem(props: PluginComposerItemProps) {
    return (
      <AccountsClientContext.Provider value={client}>
        <ObservationContext.Provider value={observation}>
          <AgentContextItem {...props} />
        </ObservationContext.Provider>
      </AccountsClientContext.Provider>
    );
  }
  function SpeedComposerItem(props: PluginComposerItemProps) {
    return (
      <AccountsClientContext.Provider value={client}>
        <ObservationContext.Provider value={observation}>
          <AgentSpeedItem {...props} />
        </ObservationContext.Provider>
      </AccountsClientContext.Provider>
    );
  }
  function SubagentsWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useTranslation(messages);
    const byWorkspace = useSyncExternalStore(observation.subscribe, observation.workspaceRunningSubagents);
    const running = byWorkspace.get(workspaceId) ?? 0;
    if (!running) return null;
    return <WorkspaceRowBadge icon="Bot" tone="info" label={t("subagents.workspaceBadge", { count: running })} />;
  }
  function PendingQuestionsWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useTranslation(messages);
    const pendingByWs = useSyncExternalStore(observation.subscribe, observation.workspacePendingQuestions);
    const entry = pendingByWs.get(workspaceId);
    if (!entry) return null;
    return (
      <WorkspaceRowBadge
        icon="CircleHelp"
        tone="warning"
        label={t("questions.workspaceBadge", { count: entry.count })}
      />
    );
  }

  const mobile = Platform.OS === "ios" || Platform.OS === "android";
  function VisibleAgent({host, agentId}: {host: {id: string}; agentId: string}) {
    return (
      <AccountsClientContext.Provider value={client}>
        <VisibleCatalog host={host.id} agentId={agentId} />
      </AccountsClientContext.Provider>
    );
  }
  // The installed SDK types predate this optional visible-tab lifecycle.
  const mobileClient = client as PluginClientContext & {
    addComposerPillItem?: (item: {id: string; title: string; Component: typeof VisibleAgent}) => () => void;
  };
  const cleanup = [
    mobile ? startMobileCatalog(QueryObserver) : startNativeCatalog(),
    ...(mobile && mobileClient.addComposerPillItem
      ? [mobileClient.addComposerPillItem({id: "catalog-sync", title: "Antigravity", Component: VisibleAgent})]
      : []),
    client.addScreen({ id: "accounts", title, Component: Screen }),
    client.addSettingsScreen({ id: "accounts", title, icon: settingsLogo, Component: Screen }),
    client.addSidebarFooterItem({ id: "accounts", title, Component: Sidebar }),
    client.addWorkspaceRowBadgeItem({
      id: "running-subagents",
      title: messages.message("subagents.title"),
      icon: "Bot",
      Component: SubagentsWorkspaceBadge,
    }),
    client.addWorkspaceRowBadgeItem({
      id: "pending-questions",
      title: messages.message("questions.badgeTitle"),
      icon: "CircleHelp",
      Component: PendingQuestionsWorkspaceBadge,
    }),
    client.addCommandCenterItem({
      id: "accounts",
      title,
      icon: commandLogo,
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: "accounts" }),
    }),
    client.addCommandCenterItem({
      id: "refresh-quotas",
      title: messages.message("commandRefresh"),
      icon: "RefreshCw",
      context: "global",
      onSelect: async ({ rpc }) => {
        try {
          await rpc(refreshAccountsRpc, { async: true });
          observation.notify(client.i18n.t(messages, "commandRefreshed"));
        } catch (error) {
          observation.notify(errorMessage(error));
        }
      },
    }),
    client.addCommandCenterItem({
      id: "jump-pending-question",
      title: messages.message("questions.commandJump"),
      icon: "CircleHelp",
      context: "global",
      onSelect: async ({ composers }) => {
        const pending = observation.pendingQuestionAgents();
        const first = pending[0];
        if (!first) {
          observation.notify(client.i18n.t(messages, "questions.commandNone"));
          return;
        }
        const composer = composers({ agentId: first.agentId })[0];
        if (composer) {
          try {
            await composer.focus();
            return;
          } catch {
            // Fall through to toast notice.
          }
        }
        observation.notify(
          client.i18n.t(messages, "questions.commandFound", {
            title: first.title?.trim() || first.agentId.slice(0, 12),
            question: first.info.question,
          }),
        );
      },
    }),
    client.addCommandCenterItem({
      id: "open-artifacts",
      title: messages.message("artifacts.commandOpen"),
      icon: "FileStack",
      context: "agent",
      onSelect: ({ openPanel }) => openPanel(ARTIFACTS_PANEL_ID),
    }),
    client.addComposerItem({ id: "account", Component: AccountComposerItem }),
    client.addComposerItem({ id: "context", Component: ContextComposerItem }),
    client.addComposerItem({ id: "speed", Component: SpeedComposerItem }),
    client.addAttachmentSource(artifactsAttachmentSource),
    client.addTimelineRenderer({ kind: FALLBACK_TIMELINE_KIND, version: 1, schema: fallbackEventSchema, Component: FallbackNote }),
    client.addTimelineRenderer({ kind: SUBAGENT_TIMELINE_KIND, version: 1, schema: subagentCardSchema, Component: subagents.SubagentCardRow }),
    client.addTimelineRenderer({ kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, schema: subagentCheckSchema, Component: subagents.SubagentCheckRow }),
    client.addTimelineRenderer({ kind: ASK_QUESTION_TIMELINE_KIND, version: 1, schema: askQuestionCardSchema, Component: AskQuestionRow }),
    client.addTimelineRenderer({ kind: UPDATE_STEPS_TIMELINE_KIND, version: 1, schema: updateStepsCardSchema, Component: LegacyUpdateStepsRow }),
    client.addTimelineRenderer({ kind: UPDATE_STEPS_TIMELINE_KIND, version: 2, schema: updateStepsCardSchema, Component: UpdateStepsRow }),
    client.addTimelineRenderer({ kind: COMPACT_TOOL_TIMELINE_KIND, version: 1, schema: compactToolCardSchema, Component: CompactToolRow }),
    registerSubagentTransforms(client, { onStepsToolSeen: observation.syncTasksSoon }),
    client.addAgentPanel({
      id: SUBAGENT_PANEL_ID,
      title: messages.message("subagents.title"),
      icon: "Bot",
      Component: subagents.SubagentsPanel,
    }),
    client.addAgentPanel({
      id: ARTIFACTS_PANEL_ID,
      title: messages.message("artifacts.title"),
      icon: "FileStack",
      Component: artifacts.ArtifactsPanel,
    }),
  ];
  return () => {
    unregisterAccountsClient();
    observation.stop();
    cleanup.forEach((remove) => remove());
  };
}
