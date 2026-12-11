import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { memo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  isWeeklyQuotaBucket,
  resolveWeeklyBucketPoolKey,
  type AccountSummary,
  type QuotaBucket,
  type QuotaGroup,
  type WeeklyPoolEstimate,
} from "../shared/contracts";
import type { ConsoleVisualTheme } from "./consoleThemes";
import { approxUsd, percent, relative, upper } from "./format";
import { displayLabel } from "./labels";
import { antigravityBrandLogoSvg } from "./logo";
import { messages } from "./messages";
import { insightsMessages } from "./insightsMessages";
import { inlinePaceFits } from "./insights/pace";
import { isBucketResetExpired, quotaPace } from "./quota";
import { font, radius, remainingTone, space, tabular, tint, toneColor, type Colors, type Tone } from "./theme";
import { Avatar, Badge, Button, Callout, Card, ConsoleBar, ConsoleCard, Divider, hueFor, IconButton, Muted } from "./ui";

export type CardAction =
  | "refresh"
  | "rename"
  | "editNote"
  | "makeDefault"
  | "moveUp"
  | "moveDown"
  | "toggleFallback"
  | "clearCooldown"
  | "hideSystem"
  | "recoverFiles"
  | "manageAgents"
  | "signIn"
  | "signOut"
  | "remove";

