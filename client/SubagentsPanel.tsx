import {
  useAgent,
  useRpc,
  useTranslation,
  type PluginAgentPanelProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  isAntigravityProvider,
  subagentArtifactRpc,
  subagentDetailRpc,
  type SubagentArtifactInfo,
  type SubagentSummary,
  type TranscriptEntry,
} from "../shared/contracts";
import type { ModelRates } from "../shared/pricing";
import { clockTime, tokens, upper, usd } from "./format";
import { errorMessage, messages } from "./messages";
import { usePricing } from "./pricingModel";
import {
  EMPTY_OVERRIDES,
  STATE_ICON,
  STATE_TONE,
  activityLine,
  estimateSubagentCost,
  metaLine,
  since,
  takeRequestedSubagent,
  useSubagents,
  type SubagentTranslate,
} from "./subagents";
import { font, mono, radius, space, tabular, tint, toneColor, type Colors } from "./theme";
import { Badge } from "./ui";
import { isPageVisible } from "./web";

type ListFilter = "all" | "running" | "failed";
type ActivityFilter = "all" | "tools" | "errors";

const EMPTY_SUBAGENTS: readonly SubagentSummary[] = [];
const EMPTY_ENTRIES: readonly TranscriptEntry[] = [];
const EMPTY_ARTIFACTS: readonly SubagentArtifactInfo[] = [];

function toolIcon(name: string): string {
  if (/command|terminal|shell/.test(name)) return "SquareTerminal";
  if (/edit|write|replace|create/.test(name)) return "FilePen";
  if (/read|view/.test(name)) return "FileText";
  if (/grep|find|search_(code|files)/.test(name)) return "Search";
  if (/web|url|browser|fetch|search/.test(name)) return "Globe";
  if (name === "send_message") return "Send";
  if (/subagent/.test(name)) return "Bot";
  if (/list_dir|directory/.test(name)) return "FolderOpen";
  return "Wrench";
}

