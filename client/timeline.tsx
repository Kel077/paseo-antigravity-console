import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FallbackEvent } from "../shared/contracts";
import { percent, relative } from "./format";
import { displayLabel } from "./labels";
import { messages } from "./messages";
import { font, radius, space, tabular, tint } from "./theme";

/** One line in the agent's timeline: a retry, an account switch, or the end of the fallback chain. */
export function FallbackNote({ item, theme }: PluginTimelineItemProps<FallbackEvent>) {
  const { colors } = theme;
  const { t, locale } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const event = item.data;
  const from = displayLabel(event.from, t);
  const reason = t(`fallback.reason.${event.reason}`);
  const text =
    event.event === "switch"
      ? event.reason === "low-quota"
        ? t("fallback.preemptive", { from, to: displayLabel(event.to ?? "", t) })
        : t("fallback.switch", { from, to: displayLabel(event.to ?? "", t), reason })
      : event.event === "retry"
        ? t("fallback.retry", { from, attempt: event.attempt, retries: event.retries })
        : event.sessionFailure
          ? t("fallback.sessionStopped")
          : event.probeTimedOut
            ? t("fallback.probeTimedOut")
            : t("fallback.exhausted");
  const icon = event.event === "switch" ? "ArrowLeftRight" : event.event === "retry" ? "RotateCcw" : "CircleAlert";
  const tone = event.event === "exhausted" ? colors.statusWarning : colors.foregroundMuted;
  const detail = event.message.trim();
  const showDetail = detail.length > 0 && (event.event !== "switch" || event.reason !== "quota");
  const decision = event.decision;
  return (
    <View
      style={{
        flexDirection: "row",
        gap: space.sm,
        alignItems: "flex-start",
        paddingVertical: space.xs,
        paddingHorizontal: space.sm,
        borderRadius: 8,
        backgroundColor: event.event === "exhausted" ? tint(colors.statusWarning, 0.08) : "transparent",
      }}
    >
      <View style={{ paddingTop: 2 }}>
        <Icon name={icon} size={14} color={tone} />
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ ...font.small, color: colors.foreground }}>{text}</Text>
        {showDetail ? (
          <Text numberOfLines={2} selectable style={{ ...font.caption, color: colors.foregroundMuted }}>
            {detail}
          </Text>
        ) : null}
        {decision && decision.candidates.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setExpanded((prev) => !prev)}
              style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start" }}
            >
              <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
              <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
                {expanded ? t("routing.hideDecision") : t("routing.showDecision")}
              </Text>
            </Pressable>
            {expanded ? (
              <View
                style={{
                  padding: space.sm,
                  borderRadius: radius.sm,
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.border,
                  gap: 4,
                }}
              >
                <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
                  {t("routing.meta", {
                    pool: t(`cooldownPool.${decision.pool}`),
                    strategy: t(`routing.strategy.${decision.strategy}`),
                  })}
                </Text>
                {decision.candidates.map((candidate) => (
                  <View key={candidate.accountId} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        ...font.caption,
                        flex: 1,
                        fontWeight: candidate.accountId === decision.chosenId ? "600" : "400",
                        color: candidate.accountId === decision.chosenId ? colors.accent : colors.foreground,
                      }}
                    >
                      {displayLabel(candidate.label, t)}
                    </Text>
                    <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                      {candidate.score !== null ? percent(candidate.score, locale) : "—"}
                    </Text>
                    <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                      {t(`routing.reason.${candidate.reason}`)}
                      {candidate.checkedAt ? ` · ${relative(candidate.checkedAt, Date.now(), locale)}` : ""}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
