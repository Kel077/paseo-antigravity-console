import {
  useRpc,
  useTranslation,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  refreshAccountsRpc,
  setDefaultAccountRpc,
  type AccountSummary,
  type QuotaBucket,
  type QuotaGroup,
} from "../shared/contracts";
import { percent, relative } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { antigravityBrandMark } from "./logo";
import { errorMessage, messages } from "./messages";
import { insightsMessages } from "./insightsMessages";
import { inlinePaceFits } from "./insights/pace";
import { bucketForWindow, groupForPool, isBucketResetExpired, quotaPace } from "./quota";
import { font, radius, remainingTone, space, tabular, tint, toneColor, type Colors } from "./theme";
import { Badge, Bar, Button, Muted } from "./ui";
import { useAccounts } from "./useAccounts";

// Geometry follows the other footer rows (host status, built-in usage summary).
const FONT_SIZE = 12;
const ICON_SIZE = 14;
const SIDEBAR_LOGO = { svg: antigravityBrandMark };

// Host PluginPopoverSurface is a raw canvas: 0px outer padding + 2px border, outer width clamped to [280, 420].
const POPOVER_CHROME_X = 2;
const POPOVER_MIN_INNER = 278;
const POPOVER_MAX_INNER = 418;
const POPOVER_FALLBACK_INNER = 334;

export function quotaPopoverWidth(rowWidth: number): number {
  return rowWidth > 0
    ? Math.max(POPOVER_MIN_INNER, Math.min(POPOVER_MAX_INNER, rowWidth - POPOVER_CHROME_X))
    : POPOVER_FALLBACK_INNER;
}

let measuredRowWidth = 0;
const rowWidthListeners = new Set<() => void>();

function publishSidebarRowWidth(width: number) {
  const rounded = Math.round(width);
  if (rounded <= 0 || rounded === measuredRowWidth) return;
  measuredRowWidth = rounded;
  for (const listener of rowWidthListeners) listener();
}

function subscribeSidebarRowWidth(listener: () => void) {
  rowWidthListeners.add(listener);
  return () => {
    rowWidthListeners.delete(listener);
  };
}

function getSidebarRowWidth() {
  return measuredRowWidth;
}

function Meter({
  colors,
  label,
  bucket,
  now,
  locale,
}: {
  colors: Colors;
  label: string;
  bucket: QuotaBucket | null;
  now: number;
  locale: string;
}) {
  const expired = isBucketResetExpired(bucket, now);
  const fraction = expired ? null : (bucket?.remainingFraction ?? null);
  const tone = expired ? "neutral" : remainingTone(fraction);
  const warn = !expired && (tone === "warning" || tone === "danger");
  const pace = quotaPace(bucket, now);
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={{ fontSize: FONT_SIZE, fontWeight: "600", color: colors.foregroundMuted }}>{label}</Text>
      <View style={{ flex: 1, minWidth: 16 }}>
        <Bar colors={colors} fraction={fraction ?? 0} tone={fraction === null ? "neutral" : tone} height={6} marker={pace?.timeLeft} />
      </View>
      <Text
        numberOfLines={1}
        style={{
          fontSize: FONT_SIZE,
          ...tabular,
          width: 34,
          textAlign: "right",
          color: warn ? (tone === "danger" ? colors.statusDanger : colors.statusWarning) : colors.foreground,
        }}
      >
        {fraction === null ? "—" : percent(fraction, locale)}
      </Text>
    </View>
  );
}