function statusTone(account: AccountSummary): Tone {
  if (!account.usable) return "warning";
  switch (account.status) {
    case "signed-in":
      return "success";
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

type KnownWindow = "weekly" | "5h" | "daily" | "monthly";

function windowName(bucket: QuotaBucket, siblings: readonly QuotaBucket[], named: (key: KnownWindow) => string): string {
  const key = bucket.window.trim().toLowerCase();
  const known = key === "weekly" || key === "5h" || key === "daily" || key === "monthly";
  const base = known ? named(key) : bucket.window;
  // Two buckets with the same period in one group (rare): tell them apart by name.
  const same = siblings.filter((other) => other.window.trim().toLowerCase() === key).length;
  return same > 1 ? `${base} · ${bucket.name}` : base;
}

function Meter({
  visual,
  bucket,
  label,
  now,
  locale,
  estimate,
}: {
  visual: ConsoleVisualTheme;
  bucket: QuotaBucket | null;
  label: string;
  now: number;
  locale: string;
  estimate?: WeeklyPoolEstimate | null;
}) {
  const { t } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const [footerWidth, setFooterWidth] = useState(0);
  const colors = visual.colors;
  // An empty slot keeps a lone meter at half width, so groups line up across cards.
  if (!bucket) return <View style={{ flex: 1 }} />;
  const expired = isBucketResetExpired(bucket, now);
  const fraction = expired ? null : bucket.remainingFraction;
  const tone = bucket.disabled || expired ? "neutral" : remainingTone(fraction);
  const pace = quotaPace(bucket, now);
  const paceLabel = pace
    ? pace.status === "on-pace"
      ? ti("quota.pace.onPace")
      : ti("quota.pace.ahead", { percent: pace.aheadPercent })
    : null;
  const valueText =
    estimate && estimate.estimatedLimitUsd !== null && estimate.remainingUsd !== null && !bucket.disabled && !expired
      ? `${approxUsd(estimate.remainingUsd, locale)} / ${approxUsd(estimate.estimatedLimitUsd, locale)}`
      : null;
  const resetText =
    bucket.resetTime && !bucket.disabled
      ? expired
        ? t("resetting")
        : t("resets", { time: relative(bucket.resetTime, now, locale) })
      : null;
  const leftText = valueText
    ? resetText
      ? t("resetWithValue", { reset: resetText, value: valueText })
      : valueText
    : (resetText ?? "");
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
        <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
          {label}
        </Text>
        <Text
          style={{
            ...font.small,
            ...tabular,
            fontWeight: "600",
            color:
              bucket.disabled || expired
                ? colors.foregroundMuted
                : tone === "warning" || tone === "danger"
                  ? toneColor(colors, tone)
                  : colors.foreground,
          }}
        >
          {bucket.disabled ? t("off") : expired ? t("resetting") : fraction === null ? "—" : percent(fraction, locale)}
        </Text>
      </View>
      <ConsoleBar
        visual={visual}
        fraction={bucket.disabled || expired ? 0 : (fraction ?? 0)}
        tone={tone}
        height={5}
        marker={pace?.timeLeft}
      />
      {/* Always one line tall, so cards with and without reset times line up. */}
      <View
        onLayout={(event) => setFooterWidth(event.nativeEvent.layout.width)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 16 }}
      >
        <Text numberOfLines={1} style={{ ...font.caption, ...tabular, color: colors.foregroundMuted, flexShrink: 1 }}>
          {leftText || "\u00a0"}
        </Text>
        {pace && paceLabel && inlinePaceFits(leftText, paceLabel, footerWidth, 12) ? (
          <Text numberOfLines={1} style={{ ...font.caption, fontWeight: "500", color: toneColor(colors, pace.tone) }}>
            {paceLabel}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function QuotaGroupView({
  visual,
  group,
  now,
  locale,
  compact,
  weeklyEstimates,
}: {
  visual: ConsoleVisualTheme;
  group: QuotaGroup;
  now: number;
  locale: string;
  compact: boolean;
  weeklyEstimates?: readonly WeeklyPoolEstimate[];
}) {
  const { t: translate } = useTranslation(messages);
  const { t: ti } = useTranslation(insightsMessages);
  const [paceHint, setPaceHint] = useState(false);
  const colors = visual.colors;
  const t = (key: KnownWindow) => translate(`window.${key}`);
  // Two meters per row: the usual pair is weekly and 5-hour.
  const rows: Array<[QuotaBucket, QuotaBucket | null]> = [];
  for (let index = 0; index < group.buckets.length; index += 2) {
    rows.push([group.buckets[index]!, group.buckets[index + 1] ?? null]);
  }
  const estimateFor = (bucket: QuotaBucket | null): WeeklyPoolEstimate | null => {
    if (!bucket || !weeklyEstimates || !isWeeklyQuotaBucket(bucket.window, bucket.id)) return null;
    const pool = resolveWeeklyBucketPoolKey(group.name, bucket.id);
    return weeklyEstimates.find((item) => item.pool === pool) ?? null;
  };
  const hasPace = group.buckets.some((bucket) => quotaPace(bucket, now) !== null);
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Text numberOfLines={1} style={{ ...font.overline, color: colors.foregroundMuted, flexShrink: 1 }}>
          {upper(group.name, locale)}
        </Text>
        {hasPace ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={ti("quota.paceHint")}
            onHoverIn={() => setPaceHint(true)}
            onHoverOut={() => setPaceHint(false)}
            onPress={() => setPaceHint((shown) => !shown)}
            hitSlop={6}
            style={{ padding: 2 }}
          >
            <Icon name="Info" size={12} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
      {hasPace && paceHint ? <Muted colors={colors} small>{ti("quota.paceHint")}</Muted> : null}
      {rows.map(([left, right]) => (
        <View key={left.id} style={{ flexDirection: "row", gap: compact ? space.lg : space.xl }}>
          <Meter visual={visual} bucket={left} label={windowName(left, group.buckets, t)} now={now} locale={locale} estimate={estimateFor(left)} />
          <Meter visual={visual} bucket={right} label={right ? windowName(right, group.buckets, t) : ""} now={now} locale={locale} estimate={estimateFor(right)} />
        </View>
      ))}
    </View>
  );
}

function Menu({
  visual,
  modalColors,
  title,
  useModal,
  items,
  onClose,
  onSelect,
}: {
  visual: ConsoleVisualTheme;
  modalColors: Colors;
  title: string;
  useModal: boolean;
  items: Array<{ id: CardAction; label: string; icon: string; danger?: boolean }>;
  onClose(): void;
  onSelect(action: CardAction): void;
}) {
  if (useModal) {
    const colors = modalColors;
    return (
      <Modal open title={title} onOpenChange={(open) => { if (!open) onClose(); }}>
        <Modal.Content>
          <View style={{ gap: 2 }}>
            {items.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="menuitem"
                onPress={() => onSelect(item.id)}
                style={(state) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  paddingHorizontal: space.md,
                  minHeight: 42,
                  borderRadius: radius.md,
                  backgroundColor: state.pressed ? tint(colors.foreground, 0.08) : "transparent",
                })}
              >
                <Icon name={item.icon} size={17} color={item.danger ? colors.statusDanger : colors.foregroundMuted} />
                <Text style={{ ...font.body, color: item.danger ? colors.statusDanger : colors.foreground, flex: 1 }}>
                  {item.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </Modal.Content>
      </Modal>
    );
  }
  const colors = visual.colors;
  return (
    <Card
      colors={colors}
      elevated
      style={{
        position: "absolute",
        top: 44,
        right: space.md,
        minWidth: 220,
        padding: space.xs,
        zIndex: 20,
        borderRadius: radius.md + 2,
        borderColor: visual.borderStrong,
        backgroundColor: colors.surface2,
        shadowColor: "#000000",
        shadowOpacity: visual.isDark ? 0.4 : 0.1,
      }}
    >
      {items.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="menuitem"
          onPress={() => onSelect(item.id)}
          style={(state) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm + 2,
            paddingHorizontal: space.md,
            height: 34,
            borderRadius: radius.sm,
            backgroundColor:
              state.pressed || (state as { hovered?: boolean }).hovered ? tint(colors.foreground, 0.07) : "transparent",
          })}
        >
          <Icon name={item.icon} size={15} color={item.danger ? colors.statusDanger : colors.foregroundMuted} />
          <Text style={{ ...font.small, color: item.danger ? colors.statusDanger : colors.foreground }}>{item.label}</Text>
        </Pressable>
      ))}
    </Card>
  );
}

