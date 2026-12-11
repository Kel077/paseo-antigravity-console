import {
  useAgent,
  useComposer,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AGENT_ID_METADATA_KEY,
  SYSTEM_ACCOUNT_ID,
  accountIdFromMetadata,
  isAntigravityProvider,
  pendingAccountIdFromMetadata,
  type AccountSummary,
} from "../../shared/contracts";
import { displayLabel, shortPlan } from "../labels";
import { messages } from "../messages";
import { accountSupportsModel, activeCooldownForModel, compactQuotaSummary, tightestQuotaPercent } from "../quota";
import { font, radius, space, tabular, tint } from "../theme";
import { Divider } from "../ui";
import { useAccounts } from "../useAccounts";
import { BottomPopover } from "./BottomPopover";
import { useObservation } from "./ObservationContext";
import { closePopover, usePopoverOpen } from "./popoverState";

const noopSubscribe = () => () => undefined;

export function AgentAccountItem({ theme, layout }: PluginComposerItemProps) {
  const { colors } = theme;
  const composer = useComposer();
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  const observation = useObservation();
  const rawAgentId = composer.agent.metadata[AGENT_ID_METADATA_KEY];
  const agentId = typeof rawAgentId === "string" && rawAgentId.length > 0 ? rawAgentId : null;
  const agentSnap = useAgent(agentId ?? "", (agent) => ({ status: agent.status, model: agent.model }));
  const scheduledLocal = useSyncExternalStore(
    observation ? observation.subscribe : noopSubscribe,
    () => (agentId && observation ? observation.scheduledSwitchFor(agentId) : null),
  );
  const popoverKey = agentId ? `account:${agentId}` : "account:none";
  const open = usePopoverOpen(popoverKey);
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setExpandedAccountId(null);
  }, [open]);

  if (composer.context !== "agent" || !isAntigravityProvider(composer.agent.provider) || !agentId) {
    return null;
  }
  if (!data || data.hiddenUi.account) {
    return null;
  }

  const list = data.accounts;
  const currentAccountId = accountIdFromMetadata(composer.agent.metadata);
  const scheduledTarget = pendingAccountIdFromMetadata(composer.agent.metadata) ?? scheduledLocal;
  const model = composer.agent.model ?? agentSnap?.model ?? null;
  const agentRunning = agentSnap?.status === "running" || agentSnap?.status === "initializing";

  const accountNameOf = (id: string) => {
    const found = list.find((account) => account.id === id);
    if (found) return displayLabel(found.label, t, found.kind);
    return id === SYSTEM_ACCOUNT_ID ? t("systemName") : id;
  };

  const current = list.find((account) => account.id === currentAccountId);
  const healthy = !current || (current.usable && current.status !== "signed-out");
  const baseLabel = accountNameOf(currentAccountId);
  const label =
    scheduledTarget && scheduledTarget !== currentAccountId
      ? `${baseLabel} → ${accountNameOf(scheduledTarget)}`
      : baseLabel;
  const buttonQuota = current && healthy ? tightestQuotaPercent(current, model, locale) : null;
  const fullQuota = current && healthy ? compactQuotaSummary(current, model, locale) : null;

  const labelCounts = new Map<string, number>();
  for (const account of list) {
    const display = displayLabel(account.label, t, account.kind).toLowerCase();
    labelCounts.set(display, (labelCounts.get(display) ?? 0) + 1);
  }

  const switchAccount = (account: AccountSummary, when: "now" | "after-turn") => {
    closePopover(popoverKey);
    void observation?.switchTo(agentId, account, when);
  };

  return (
    <BottomPopover
      popoverKey={popoverKey}
      theme={theme}
      layout={layout}
      preferredWidth={320}
      accessibilityLabel={healthy ? [t("pill"), label, fullQuota].filter(Boolean).join(", ") : t("pillSignedOut")}
      closeLabel={t("dialog.close")}
      trigger={() => (
        <>
          <Icon
            name={healthy ? "UserRound" : "UserX"}
            size={14}
            color={healthy ? colors.foregroundMuted : colors.statusDanger}
          />
          <Text
            numberOfLines={1}
            style={{
              ...font.small,
              color: healthy ? colors.foreground : colors.statusDanger,
              flexShrink: 1,
            }}
          >
            {label}
          </Text>
          {buttonQuota ? (
            <Text numberOfLines={1} style={{ ...font.small, ...tabular, color: colors.foregroundMuted }}>
              {buttonQuota}
            </Text>
          ) : null}
          <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
        </>
      )}
      header={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 10,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
          }}
        >
          <Icon
            name={healthy ? "UserRound" : "UserX"}
            size={16}
            color={healthy ? colors.foreground : colors.statusDanger}
          />
          <Text numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flex: 1 }}>
            {t(healthy ? "pill" : "pillSignedOut")}
          </Text>
        </View>
      }
      footer={
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            closePopover(popoverKey);
            observation?.openAccountsScreen();
          }}
          style={(state) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor:
              state.pressed || (state as { hovered?: boolean }).hovered
                ? tint(colors.foreground, 0.06)
                : tint(colors.foreground, 0.025),
          })}
        >
          <Icon name="Settings2" size={14} color={colors.foregroundMuted} />
          <Text style={{ ...font.small, fontWeight: "500", color: colors.foreground, flex: 1 }}>
            {t("manage")}
          </Text>
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>
      }
    >
      <View style={{ gap: 2 }}>
        {list.map((account) => {
          const selected = account.id === currentAccountId;
          const queuedHere = scheduledTarget === account.id;
          const unavailable = !account.usable || account.status === "signed-out";
          const disabled = (selected && !scheduledTarget) || unavailable;
          const display = displayLabel(account.label, t, account.kind);
          const duplicateName = (labelCounts.get(display.toLowerCase()) ?? 0) > 1;
          const disambiguator = duplicateName ? (account.email ?? account.id) : null;
          const planTag = shortPlan(account.plan, display);
          const quota = compactQuotaSummary(account, model, locale);
          const cooling = activeCooldownForModel(account, model);
          const supported = accountSupportsModel(account, model);
          const meta = [
            disambiguator,
            account.note,
            quota,
            supported === false ? t("modelUnsupported") : null,
            cooling ? t("coolingShort") : null,
            planTag,
          ]
            .filter(Boolean)
            .join(" · ");

          const iconName = selected
            ? "Check"
            : queuedHere
              ? "Clock"
              : unavailable
                ? "UserX"
                : supported === false || cooling
                  ? "TriangleAlert"
                  : "UserRound";

          const iconColor = selected
            ? colors.accent
            : queuedHere
              ? colors.statusWarning
              : unavailable
                ? colors.statusDanger
                : supported === false || cooling
                  ? colors.statusWarning
                  : colors.foregroundMuted;

          const showSubmenu = agentRunning && !selected && expandedAccountId === account.id;

          return (
            <View key={account.id} style={{ gap: 2 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled, selected }}
                disabled={disabled}
                onPress={() => {
                  if (agentRunning && !selected) {
                    setExpandedAccountId((prev) => (prev === account.id ? null : account.id));
                  } else {
                    switchAccount(account, "now");
                  }
                }}
                style={(state) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.sm,
                  borderRadius: radius.md,
                  opacity: disabled ? 0.45 : 1,
                  backgroundColor: selected
                    ? tint(colors.accent, 0.1)
                    : !disabled && (state.pressed || (state as { hovered?: boolean }).hovered)
                      ? tint(colors.foreground, 0.06)
                      : "transparent",
                })}
              >
                <Icon name={iconName} size={15} color={iconColor} />
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <Text
                    numberOfLines={1}
                    style={{
                      ...font.small,
                      fontWeight: selected ? "600" : "500",
                      color: colors.foreground,
                    }}
                  >
                    {display}
                  </Text>
                  {meta ? (
                    <Text
                      numberOfLines={2}
                      style={{
                        ...font.caption,
                        ...tabular,
                        color:
                          supported === false || cooling
                            ? colors.statusWarning
                            : colors.foregroundMuted,
                      }}
                    >
                      {meta}
                    </Text>
                  ) : null}
                </View>
                {agentRunning && !selected && !disabled ? (
                  <Icon
                    name={showSubmenu ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={colors.foregroundMuted}
                  />
                ) : null}
              </Pressable>

              {showSubmenu ? (
                <View
                  style={{
                    marginLeft: space.lg,
                    paddingLeft: space.sm,
                    borderLeftWidth: 2,
                    borderLeftColor: tint(colors.accent, 0.35),
                    gap: 2,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => switchAccount(account, "now")}
                    style={(state) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      paddingHorizontal: space.sm,
                      paddingVertical: 6,
                      borderRadius: radius.md,
                      backgroundColor:
                        state.pressed || (state as { hovered?: boolean }).hovered
                          ? tint(colors.foreground, 0.06)
                          : "transparent",
                    })}
                  >
                    <Icon name="Zap" size={14} color={colors.statusWarning} />
                    <Text style={{ ...font.caption, color: colors.foreground, flex: 1 }}>
                      {t("now")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => switchAccount(account, "after-turn")}
                    style={(state) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      paddingHorizontal: space.sm,
                      paddingVertical: 6,
                      borderRadius: radius.md,
                      backgroundColor:
                        state.pressed || (state as { hovered?: boolean }).hovered
                          ? tint(colors.foreground, 0.06)
                          : "transparent",
                    })}
                  >
                    <Icon name="Clock" size={14} color={colors.accent} />
                    <Text style={{ ...font.caption, color: colors.foreground, flex: 1 }}>
                      {t("after")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          );
        })}

        {scheduledTarget && scheduledTarget !== currentAccountId ? (
          <>
            <View style={{ marginVertical: space.xs }}>
              <Divider colors={colors} />
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                closePopover(popoverKey);
                void observation?.cancelScheduledSwitch(agentId);
              }}
              style={(state) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.sm,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                backgroundColor:
                  state.pressed || (state as { hovered?: boolean }).hovered
                    ? tint(colors.statusDanger, 0.1)
                    : "transparent",
              })}
            >
              <Icon name="X" size={15} color={colors.statusDanger} />
              <Text style={{ ...font.small, color: colors.statusDanger, flex: 1 }}>
                {t("cancelPendingSwitch", { label: accountNameOf(scheduledTarget) })}
              </Text>
            </Pressable>
          </>
        ) : null}
      </View>
    </BottomPopover>
  );
}