function PopoverMeter({
  colors,
  label,
  bucket,
  now,
  locale,
}: {
  colors: Colors;
  label: string;
  bucket: QuotaBucket | null;
  now: number;
  locale: string;
}) {
  const { t } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const [footerWidth, setFooterWidth] = useState(0);
  const expired = isBucketResetExpired(bucket, now);
  const fraction = expired ? null : (bucket?.remainingFraction ?? null);
  const tone = expired ? "neutral" : remainingTone(fraction);
  const warn = !expired && (tone === "warning" || tone === "danger");
  const pace = quotaPace(bucket, now);
  const paceLabel = pace
    ? pace.status === "on-pace"
      ? ti("quota.pace.onPace")
      : ti("quota.pace.ahead", { percent: pace.aheadPercent })
    : null;
  const resetText =
    bucket?.resetTime && !bucket.disabled
      ? expired
        ? t("resetting")
        : t("resets", { time: relative(bucket.resetTime, now, locale) })
      : null;

  return (
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs }}>
        <Text style={{ ...font.caption, fontWeight: "600", color: colors.foregroundMuted }}>{label}</Text>
        <View style={{ flex: 1 }} />
        <Text
          numberOfLines={1}
          style={{
            ...font.caption,
            ...tabular,
            fontWeight: "600",
            color: warn ? toneColor(colors, tone) : colors.foreground,
          }}
        >
          {expired || fraction === null ? "—" : percent(fraction, locale)}
        </Text>
      </View>
      <Bar colors={colors} fraction={fraction ?? 0} tone={fraction === null ? "neutral" : tone} height={4} marker={pace?.timeLeft} />
      {resetText || paceLabel ? (
        <View
          onLayout={(event) => setFooterWidth(event.nativeEvent.layout.width)}
          style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 14 }}
        >
          <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 14, color: colors.foregroundMuted, flexShrink: 1 }}>
            {resetText ?? ""}
          </Text>
          {pace && paceLabel && inlinePaceFits(resetText ?? "", paceLabel, footerWidth, 11) ? (
            <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 14, fontWeight: "500", color: toneColor(colors, pace.tone) }}>
              {paceLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function isWindowDisabled(group: QuotaGroup | null, window: string): boolean {
  if (!group) return false;
  const matching = group.buckets.filter((bucket) => bucket.window.trim().toLowerCase() === window);
  return matching.length > 0 && matching.every((bucket) => bucket.disabled);
}

function accountHasPace(account: AccountSummary, now: number): boolean {
  if (account.status !== "signed-in") return false;
  const group = groupForPool(account.quota, "gemini");
  return [bucketForWindow(group, "5h"), bucketForWindow(group, "weekly")].some(
    (bucket) => quotaPace(bucket, now) !== null,
  );
}

function PopoverAccountRow({
  account,
  colors,
  singleAccount,
  isSelectedDefault,
  isResolvedAuto,
  now,
  locale,
  busy,
  paceHintOpen,
  onHoverPaceHint,
  onTogglePaceHint,
  showTopDivider,
  onSelectDefault,
}: {
  account: AccountSummary;
  colors: Colors;
  singleAccount: boolean;
  isSelectedDefault: boolean;
  isResolvedAuto: boolean;
  now: number;
  locale: string;
  busy: boolean;
  paceHintOpen: boolean;
  onHoverPaceHint(active: boolean): void;
  onTogglePaceHint(): void;
  showTopDivider: boolean;
  onSelectDefault(): void;
}) {
  const { t } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const name = displayLabel(account.label, t, account.kind);
  const planTag = shortPlan(account.plan, name);
  const group = groupForPool(account.quota, "gemini");
  const fiveHour = bucketForWindow(group, "5h");
  const weekly = bucketForWindow(group, "weekly");
  const activeCooldowns = account.cooldowns.filter((entry) => Date.parse(entry.until) > now);
  const geminiCooling = activeCooldowns.some((entry) => entry.pool === "all" || entry.pool === "gemini");
  const signedIn = account.status === "signed-in";
  const highlighted = !singleAccount && (isSelectedDefault || isResolvedAuto);
  const subLabel = [planTag, account.note].filter(Boolean).join(" · ");
  // Only the two meters this row draws can carry a pace line.
  const hasPace = accountHasPace(account, now);

  return (
    <View
      style={{
        paddingVertical: singleAccount ? space.xs : space.sm,
        paddingHorizontal: singleAccount ? 2 : space.sm,
        borderRadius: singleAccount ? 0 : radius.md,
        backgroundColor: highlighted ? tint(colors.accent, 0.07) : "transparent",
        borderTopWidth: showTopDivider ? 1 : 0,
        borderTopColor: tint(colors.foreground, 0.06),
        gap: space.xs + 2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: !account.usable
              ? colors.statusWarning
              : signedIn
                ? geminiCooling
                  ? colors.statusWarning
                  : colors.statusSuccess
                : colors.foregroundMuted,
          }}
        />
        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
          {name}
        </Text>
        {subLabel ? (
          <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flexShrink: 2 }}>
            {subLabel}
          </Text>
        ) : null}
        {hasPace ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={ti("quota.paceHint")}
            accessibilityState={{ expanded: paceHintOpen }}
            onHoverIn={() => onHoverPaceHint(true)}
            onHoverOut={() => onHoverPaceHint(false)}
            onPress={() => onTogglePaceHint()}
            hitSlop={6}
            style={{ padding: 2 }}
          >
            <Icon name="Info" size={12} color={paceHintOpen ? colors.accent : colors.foregroundMuted} />
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }} />
        {singleAccount ? null : isResolvedAuto ? (
          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>{t("auto.badge")}</Text>
        ) : isSelectedDefault ? (
          <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>{t("badgeDefault")}</Text>
        ) : account.usable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("action.makeDefault")}
            disabled={busy}
            onPress={onSelectDefault}
            style={(state) => ({
              paddingHorizontal: space.xs + 2,
              height: 26,
              borderRadius: radius.sm,
              flexDirection: "row",
              alignItems: "center",
              backgroundColor:
                (state as { hovered?: boolean }).hovered || state.pressed
                  ? tint(colors.foreground, 0.08)
                  : "transparent",
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Text style={{ fontSize: 11, fontWeight: "500", color: colors.foregroundMuted }}>
              {t("sidebar.setDefault")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {signedIn && group ? (
        <View style={{ flexDirection: "row", gap: space.md }}>
          <PopoverMeter colors={colors} label="5H" bucket={fiveHour} now={now} locale={locale} />
          <PopoverMeter colors={colors} label="7D" bucket={weekly} now={now} locale={locale} />
        </View>
      ) : (
        <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
          {!account.usable ? t("callout.unusableTitle") : t(`status.${account.status}`)}
        </Text>
      )}
      {activeCooldowns.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {activeCooldowns.map((entry) => (
            <Badge
              key={entry.pool}
              colors={colors}
              tone="warning"
              icon="Clock"
              label={t("badgeCooldown", {
                pool: t(`cooldownPool.${entry.pool}`),
                time: relative(entry.until, now, locale),
              })}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Multi-account quota & default switcher. `sheet` renders it inside the host's expandable modal
 * sheet on compact layouts: the sheet already shows the title and owns scrolling, so the body
 * drops its own header mark and inner ScrollView there.
 */
function QuotaOverview({
  colors,
  sheet,
  width,
  visible = true,
  close,
  openScreen,
}: {
  colors: Colors;
  sheet: boolean;
  width: number | "100%";
  visible?: boolean;
  close(): void;
  openScreen: PluginPopoverProps["openScreen"];
}) {
  const { t, locale } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const toast = useToast();
  const { data, error, accept, refetch } = useAccounts();
  const refresh = useRpc(refreshAccountsRpc);
  const setDefault = useRpc(setDefaultAccountRpc);
  const [refreshing, setRefreshing] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [hoveredPaceId, setHoveredPaceId] = useState<string | null>(null);
  const [pinnedPaceId, setPinnedPaceId] = useState<string | null>(null);
  useEffect(() => {
    if (!visible) {
      setHoveredPaceId(null);
      setPinnedPaceId(null);
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [visible]);

  const accounts = data?.accounts ?? [];
  const signedInCount = accounts.filter((entry) => entry.usable && entry.status === "signed-in").length;
  const isAuto = data?.defaultAccountId === AUTO_ACCOUNT_ID;
  const singleAccount = accounts.length === 1;
  const showAutoToggle = accounts.length > 1 || isAuto;
  const isRefreshing = refreshing || Boolean(data?.refreshing);
  const activePaceId = hoveredPaceId ?? pinnedPaceId;
  const showPaceHint = Boolean(
    activePaceId && accounts.some((entry) => entry.id === activePaceId && accountHasPace(entry, now)),
  );

  async function chooseDefault(accountId: typeof AUTO_ACCOUNT_ID | string) {
    if (switching) return;
    setSwitching(true);
    try {
      accept(await setDefault({ accountId: accountId as typeof AUTO_ACCOUNT_ID }));
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      setSwitching(false);
    }
  }

  const rows = accounts.map((account, index) => (
    <PopoverAccountRow
      key={account.id}
      account={account}
      colors={colors}
      singleAccount={singleAccount}
      isSelectedDefault={!isAuto && data?.defaultAccountId === account.id}
      isResolvedAuto={isAuto && data?.resolvedDefaultAccountId === account.id}
      now={now}
      locale={locale}
      busy={switching}
      paceHintOpen={hoveredPaceId === account.id || pinnedPaceId === account.id}
      onHoverPaceHint={(active) =>
        setHoveredPaceId((current) => (active ? account.id : current === account.id ? null : current))
      }
      onTogglePaceHint={() =>
        setPinnedPaceId((current) => (current === account.id ? null : account.id))
      }
      showTopDivider={!singleAccount && index > 0}
      onSelectDefault={() => void chooseDefault(account.id)}
    />
  ));

  const paceHintCard = showPaceHint ? (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: sheet ? 0 : 4,
        right: sheet ? 0 : 4,
        bottom: sheet ? 4 : 6,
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
      <Text style={{ ...font.caption, color: colors.foreground }}>{ti("quota.paceHint")}</Text>
    </View>
  ) : null;

  const scrollable = !sheet && !(error && accounts.length === 0) && accounts.length > 0;
  return (
    <View
      style={{
        width,
        gap: space.sm,
        ...(sheet ? {} : { padding: space.md }),
        ...(scrollable ? { flex: 1, minHeight: 0 } : {}),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
        {sheet ? null : (
          <>
            <Icon icon={SIDEBAR_LOGO} size={15} color={colors.foreground} />
            <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: colors.foreground }}>
              {t("sidebar.shortTitle")}
            </Text>
          </>
        )}
        {accounts.length > 1 ? (
          <Text
            accessibilityLabel={t("sidebar.signedInSummary", { signedIn: signedInCount, total: accounts.length })}
            style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}
          >
            {signedInCount}/{accounts.length}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("refreshAll")}
          accessibilityState={{ disabled: isRefreshing, busy: isRefreshing }}
          disabled={isRefreshing}
          onPress={() => {
            setRefreshing(true);
            void refresh({ async: true })
              .then(accept)
              .catch((reason: unknown) => toast.error(errorMessage(reason)))
              .finally(() => setRefreshing(false));
          }}
          style={(state) => ({
            width: 26,
            height: 26,
            borderRadius: radius.sm,
            alignItems: "center",
            justifyContent: "center",
            opacity: isRefreshing ? 0.65 : 1,
            backgroundColor:
              (state as { hovered?: boolean }).hovered || state.pressed
                ? tint(colors.foreground, 0.07)
                : "transparent",
          })}
        >
          {isRefreshing ? (
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          ) : (
            <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebar.openConsole")}
          onPress={() => {
            close();
            openScreen({ screenId: "accounts" });
          }}
          style={(state) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            height: 26,
            paddingHorizontal: space.sm,
            borderRadius: radius.sm,
            backgroundColor:
              (state as { hovered?: boolean }).hovered || state.pressed
                ? tint(colors.foreground, 0.08)
                : tint(colors.foreground, 0.04),
          })}
        >
          <Text style={{ ...font.caption, fontWeight: "500", color: colors.foreground }}>
            {t("sidebar.openConsole")}
          </Text>
          <Icon name="ArrowUpRight" size={12} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {error && accounts.length === 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}>
          <Text numberOfLines={2} style={{ ...font.caption, color: colors.statusDanger, flex: 1 }}>
            {errorMessage(error)}
          </Text>
          <Button colors={colors} size="sm" variant="secondary" label={t("retry")} onPress={() => void refetch()} />
        </View>
      ) : accounts.length === 0 ? (
        <Muted colors={colors}>{t("loading")}</Muted>
      ) : sheet ? (
        <View style={{ gap: singleAccount ? 0 : 4, position: "relative" }}>
          {rows}
          {paceHintCard}
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: singleAccount ? 0 : 4 }}>
            {rows}
          </ScrollView>
          {paceHintCard}
        </View>
      )}

      {data && showAutoToggle ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: space.xs,
            borderTopWidth: 1,
            borderTopColor: tint(colors.foreground, 0.06),
          }}
        >
          <Pressable
            accessibilityRole="button"
            disabled={switching}
            onPress={() => {
              const fallbackTarget =
                data.resolvedDefaultAccountId ??
                accounts.find((entry) => entry.usable && entry.status === "signed-in")?.id ??
                accounts.find((entry) => entry.usable)?.id ??
                accounts[0]?.id;
              if (isAuto && !fallbackTarget) return;
              void chooseDefault(isAuto ? fallbackTarget! : AUTO_ACCOUNT_ID);
            }}
            style={(state) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              height: 24,
              paddingHorizontal: space.sm,
              borderRadius: radius.sm,
              backgroundColor: isAuto
                ? tint(colors.accent, 0.14)
                : (state as { hovered?: boolean }).hovered
                  ? tint(colors.foreground, 0.07)
                  : "transparent",
            })}
          >
            <Icon name="Sparkles" size={12} color={isAuto ? colors.accent : colors.foregroundMuted} />
            <Text style={{ ...font.caption, fontWeight: "500", color: isAuto ? colors.accent : colors.foregroundMuted }}>
              {isAuto ? t("sidebar.autoOn") : t("sidebar.autoOff")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/** Wide layouts: anchored popover sized to the sidebar row. */
function QuotaPopover({ theme, close, openScreen }: PluginPopoverProps) {
  const rowWidth = useSyncExternalStore(subscribeSidebarRowWidth, getSidebarRowWidth);
  const width = quotaPopoverWidth(rowWidth);
  return <QuotaOverview colors={theme.colors} sheet={false} width={width} close={close} openScreen={openScreen} />;
}

/**
 * Footer row: the active default account's 5-hour and weekly quota left. Wide layouts open the
 * anchored popover; compact layouts open the host modal sheet, which can expand like Paseo's own
 * usage sheet instead of the fixed-height popover sheet.
 */
export function QuotaSidebarItem({ theme, layout, currentScreen, openScreen, openPopover }: PluginSidebarItemProps) {
  const { colors } = theme;
  const { t, locale } = useTranslation(messages);
  const { data } = useAccounts();
  const [now, setNow] = useState(Date.now);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const sidebarHidden = !data || data.hiddenUi.sidebarUsage;
  // Leaving the compact layout (or hiding the row) unmounts the sheet; don't reopen it when coming back.
  useEffect(() => {
    if (!layout.compact || sidebarHidden) setSheetOpen(false);
  }, [layout.compact, sidebarHidden]);

  if (!data || data.hiddenUi.sidebarUsage) return null;

  const account = data.resolvedDefaultAccountId
    ? data.accounts.find((entry) => entry.id === data.resolvedDefaultAccountId)
    : undefined;
  const group = account?.quota ? groupForPool(account.quota, "gemini") : null;
  const fiveHour = bucketForWindow(group, "5h");
  const weekly = bucketForWindow(group, "weekly");
  const fiveHourDisabled = isWindowDisabled(group, "5h");
  const weeklyDisabled = isWindowDisabled(group, "weekly");
  const hideFiveHour = fiveHourDisabled && !fiveHour && Boolean(weekly || !weeklyDisabled);
  const hideWeekly = weeklyDisabled && !weekly && Boolean(fiveHour);
  const accountUnhealthy = Boolean(account && (!account.usable || account.status === "signed-out"));
  const active = currentScreen?.screenId === "accounts";
  const describe = (bucket: QuotaBucket | null, disabled: boolean) =>
    disabled
      ? t("off")
      : isBucketResetExpired(bucket, now)
        ? t("resetting")
        : bucket?.remainingFraction === null || bucket?.remainingFraction === undefined
          ? "—"
          : percent(bucket.remainingFraction, locale);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.label", {
          fiveHour: describe(fiveHour, fiveHourDisabled),
          weekly: describe(weekly, weeklyDisabled),
        })}
        onLayout={(event) => publishSidebarRowWidth(event.nativeEvent.layout.width)}
        onPress={() => {
          if (layout.compact) setSheetOpen(true);
          else openPopover(QuotaPopover);
        }}
        style={(state) => ({
          width: "100%",
          minHeight: 28,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingVertical: 4,
          paddingHorizontal: 8,
          borderRadius: 8,
          backgroundColor: active
            ? colors.surface2
            : (state as { hovered?: boolean }).hovered || state.pressed
              ? tint(colors.foreground, 0.05)
              : "transparent",
        })}
      >
        {accountUnhealthy ? (
          <Icon name="AlertTriangle" size={ICON_SIZE} color={colors.statusWarning} />
        ) : (
          <Icon icon={SIDEBAR_LOGO} size={ICON_SIZE} color={colors.foregroundMuted} />
        )}
        {!hideFiveHour ? <Meter colors={colors} label="5H" bucket={fiveHour} now={now} locale={locale} /> : null}
        {!hideWeekly ? <Meter colors={colors} label="7D" bucket={weekly} now={now} locale={locale} /> : null}
      </Pressable>
      {layout.compact ? (
        <Modal
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title={t("sidebar.shortTitle")}
          icon={<Icon icon={SIDEBAR_LOGO} size={15} color={colors.foreground} />}
        >
          <Modal.Content>
            <QuotaOverview
              colors={colors}
              sheet
              width="100%"
              visible={sheetOpen}
              close={() => setSheetOpen(false)}
              openScreen={openScreen}
            />
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