export const AccountCard = memo(function AccountCard({
  account,
  visual,
  modalColors,
  count,
  now,
  busy,
  compact,
  canMoveUp,
  canMoveDown,
  canHideSystem,
  duplicateProfileLabel,
  menuOpen,
  weeklyEstimates,
  onToggleMenu,
  onAction,
}: {
  account: AccountSummary;
  visual: ConsoleVisualTheme;
  /** The host's colors, for the menu shown in its Modal. */
  modalColors: Colors;
  count: number | undefined;
  now: number;
  busy: CardAction | null;
  compact: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canHideSystem?: boolean;
  duplicateProfileLabel?: string | null;
  menuOpen: boolean;
  weeklyEstimates?: readonly WeeklyPoolEstimate[];
  onToggleMenu(accountId: string): void;
  onAction(account: AccountSummary, action: CardAction): void;
}) {
  const { t, locale } = useTranslation(messages);
  const colors = visual.colors;
  const isProfile = account.kind === "profile";
  const signedIn = account.status === "signed-in";
  const tone = statusTone(account);
  const statusLabel = account.usable ? t(`status.${account.status}`) : t("callout.unusableTitle");
  const name = displayLabel(account.label, t, account.kind);
  const systemEmail = !isProfile && account.status !== "signed-out" ? account.email : null;
  const justChecked = account.checkedAt !== null && now - Date.parse(account.checkedAt) < 45_000;
  const activeCooldowns = account.cooldowns.filter((item) => Date.parse(item.until) > now);
  const isBusy = busy !== null;
  const triggerAction = (action: CardAction) => {
    if (!isBusy) onAction(account, action);
  };
  const toggleMenu = () => {
    if (!isBusy || menuOpen) onToggleMenu(account.id);
  };

  const menuItems: Array<{ id: CardAction; label: string; icon: string; danger?: boolean }> = [
    { id: "rename", label: t("action.rename"), icon: "PenLine" },
    { id: "editNote", label: account.note ? t("action.editNote") : t("action.addNote"), icon: "Tag" },
  ];
  if (!account.isDefaultForNewAgents && account.usable) {
    menuItems.push({ id: "makeDefault", label: t("action.makeDefault"), icon: "Star" });
  }
  if (canMoveUp) menuItems.push({ id: "moveUp", label: t("action.moveUp"), icon: "ArrowUp" });
  if (canMoveDown) menuItems.push({ id: "moveDown", label: t("action.moveDown"), icon: "ArrowDown" });
  menuItems.push({
    id: "toggleFallback",
    label: account.fallbackEnabled ? t("action.disableFallback") : t("action.enableFallback"),
    icon: account.fallbackEnabled ? "ShieldOff" : "ShieldCheck",
  });
  if (activeCooldowns.length > 0) {
    menuItems.push({ id: "clearCooldown", label: t("action.clearCooldown"), icon: "Play" });
  }
  if (count !== undefined && count > 0) {
    menuItems.push({ id: "manageAgents", label: t("action.manageAgents"), icon: "Bot" });
  }
  if (isProfile) {
    menuItems.push({ id: "recoverFiles", label: t("action.recoverFiles"), icon: "FolderInput" });
    if (account.status !== "signed-out" || !account.usable) {
      menuItems.push({ id: "signIn", label: t("action.signInAgain"), icon: "LogIn" });
    }
    if (account.status !== "signed-out") menuItems.push({ id: "signOut", label: t("action.signOut"), icon: "LogOut" });
    menuItems.push({ id: "remove", label: t("action.remove"), icon: "Trash2", danger: true });
  } else if (canHideSystem) {
    menuItems.push({ id: "hideSystem", label: t("action.hideSystem"), icon: "EyeOff" });
  }

  const useModalMenu = compact || Platform.OS !== "web";
  return (
    <ConsoleCard
      visual={visual}
      style={{
        flexGrow: 1,
        zIndex: menuOpen && !useModalMenu ? 30 : 0,
        overflow: "visible",
        ...(account.isDefaultForNewAgents ? { borderColor: tint(colors.accent, 0.35) } : null),
      }}
    >
      <View style={{ flexGrow: 1, padding: space.lg, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <Avatar
            colors={colors}
            label={name}
            logo={isProfile ? undefined : antigravityBrandLogoSvg(`card-${account.id}`)}
            logoFrame={isProfile ? undefined : "tile"}
            hue={isProfile ? hueFor(account.id) : undefined}
          />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, height: 24 }}>
              <Text numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flexShrink: 1 }}>
                {systemEmail ?? name}
              </Text>
              {account.isDefaultForNewAgents ? (
                <Badge colors={colors} label={t("badgeDefault")} tone="accent" icon="Star" />
              ) : null}
            </View>
            <Text numberOfLines={1} selectable style={{ ...font.small, color: colors.foregroundMuted }}>
              {systemEmail ? name : (account.status === "signed-out" ? null : account.email) ?? t(`kind.${account.kind}`)}
            </Text>
          </View>
          <IconButton
            colors={colors}
            icon="Ellipsis"
            label={t("action.more")}
            active={menuOpen}
            disabled={isBusy && !menuOpen}
            onPress={toggleMenu}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          <Badge colors={colors} label={statusLabel} tone={tone} dot />
          {account.plan ? <Badge colors={colors} label={account.plan} icon="Sparkles" maxWidth={180} /> : null}
          {account.note ? (
            <Pressable accessibilityRole="button" disabled={isBusy} onPress={() => triggerAction("editNote")}>
              <Badge colors={colors} label={account.note} tone="accent" icon="Tag" maxWidth={180} />
            </Pressable>
          ) : null}
          <Badge colors={colors} label={t(`kind.${account.kind}`)} icon={isProfile ? "UserRound" : "KeyRound"} />
          {!account.fallbackEnabled ? <Badge colors={colors} label={t("badgeNoFallback")} icon="ShieldOff" /> : null}
          {count !== undefined ? (
            <Pressable
              accessibilityRole="button"
              disabled={count === 0 || isBusy}
              onPress={() => triggerAction("manageAgents")}
            >
              <Badge colors={colors} label={t("agents", { count })} tone={count > 0 ? "accent" : "neutral"} icon="Bot" />
            </Pressable>
          ) : null}
        </View>

        {activeCooldowns.length > 0 ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="Clock"
            title={activeCooldowns
              .map((entry) =>
                t("badgeCooldown", {
                  pool: t(`cooldownPool.${entry.pool}`),
                  time: relative(entry.until, now, locale),
                }),
              )
              .join(" · ")}
            action={
              <Button
                colors={colors}
                size="sm"
                variant="secondary"
                icon="Play"
                label={t("clearCooldown")}
                loading={busy === "clearCooldown"}
                disabled={isBusy}
                onPress={() => triggerAction("clearCooldown")}
              />
            }
          />
        ) : null}

        {!isProfile && duplicateProfileLabel ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="Copy"
            title={t("callout.systemDuplicateTitle", { label: duplicateProfileLabel })}
            action={
              canHideSystem ? (
                <Button
                  colors={colors}
                  size="sm"
                  variant="secondary"
                  icon="EyeOff"
                  label={t("action.hideCard")}
                  loading={busy === "hideSystem"}
                  disabled={isBusy}
                  onPress={() => triggerAction("hideSystem")}
                />
              ) : undefined
            }
          />
        ) : null}

        {!account.usable ? (
          <Callout colors={colors} tone="warning" icon="ShieldAlert" title={t("callout.unusableTitle")}>
            {account.statusDetail ? <Muted colors={colors}>{account.statusDetail}</Muted> : null}
          </Callout>
        ) : account.status === "signed-out" ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="LogIn"
            title={t("callout.signedOutTitle")}
            action={
              isProfile ? (
                <Button
                  colors={colors}
                  variant="primary"
                  size="sm"
                  icon="LogIn"
                  label={t("action.signIn")}
                  disabled={isBusy}
                  onPress={() => triggerAction("signIn")}
                />
              ) : undefined
            }
          >
            {isProfile ? null : <Muted colors={colors}>{t("callout.systemSignedOutBody")}</Muted>}
          </Callout>
        ) : account.status === "error" ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={t("callout.errorTitle")}>
            {account.statusDetail ? <Muted colors={colors}>{account.statusDetail}</Muted> : null}
          </Callout>
        ) : null}

        {signedIn && account.quota ? (
          <>
            <Divider colors={colors} />
            {account.quota.length === 0 ? (
              <Muted colors={colors}>{t("noQuota")}</Muted>
            ) : (
              <View style={{ gap: space.lg }}>
                {account.quota.map((group) => (
                  <QuotaGroupView
                    key={group.name}
                    visual={visual}
                    group={group}
                    now={now}
                    locale={locale}
                    compact={compact}
                    weeklyEstimates={weeklyEstimates}
                  />
                ))}
              </View>
            )}
          </>
        ) : null}

        {/* Auto margin pins the footer to the bottom of an equal-height card without an extra gap. */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: "auto", paddingTop: space.xs }}>
          <View style={{ flex: 1 }}>
            <Muted colors={colors} small>
              {justChecked
                ? t("checkedJustNow")
                : account.checkedAt
                  ? t("checked", { time: relative(account.checkedAt, now, locale) })
                  : t("neverChecked")}
            </Muted>
          </View>
          <IconButton
            colors={colors}
            icon="RefreshCw"
            label={t("action.refresh")}
            loading={busy === "refresh"}
            disabled={isBusy}
            onPress={() => triggerAction("refresh")}
          />
        </View>
      </View>
      {menuOpen && !useModalMenu ? (
        <Pressable
          accessible={false}
          focusable={false}
          onPress={toggleMenu}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 10 }}
        />
      ) : null}
      {menuOpen ? (
        <Menu
          visual={visual}
          modalColors={modalColors}
          title={name}
          useModal={useModalMenu}
          items={menuItems}
          onClose={toggleMenu}
          onSelect={triggerAction}
        />
      ) : null}
    </ConsoleCard>
  );
});