function clock(at: string | null, locale: string): string {
  if (!at) return "";
  return clockTime(at, locale, true);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function transcriptToMarkdown(summary: SubagentSummary, entries: readonly TranscriptEntry[], report: string | null): string {
  const lines: string[] = [
    `# ${summary.role ?? summary.type ?? summary.id}`,
    "",
    `- **ID**: \`${summary.id}\``,
    `- **State**: ${summary.state}`,
    summary.model ? `- **Model**: ${summary.model}` : "",
    `- **Tokens**: ${summary.inputTokens} input / ${summary.cachedTokens} cached / ${summary.outputTokens} output`,
    "",
  ].filter(Boolean);
  if (report) {
    lines.push("## Report", "", report, "");
  }
  lines.push("## Transcript", "");
  for (const entry of entries) {
    const stamp = entry.at ? `[${entry.at}] ` : "";
    lines.push(`### ${stamp}Step ${entry.index} (${entry.kind})`);
    if (entry.text) lines.push("", entry.text);
    for (const tool of entry.tools) {
      lines.push(`- \`${tool.name}\` ${tool.summary}${tool.failed ? " (FAILED)" : ""}`);
      if (tool.output) lines.push("```", tool.output, "```");
    }
    lines.push("");
  }
  return lines.join("\n");
}

function FilterChip({
  colors,
  label,
  active,
  onPress,
}: {
  colors: Colors;
  label: string;
  active: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        paddingHorizontal: space.sm,
        height: 24,
        borderRadius: radius.pill,
        justifyContent: "center",
        backgroundColor: active ? tint(colors.accent, 0.16) : tint(colors.foreground, 0.06),
      }}
    >
      <Text style={{ ...font.caption, fontWeight: "500", color: active ? colors.accent : colors.foregroundMuted }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function SubagentsPanel({
  theme,
  layout,
  params,
  revision,
  client,
}: PluginAgentPanelProps & { client: PluginClientContext }) {
  const { colors } = theme;
  const { t, locale } = useTranslation(messages);
  const agentId = params.agentId;
  const agentInfo = useAgent(
    agentId,
    (snapshot) => `${snapshot.provider}|${snapshot.status === "running" || snapshot.status === "initializing" ? "1" : "0"}`,
  );
  const [agentProvider = "", agentBusy = "0"] = (agentInfo ?? "").split("|");
  const antigravity = isAntigravityProvider(agentProvider);
  const query = useSubagents(agentId, antigravity, agentBusy === "1");
  const list = query.data?.subagents ?? EMPTY_SUBAGENTS;
  const pricing = usePricing(antigravity && list.length > 0);
  const overrides = pricing.data?.overrides ?? EMPTY_OVERRIDES;
  const byId = useMemo(() => new Map(list.map((entry) => [entry.id, entry])), [list]);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<ListFilter>("all");
  const [search, setSearch] = useState("");

  function insertIntoComposer(targetAgentId: string, text: string): boolean {
    const composers = client.composers({ agentId: targetAgentId });
    const composer = composers[0];
    if (!composer) return false;
    composer.insertText(text);
    void composer.focus().catch(() => undefined);
    return true;
  }

  useEffect(() => {
    const wanted = takeRequestedSubagent(agentId);
    setSelected(wanted ?? null);
    setFilter("all");
    setSearch("");
  }, [agentId, revision]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter((subagent) => {
      if (filter === "running" && subagent.state !== "running") return false;
      if (filter === "failed" && subagent.state !== "failed") return false;
      if (!q) return true;
      return (
        (subagent.role ?? "").toLowerCase().includes(q) ||
        (subagent.type ?? "").toLowerCase().includes(q) ||
        subagent.task.toLowerCase().includes(q)
      );
    });
  }, [list, filter, search]);

  const current =
    filtered.find((subagent) => subagent.id === selected) ??
    list.find((subagent) => subagent.id === selected) ??
    (layout.compact ? undefined : filtered[0] ?? list[0]);
  const running = list.filter((subagent) => subagent.state === "running").length;
  const failedCount = list.filter((subagent) => subagent.state === "failed").length;

  if (!antigravity) return <Empty colors={colors} icon="Bot" text={t("subagents.notAntigravity")} />;
  if (query.isLoading) return <Empty colors={colors} icon="LoaderCircle" text="" />;
  if (!list.length) return <Empty colors={colors} icon="Bot" text={t("subagents.empty")} />;

  const header = (
    <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, paddingHorizontal: space.xs }}>
        <Text style={{ ...font.heading, color: colors.foreground }}>{t("subagents.title")}</Text>
        <Text style={{ ...font.small, ...tabular, color: colors.foregroundMuted }}>
          {running ? t("subagents.summary", { total: list.length, running }) : t("subagents.summaryIdle", { total: list.length })}
        </Text>
      </View>
      {list.length > 1 ? (
        <>
          <View style={{ flexDirection: "row", gap: space.xs, flexWrap: "wrap" }}>
            <FilterChip colors={colors} label={t("subagents.filter.all")} active={filter === "all"} onPress={() => setFilter("all")} />
            {running > 0 || filter === "running" ? (
              <FilterChip
                colors={colors}
                label={`${t("subagents.filter.running")} (${running})`}
                active={filter === "running"}
                onPress={() => setFilter("running")}
              />
            ) : null}
            {failedCount > 0 || filter === "failed" ? (
              <FilterChip
                colors={colors}
                label={`${t("subagents.filter.failed")} (${failedCount})`}
                active={filter === "failed"}
                onPress={() => setFilter("failed")}
              />
            ) : null}
          </View>
          <TextInput
            accessibilityLabel={t("subagents.searchPlaceholder")}
            value={search}
            onChangeText={setSearch}
            placeholder={t("subagents.searchPlaceholder")}
            placeholderTextColor={tint(colors.foregroundMuted, 0.7)}
            style={{
              ...font.caption,
              color: colors.foreground,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: radius.md,
              paddingHorizontal: space.sm + 2,
              paddingVertical: space.xs + 2,
            }}
          />
        </>
      ) : null}
    </View>
  );

  const rows = (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: space.sm, paddingBottom: space.lg, gap: 2 }}>
      {filtered.length === 0 ? (
        <View style={{ padding: space.lg, alignItems: "center" }}>
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("subagents.noMatches")}</Text>
        </View>
      ) : (
        filtered.map((subagent) => (
          <ListRow
            key={subagent.id}
            colors={colors}
            subagent={subagent}
            parent={byId.get(subagent.parentId)}
            active={!layout.compact && current?.id === subagent.id}
            onSelect={setSelected}
            t={t}
            locale={locale}
            overrides={overrides}
          />
        ))
      )}
    </ScrollView>
  );

  if (layout.compact) {
    if (current) {
      return (
        <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setSelected(null)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.sm }}
          >
            <Icon name="ChevronLeft" size={16} color={colors.accent} />
            <Text style={{ ...font.small, color: colors.accent }}>{t("subagents.back")}</Text>
          </Pressable>
          <Detail
            key={current.id}
            colors={colors}
            agentId={agentId}
            summary={current}
            compact
            onInsertReport={(text) => insertIntoComposer(agentId, text)}
          />
        </View>
      );
    }
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {header}
        {rows}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.surface0 }}>
      <View style={{ width: 300, borderRightWidth: 1, borderRightColor: colors.border }}>
        {header}
        {rows}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        {current ? (
          <Detail
            key={current.id}
            colors={colors}
            agentId={agentId}
            summary={current}
            compact={false}
            onInsertReport={(text) => insertIntoComposer(agentId, text)}
          />
        ) : (
          <Empty colors={colors} icon="MousePointerClick" text={t("subagents.pick")} />
        )}
      </View>
    </View>
  );
}

