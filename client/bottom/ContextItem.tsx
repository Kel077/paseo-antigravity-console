import {
  useAgent,
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  AGENT_ID_METADATA_KEY,
  agentTelemetryRpc,
  isAntigravityProvider,
} from "../../shared/contracts";
import { resolveConsoleTheme } from "../consoleThemes";
import { contextStore } from "../context";
import { errorMessage, messages } from "../messages";
import { integer, percent, relative, tokens, upper } from "../format";
import { font, radius, space, tabular, tint, toneColor } from "../theme";
import { Badge, Bar, Callout } from "../ui";
import { useAccounts } from "../useAccounts";
import { BottomPopover } from "./BottomPopover";
import { useObservation } from "./ObservationContext";
import {
  contextCategoryKey,
  getContextStatus,
  normalizeContextBreakdown,
  resolveContextPopoverSnapshot,
} from "./contextLogic";
import { closePopover, usePopoverOpen } from "./popoverState";

export function AgentContextItem({ theme, layout }: PluginComposerItemProps) {
  const { colors } = theme;
  const composer = useComposer();
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  const observation = useObservation();
  const rawAgentId = composer.agent.metadata[AGENT_ID_METADATA_KEY];
  const agentId = typeof rawAgentId === "string" && rawAgentId.length > 0 ? rawAgentId : null;
  const agentModel = useAgent(agentId ?? "", (agent) => agent.model);
  useSyncExternalStore(contextStore.subscribe, contextStore.snapshot);
  const popoverKey = agentId ? `context:${agentId}` : "context:none";
  const open = usePopoverOpen(popoverKey);
  const fetchTelemetry = useRpc(agentTelemetryRpc);
  const telemetryQuery = useQuery({
    queryKey: ["antigravity-accounts", "telemetry", agentId],
    queryFn: () => (agentId ? fetchTelemetry({ agentId }) : Promise.resolve(null)),
    enabled: open && Boolean(agentId),
    refetchInterval: open ? 5000 : false,
  });
  const [now, setNow] = useState(Date.now);
  // The "Paseo injected" explanation shows as a floating card while hovered (desktop) or toggled (touch).
  const [hintHovered, setHintHovered] = useState(false);
  const [hintPinned, setHintPinned] = useState(false);

  useEffect(() => {
    if (!open) {
      setHintHovered(false);
      setHintPinned(false);
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [open]);

  if (composer.context !== "agent" || !isAntigravityProvider(composer.agent.provider) || !agentId) {
    return null;
  }
  const native = contextStore.isNative(agentId);
  const usage = contextStore.get(agentId);
  if (!data || data.hiddenUi.context || (native && data.hiddenUi.nativeContext) || !usage) {
    return null;
  }

  const telemetry = telemetryQuery.data ?? null;
  const snapshot = resolveContextPopoverSnapshot(usage, telemetry);
  const used = snapshot.used;
  const size = snapshot.size;
  const sizeSource = snapshot.sizeSource;

  const triggerStatus = getContextStatus(usage, locale);
  const detailStatus = getContextStatus(
    {
      used,
      size,
      sizeSource,
      compactedSinceLastCall: snapshot.compactedSinceLastCall,
    },
    locale,
  );
  const fraction = detailStatus.fraction;
  const tone = detailStatus.tone;
  const nearCompaction = detailStatus.nearCompaction;

  const triggerToneColor =
    triggerStatus.tone === "danger"
      ? colors.statusDanger
      : triggerStatus.tone === "warning"
        ? colors.statusWarning
        : null;

  const palette = resolveConsoleTheme("host", colors).seriesPalette;
  const categoryColors = [
    ...palette,
    colors.statusWarning,
    colors.statusDanger,
    tint(colors.foregroundMuted, 0.7),
  ];

  const categories = snapshot.breakdown
    ? normalizeContextBreakdown(snapshot.breakdown)
    : null;
  const hasPaseoInjected = Boolean(categories?.some((cat) => cat.isPaseoInjected));
  const showInjectedHint = hasPaseoInjected && (hintHovered || hintPinned);
  const categorySum = categories
    ? categories.reduce((acc, item) => acc + item.tokens, 0)
    : 0;
  const shareDenominator = used > 0 ? used : categorySum;
  const barDenominator =
    size && size > 0 ? Math.max(size, used) : shareDenominator;

  const compactionsCount = snapshot.compactionsCount;
  const lastAfterRequests = snapshot.lastAfterRequests;

  const modelTitle = snapshot.modelLabel ?? agentModel ?? composer.agent.model ?? null;

  const sourceHint =
    sizeSource === "limit"
      ? t("bottom.context.sourceLimit")
      : sizeSource === "agy"
        ? t("context.sourceAgy")
        : t("context.sourceModel");

  return (
    <BottomPopover
      popoverKey={popoverKey}
      theme={theme}
      layout={layout}
      preferredWidth={352}
      accessibilityLabel={t("bottom.context.title")}
      closeLabel={t("dialog.close")}
      triggerStyle={({ open: isOpen }) =>
        triggerStatus.nearCompaction
          ? {
              backgroundColor: tint(
                colors.statusDanger,
                isOpen ? 0.18 : 0.12,
              ),
            }
          : {}
      }
      trigger={() => (
        <>
          <Icon
            name="Gauge"
            size={14}
            color={triggerToneColor ?? colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{
              ...font.small,
              ...tabular,
              fontWeight: triggerStatus.nearCompaction ? "600" : "400",
              color: triggerToneColor ?? colors.foreground,
            }}
          >
            {triggerStatus.usedText}
          </Text>
          {triggerStatus.pctText ? (
            <Text
              numberOfLines={1}
              style={{
                ...font.small,
                ...tabular,
                fontWeight: triggerStatus.nearCompaction ? "600" : "400",
                color: triggerToneColor ?? colors.foregroundMuted,
              }}
            >
              {`· ${triggerStatus.pctText}`}
            </Text>
          ) : null}
          {triggerStatus.compacted ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: radius.sm,
                backgroundColor: tint(colors.accent, 0.14),
              }}
            >
              <Text
                style={{
                  fontSize: 10,
                  lineHeight: 14,
                  fontWeight: "600",
                  color: colors.accent,
                }}
              >
                {t("bottom.context.compactedTag")}
              </Text>
            </View>
          ) : null}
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
          <Text style={{ ...font.heading, color: colors.foreground }}>
            {t("bottom.context.title")}
          </Text>
          {modelTitle ? (
            <Text
              numberOfLines={1}
              style={{
                ...font.caption,
                color: colors.foregroundMuted,
                flex: 1,
              }}
            >
              {modelTitle}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          {fraction !== null ? (
            <Text
              style={{
                ...font.heading,
                ...tabular,
                color: toneColor(colors, tone),
              }}
            >
              {percent(fraction, locale)}
            </Text>
          ) : null}
        </View>
      }
      footer={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: tint(colors.foreground, 0.025),
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              ...font.caption,
              color: colors.foregroundMuted,
              flex: 1,
              minWidth: 0,
            }}
          >
            {snapshot.updatedAt
              ? `${t("bottom.context.footerNote")} · ${relative(snapshot.updatedAt, now, locale)}`
              : t("bottom.context.footerNote")}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={{ flexShrink: 0 }}
            onPress={() => {
              closePopover(popoverKey);
              observation?.openAccountsScreen(snapshot.conversationId);
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                ...font.caption,
                fontWeight: "600",
                color: colors.accent,
              }}
            >
              {t("bottom.conversationBill")}
            </Text>
          </Pressable>
        </View>
      }
      overlay={
        showInjectedHint ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 10,
              zIndex: 30,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: radius.md,
              paddingHorizontal: 10,
              paddingVertical: 8,
              shadowColor: "#000000",
              shadowOpacity: 0.14,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
              elevation: 6,
            }}
          >
            <Text style={{ ...font.caption, color: colors.foreground }}>
              {t("bottom.context.paseoInjectedBody")}
            </Text>
          </View>
        ) : null
      }
    >
      {nearCompaction && size !== null && fraction !== null ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="TriangleAlert"
          title={t("bottom.context.nearCompactionTitle")}
        >
          <Text style={{ ...font.caption, color: colors.foreground }}>
            {t("bottom.context.nearCompactionBody", {
              used: tokens(used),
              size: tokens(size),
              pct: percent(fraction, locale),
            })}
          </Text>
        </Callout>
      ) : null}

      {snapshot.compactedSinceLastCall ? (
        <Callout
          colors={colors}
          tone="accent"
          icon="Info"
          title={t("bottom.context.compactedNotice")}
        />
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
          {upper(
            sizeSource === "limit"
              ? t("bottom.context.usedOverLimit")
              : t("bottom.context.usedOverWindow"),
            locale,
          )}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text
            style={{
              fontSize: 28,
              lineHeight: 32,
              fontWeight: "600",
              ...tabular,
              color: colors.foreground,
            }}
          >
            {tokens(used)}
          </Text>
          {size !== null ? (
            <Text style={{ ...font.body, ...tabular, color: colors.foregroundMuted }}>
              {`/ ${tokens(size)}`}
            </Text>
          ) : null}
        </View>

        {categories && categories.length > 0 && barDenominator > 0 ? (
          <View
            style={{
              height: 8,
              borderRadius: 4,
              backgroundColor: tint(colors.foreground, 0.08),
              overflow: "hidden",
              flexDirection: "row",
              marginTop: 2,
            }}
          >
            {categories.map((cat, index) => (
              <View
                key={cat.id}
                style={{
                  width: `${(cat.tokens / barDenominator) * 100}%`,
                  height: "100%",
                  backgroundColor: categoryColors[index % categoryColors.length],
                }}
              />
            ))}
          </View>
        ) : fraction !== null ? (
          <View style={{ marginTop: 2 }}>
            <Bar colors={colors} fraction={fraction} tone={tone} height={8} />
          </View>
        ) : null}

        {size !== null || compactionsCount > 0 ? (
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
            {[
              size !== null ? sourceHint : null,
              compactionsCount > 0
                ? t("bottom.context.compactedSummary", { count: compactionsCount })
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
      </View>

      {telemetryQuery.error ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="CircleAlert"
          title={errorMessage(telemetryQuery.error)}
        />
      ) : null}

      {telemetryQuery.isLoading && !telemetry ? (
        <View style={{ paddingVertical: space.sm, alignItems: "center" }}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : null}

      {categories && categories.length > 0 ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
            {upper(t("bottom.context.categoriesTitle"), locale)}
          </Text>
          {categories.map((cat, index) => {
            const key = cat.key ?? contextCategoryKey(cat.rawLabel);
            const label = key ? t(`bottom.context.categories.${key}`) : cat.rawLabel;
            const share =
              shareDenominator > 0
                ? percent(cat.tokens / shareDenominator, locale)
                : "—";
            const dotColor = categoryColors[index % categoryColors.length];
            return (
              <View
                key={cat.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 2,
                    backgroundColor: dotColor,
                  }}
                />
                {cat.isPaseoInjected ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${label}: ${t("bottom.context.paseoInjectedBody")}`}
                    accessibilityState={{ expanded: showInjectedHint }}
                    onHoverIn={() => setHintHovered(true)}
                    onHoverOut={() => setHintHovered(false)}
                    onPress={() => setHintPinned((shown) => !shown)}
                    style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 }}
                  >
                    <Text style={{ ...font.small, color: colors.foreground, flexShrink: 1 }}>{label}</Text>
                    <Icon
                      name="Info"
                      size={12}
                      color={showInjectedHint ? colors.accent : colors.foregroundMuted}
                    />
                  </Pressable>
                ) : (
                  <Text style={{ ...font.small, color: colors.foreground, flex: 1, minWidth: 0 }}>
                    {label}
                  </Text>
                )}
                <Text
                  style={{
                    ...font.caption,
                    ...tabular,
                    color: colors.foregroundMuted,
                    flexShrink: 0,
                  }}
                >
                  {share}
                </Text>
                <Text
                  style={{
                    ...font.small,
                    ...tabular,
                    fontWeight: "500",
                    color: colors.foreground,
                    minWidth: 52,
                    flexShrink: 0,
                    textAlign: "right",
                  }}
                >
                  {tokens(cat.tokens)}
                </Text>
              </View>
            );
          })}

          {size !== null && size > used ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  backgroundColor: tint(colors.foreground, 0.08),
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              />
              <Text
                style={{ ...font.small, color: colors.foregroundMuted, flexShrink: 0 }}
              >
                {t("bottom.context.remaining")}
              </Text>
              <Text
                style={{
                  ...font.caption,
                  color: colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                  flexShrink: 1,
                  textAlign: "right",
                }}
              >
                {sizeSource === "limit"
                  ? t("bottom.context.toLimit")
                  : t("bottom.context.toWindow")}
              </Text>
              <Text
                style={{
                  ...font.small,
                  ...tabular,
                  fontWeight: "500",
                  color: colors.foreground,
                  minWidth: 52,
                  flexShrink: 0,
                  textAlign: "right",
                }}
              >
                {tokens(size - used)}
              </Text>
            </View>
          ) : null}
        </View>
      ) : snapshot.fallbackUsage ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.cached")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.cached, locale)}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.input")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.input, locale)}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.output")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.output, locale)}
            </Text>
          </View>
        </View>
      ) : null}

      {compactionsCount > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Text style={{ ...font.small, color: colors.foregroundMuted, flexShrink: 0 }}>
            {t("bottom.context.lastCompaction")}
          </Text>
          {lastAfterRequests !== null ? (
            <Text
              style={{
                ...font.caption,
                ...tabular,
                color: colors.foregroundMuted,
                flex: 1,
                minWidth: 0,
                flexShrink: 1,
                textAlign: "right",
              }}
            >
              {t("bottom.context.afterCalls", { count: lastAfterRequests })}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          <View style={{ flexShrink: 0 }}>
            <Badge
              colors={colors}
              tone="accent"
              label={t("bottom.context.compactedCountBadge", { count: compactionsCount })}
            />
          </View>
        </View>
      ) : null}

    </BottomPopover>
  );
}