function Empty({ colors, icon, text }: { colors: Colors; icon: string; text: string }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, backgroundColor: colors.surface0 }}>
      <Icon name={icon} size={22} color={colors.foregroundMuted} />
      {text ? <Text style={{ ...font.small, color: colors.foregroundMuted }}>{text}</Text> : null}
    </View>
  );
}

const ListRow = memo(function ListRow({
  colors,
  subagent,
  parent,
  active,
  onSelect,
  t,
  locale,
  overrides,
}: {
  colors: Colors;
  subagent: SubagentSummary;
  parent: SubagentSummary | undefined;
  active: boolean;
  onSelect(id: string): void;
  t: SubagentTranslate;
  locale: string;
  overrides: Readonly<Record<string, ModelRates>>;
}) {
  const color = toneColor(colors, STATE_TONE[subagent.state]);
  const activity = activityLine(subagent, t);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={() => onSelect(subagent.id)}
      style={(pressState) => ({
        flexDirection: "row",
        gap: space.sm,
        paddingVertical: space.sm,
        paddingRight: space.sm,
        paddingLeft: space.sm + (subagent.depth - 1) * space.lg,
        borderRadius: radius.md,
        backgroundColor: active
          ? tint(colors.accent, 0.1)
          : (pressState as { hovered?: boolean }).hovered || pressState.pressed
            ? tint(colors.foreground, 0.05)
            : "transparent",
      })}
    >
      <View style={{ paddingTop: 3 }}>
        <Icon name={STATE_ICON[subagent.state]} size={14} color={color} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
            {subagent.role ?? subagent.type ?? subagent.id.slice(0, 8)}
          </Text>
          {subagent.type && subagent.role ? (
            <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
              {subagent.type}
            </Text>
          ) : null}
        </View>
        {parent ? (
          <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
            {t("subagents.nested", { role: parent.role ?? parent.type ?? parent.id.slice(0, 8) })}
          </Text>
        ) : null}
        {activity ? (
          <Text
            numberOfLines={1}
            style={{
              ...font.caption,
              color: colors.foregroundMuted,
              ...(subagent.state === "running" && subagent.phase === "thinking" ? { fontStyle: "italic" as const } : { fontFamily: mono }),
            }}
          >
            {activity}
          </Text>
        ) : null}
        <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
          {metaLine(subagent, t, locale, overrides)}
        </Text>
      </View>
    </Pressable>
  );
});

function ArtifactPreview({
  colors,
  agentId,
  subagentId,
  artifact,
  t,
}: {
  colors: Colors;
  agentId: string;
  subagentId: string;
  artifact: SubagentArtifactInfo;
  t: SubagentTranslate;
}) {
  const readArtifact = useRpc(subagentArtifactRpc);
  const query = useQuery({
    queryKey: ["antigravity-accounts", "subagent-artifact", agentId, subagentId, artifact.path],
    queryFn: () => readArtifact({ agentId, subagentId, path: artifact.path }),
    staleTime: 10_000,
  });

  if (query.isLoading) {
    return <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("subagents.artifactLoading")}</Text>;
  }
  if (query.error) {
    return <Text style={{ ...font.caption, color: colors.statusDanger }}>{errorMessage(query.error)}</Text>;
  }
  const data = query.data;
  if (!data) return null;
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: radius.md,
        backgroundColor: colors.surface1,
        padding: space.md,
        gap: space.sm,
      }}
    >
      {data.truncated ? (
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("subagents.artifactTruncated")}</Text>
      ) : null}
      {data.isMarkdown ? (
        <Expandable colors={colors} height={360} background={colors.surface1} t={t}>
          <Markdown>{data.content}</Markdown>
        </Expandable>
      ) : (
        <Expandable colors={colors} height={280} background={colors.surface1} t={t}>
          <Text selectable style={{ fontSize: 12, lineHeight: 17, fontFamily: mono, color: colors.foreground }}>
            {data.content}
          </Text>
        </Expandable>
      )}
    </View>
  );
}

function Detail({
  colors,
  agentId,
  summary,
  compact,
  onInsertReport,
}: {
  colors: Colors;
  agentId: string;
  summary: SubagentSummary;
  compact: boolean;
  onInsertReport(text: string): boolean;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const read = useRpc(subagentDetailRpc);
  const hasTokens = Boolean(summary.model && summary.inputTokens + summary.cachedTokens + summary.outputTokens > 0);
  const pricing = usePricing(hasTokens);
  const overrides = pricing.data?.overrides ?? EMPTY_OVERRIDES;
  const scrollRef = useRef<NativeScrollView | null>(null);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [activitySearch, setActivitySearch] = useState("");
  const [follow, setFollow] = useState(false);
  const [openArtifact, setOpenArtifact] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["antigravity-accounts", "subagent", agentId, summary.id],
    queryFn: () => read({ agentId, subagentId: summary.id }),
    staleTime: 1000,
    placeholderData: (previous) => previous,
    refetchInterval: () => (summary.state === "running" && isPageVisible() ? 3000 : false),
  });
  const { refetch: refetchDetail } = query;
  const mountedRef = useRef(false);
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    if (isPageVisible()) void refetchDetail();
  }, [summary.state, summary.steps, summary.reportedAt, summary.updatedAt, refetchDetail]);
  const detail = query.data;
  const entries = detail?.entries ?? EMPTY_ENTRIES;
  const artifacts = detail?.artifacts ?? EMPTY_ARTIFACTS;
  const task = useMemo(() => entries.find((entry) => entry.kind === "task"), [entries]);
  const rawActivity = useMemo(() => entries.filter((entry) => entry.kind !== "task"), [entries]);

  const activity = useMemo(() => {
    const q = activitySearch.trim().toLowerCase();
    return rawActivity.filter((entry) => {
      if (activityFilter === "tools" && entry.tools.length === 0) return false;
      if (
        activityFilter === "errors" &&
        entry.kind !== "error" &&
        !entry.tools.some((tool) => tool.failed)
      ) {
        return false;
      }
      if (!q) return true;
      if ((entry.text ?? "").toLowerCase().includes(q)) return true;
      if ((entry.thinking ?? "").toLowerCase().includes(q)) return true;
      return entry.tools.some(
        (tool) =>
          tool.name.toLowerCase().includes(q) ||
          tool.summary.toLowerCase().includes(q) ||
          (tool.output ?? "").toLowerCase().includes(q),
      );
    });
  }, [rawActivity, activityFilter, activitySearch]);

  useEffect(() => {
    if (follow && summary.state === "running") {
      scrollRef.current?.scrollToEnd({ animated: true });
    }
  }, [follow, summary.state, activity.length]);

  const pad = compact ? space.lg : space.xxl;
  const end =
    summary.reportedAt && summary.updatedAt
      ? Date.parse(summary.reportedAt) >= Date.parse(summary.updatedAt)
        ? summary.reportedAt
        : summary.updatedAt
      : (summary.reportedAt ?? summary.updatedAt);
  const took = since(summary.startedAt, end, locale);
  const estCost = estimateSubagentCost(summary, overrides);
  const facts = [
    summary.model,
    t("subagents.steps", { count: summary.steps }),
    t("subagents.calls", { count: summary.tools }),
    took,
    estCost !== null ? `~${usd(estCost, locale)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ padding: pad, gap: space.xl }}>
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Text
            style={{
              ...font.title,
              fontSize: compact ? 18 : font.title.fontSize,
              color: colors.foreground,
              flexShrink: 1,
            }}
          >
            {summary.role ?? summary.type ?? summary.id.slice(0, 8)}
          </Text>
          {summary.type && summary.role ? <Badge colors={colors} label={summary.type} /> : null}
          <Badge colors={colors} label={t(`subagents.state.${summary.state}`)} tone={STATE_TONE[summary.state]} dot />
          <View style={{ flex: 1 }} />
          {entries.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("subagents.copyTranscript")}
              onPress={() => {
                const md = transcriptToMarkdown(summary, entries, detail?.report ?? null);
                void copyText(md)
                  .then(() => toast.show(t("subagents.transcriptCopied"), { durationMs: 2500 }))
                  .catch((reason: unknown) => toast.error(errorMessage(reason)));
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: space.xs }}
            >
              <Icon name="FileDown" size={14} color={colors.foregroundMuted} />
              <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("subagents.copyTranscript")}</Text>
            </Pressable>
          ) : null}
        </View>
        <Text style={{ ...font.small, ...tabular, color: colors.foregroundMuted }}>{facts}</Text>
        <TokenBar colors={colors} summary={summary} t={t} />
      </View>

      {task?.text ? (
        <Section colors={colors} title={t("subagents.task")}>
          <Expandable colors={colors} height={6 * font.small.lineHeight} background={colors.surface0} t={t}>
            <Text selectable style={{ ...font.small, color: colors.foreground }}>
              {task.text}
            </Text>
          </Expandable>
        </Section>
      ) : null}

      {detail?.report ? (
        <Section
          colors={colors}
          title={t("subagents.report")}
          trailing={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("subagents.insertReport")}
                onPress={() => {
                  const ok = onInsertReport(detail.report ?? "");
                  toast.show(ok ? t("subagents.insertedReport") : t("subagents.composerUnavailable"), { durationMs: 2500 });
                }}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: space.xs }}
              >
                <Icon name="CornerDownLeft" size={14} color={colors.accent} />
                <Text style={{ ...font.caption, color: colors.accent }}>{t("subagents.insertReport")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("subagents.copy")}
                onPress={() => {
                  void copyText(detail.report ?? "")
                    .then(() => toast.show(t("subagents.copied"), { durationMs: 2500 }))
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
                style={{ padding: space.xs }}
              >
                <Icon name="Copy" size={14} color={colors.foregroundMuted} />
              </Pressable>
            </View>
          }
        >
          <View
            style={{
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: radius.lg,
              backgroundColor: colors.surface1,
              paddingHorizontal: space.lg,
              paddingVertical: space.sm,
            }}
          >
            <Expandable colors={colors} height={320} background={colors.surface1} t={t}>
              <Markdown>{detail.report}</Markdown>
            </Expandable>
          </View>
        </Section>
      ) : null}

      {artifacts.length > 0 ? (
        <Section colors={colors} title={`${t("subagents.artifacts")} (${artifacts.length})`}>
          <View style={{ gap: space.xs }}>
            {artifacts.map((artifact) => {
              const expanded = openArtifact === artifact.path;
              return (
                <View key={artifact.path} style={{ gap: space.xs }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded }}
                    onPress={() => setOpenArtifact(expanded ? null : artifact.path)}
                    style={(pressState) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      paddingVertical: space.xs + 2,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: expanded ? tint(colors.accent, 0.4) : colors.border,
                      backgroundColor: (pressState as { hovered?: boolean }).hovered
                        ? tint(colors.foreground, 0.04)
                        : colors.surface1,
                    })}
                  >
                    <Icon name={artifact.isMarkdown ? "FileText" : "File"} size={14} color={expanded ? colors.accent : colors.foregroundMuted} />
                    <Text numberOfLines={1} style={{ ...font.small, fontFamily: mono, color: colors.foreground, flex: 1 }}>
                      {artifact.path}
                    </Text>
                    <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                      {formatBytes(artifact.size)}
                    </Text>
                    <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
                  </Pressable>
                  {expanded ? (
                    <ArtifactPreview colors={colors} agentId={agentId} subagentId={summary.id} artifact={artifact} t={t} />
                  ) : null}
                </View>
              );
            })}
          </View>
        </Section>
      ) : null}

      {rawActivity.length ? (
        <Section
          colors={colors}
          title={t("subagents.activity")}
          trailing={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              {summary.state === "running" ? (
                <FilterChip colors={colors} label={t("subagents.follow")} active={follow} onPress={() => setFollow(!follow)} />
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => scrollRef.current?.scrollToEnd({ animated: true })}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.xs, height: 24 }}
              >
                <Icon name="ArrowDown" size={12} color={colors.accent} />
                <Text style={{ ...font.caption, color: colors.accent }}>{t("subagents.jumpBottom")}</Text>
              </Pressable>
            </View>
          }
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
            <FilterChip
              colors={colors}
              label={t("subagents.activityFilter.all")}
              active={activityFilter === "all"}
              onPress={() => setActivityFilter("all")}
            />
            <FilterChip
              colors={colors}
              label={t("subagents.activityFilter.tools")}
              active={activityFilter === "tools"}
              onPress={() => setActivityFilter("tools")}
            />
            <FilterChip
              colors={colors}
              label={t("subagents.activityFilter.errors")}
              active={activityFilter === "errors"}
              onPress={() => setActivityFilter("errors")}
            />
            <TextInput
              accessibilityLabel={t("subagents.activitySearch")}
              value={activitySearch}
              onChangeText={setActivitySearch}
              placeholder={t("subagents.activitySearch")}
              placeholderTextColor={tint(colors.foregroundMuted, 0.7)}
              style={{
                ...font.caption,
                flex: 1,
                minWidth: 140,
                color: colors.foreground,
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: radius.md,
                paddingHorizontal: space.sm,
                paddingVertical: 4,
              }}
            />
          </View>
          {detail?.truncated ? (
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
              {t("subagents.truncated", { count: rawActivity.length })}
            </Text>
          ) : null}
          {activity.length === 0 ? (
            <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{t("subagents.noMatches")}</Text>
          ) : (
            <View style={{ gap: space.md }}>
              {activity.map((entry) => (
                <EntryRow key={entry.index} colors={colors} entry={entry} t={t} locale={locale} />
              ))}
            </View>
          )}
        </Section>
      ) : null}
    </ScrollView>
  );
}

/** One stacked bar of where the subagent's tokens went: cache hits, new input, output. */
function TokenBar({ colors, summary, t }: { colors: Colors; summary: SubagentSummary; t: SubagentTranslate }) {
  const total = summary.cachedTokens + summary.inputTokens + summary.outputTokens;
  if (!total) return null;
  const parts = [
    { key: "cached", value: summary.cachedTokens, color: tint(colors.accent, 0.35) },
    { key: "input", value: summary.inputTokens, color: colors.accent },
    { key: "output", value: summary.outputTokens, color: colors.statusSuccess },
  ] as const;
  return (
    <View style={{ gap: space.xs, maxWidth: 520 }}>
      <View style={{ flexDirection: "row", height: 6, borderRadius: 3, overflow: "hidden", gap: 2 }}>
        {parts.map((part) =>
          part.value ? <View key={part.key} style={{ flex: part.value / total, backgroundColor: part.color }} /> : null,
        )}
      </View>
      <View style={{ flexDirection: "row", gap: space.lg, flexWrap: "wrap" }}>
        {parts.map((part) => (
          <View key={part.key} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: part.color }} />
            <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
              {t(`subagents.tokens.${part.key}`)} {tokens(part.value)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function Section({
  colors,
  title,
  trailing,
  children,
}: {
  colors: Colors;
  title: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted }}>{upper(title)}</Text>
        <View style={{ flex: 1 }} />
        {trailing}
      </View>
      {children}
    </View>
  );
}

/** Clips long content to a height with a fade and a toggle. */
function Expandable({
  colors,
  height,
  background,
  t,
  children,
}: {
  colors: Colors;
  /** Clipped height; a multiple of the content's line height keeps the cut between lines. */
  height: number;
  background: string;
  t: SubagentTranslate;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const fade = [0.2, 0.45, 0.7, 0.88, 1];
  return (
    <View>
      <View style={{ maxHeight: open ? undefined : height, overflow: "hidden" }}>
        <View
          onLayout={(event) => {
            const next = event.nativeEvent.layout.height > height + 1;
            setOverflows((prev) => (prev === next ? prev : next));
          }}
        >
          {children}
        </View>
        {overflows && !open ? (
          <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
            {fade.map((alpha) => (
              <View key={alpha} style={{ height: 6, backgroundColor: tint(background, alpha) }} />
            ))}
          </View>
        ) : null}
      </View>
      {overflows ? (
        <Pressable accessibilityRole="button" onPress={() => setOpen(!open)} style={{ paddingTop: space.xs, alignSelf: "flex-start" }}>
          <Text style={{ ...font.caption, fontWeight: "500", color: colors.accent }}>{open ? t("subagents.less") : t("subagents.more")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const EntryRow = memo(function EntryRow({ colors, entry, t, locale }: { colors: Colors; entry: TranscriptEntry; t: SubagentTranslate; locale: string }) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const time = clock(entry.at, locale);
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, width: 58, paddingTop: 1 }}>{time}</Text>
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        {entry.kind === "message" ? (
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Icon name="MessageSquare" size={13} color={colors.foregroundMuted} />
            <Text selectable numberOfLines={4} style={{ ...font.small, color: colors.foreground, flex: 1 }}>
              {entry.text}
            </Text>
          </View>
        ) : null}
        {entry.kind === "error" ? (
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Icon name="CircleAlert" size={13} color={colors.statusDanger} />
            <Text selectable style={{ ...font.small, color: colors.statusDanger, flex: 1 }}>
              {entry.text}
            </Text>
          </View>
        ) : null}
        {entry.thinking ? (
          <Pressable accessibilityRole="button" onPress={() => setThinkingOpen(!thinkingOpen)}>
            <Text
              numberOfLines={thinkingOpen ? undefined : 2}
              style={{ ...font.caption, color: colors.foregroundMuted, fontStyle: "italic" }}
            >
              {entry.thinking}
            </Text>
          </Pressable>
        ) : null}
        {entry.kind === "response" && entry.text ? (
          <Text selectable style={{ ...font.small, color: colors.foreground }}>
            {entry.text}
          </Text>
        ) : null}
        {entry.tools.map((tool, index) => (
          <ToolRow key={index} colors={colors} tool={tool} t={t} />
        ))}
      </View>
    </View>
  );
});

const ToolRow = memo(function ToolRow({ colors, tool, t }: { colors: Colors; tool: TranscriptEntry["tools"][number]; t: SubagentTranslate }) {
  const [open, setOpen] = useState(false);
  const color = tool.failed ? colors.statusDanger : colors.foregroundMuted;
  const icon = useMemo(() => toolIcon(tool.name), [tool.name]);
  return (
    <View style={{ gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open, disabled: !tool.output }}
        disabled={!tool.output}
        onPress={() => setOpen(!open)}
        style={(pressState) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingVertical: 3,
          paddingHorizontal: space.sm,
          marginHorizontal: -space.sm,
          borderRadius: radius.sm,
          backgroundColor: (pressState as { hovered?: boolean }).hovered && tool.output ? tint(colors.foreground, 0.05) : "transparent",
        })}
      >
        <Icon name={tool.failed ? "CircleAlert" : icon} size={13} color={color} />
        <Text numberOfLines={1} style={{ ...font.caption, fontFamily: mono, color: colors.foreground }}>
          {tool.name}
        </Text>
        <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>
          {tool.summary}
        </Text>
        {tool.output ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} /> : null}
      </Pressable>
      {open && tool.output ? (
        <View
          accessibilityLabel={t("subagents.toolOutput")}
          style={{
            borderRadius: radius.md,
            backgroundColor: tint(colors.foreground, 0.04),
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <Text selectable style={{ fontSize: 12, lineHeight: 17, fontFamily: mono, color: colors.foreground }}>
            {tool.output}
          </Text>
        </View>
      ) : null}
    </View>
  );
});
