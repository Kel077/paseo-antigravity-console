import { useRpc, useTranslation, type PluginScreenParams, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  CONSOLE_THEME_IDS,
  DEFAULT_CONSOLE_THEME,
  SYSTEM_ACCOUNT_ID,
  accountRemovalPreviewRpc,
  clearCooldownRpc,
  createAccountRpc,
  moveAccountRpc,
  refreshAccountsRpc,
  removeAccountRpc,
  renameAccountRpc,
  setAccountOptionsRpc,
  setBackgroundRefreshRpc,
  setConsoleThemeRpc,
  setDefaultAccountRpc,
  setFallbackRpc,
  setHiddenUiRpc,
  setSystemHiddenRpc,
  signOutAccountRpc,
  type AccountRemovalPreview,
  type AccountSummary,
  type BackgroundRefreshMode,
  type ConsoleThemeId,
  type DefaultAccountId,
  type FallbackStrategy,
  type HiddenUi,
  type WeeklyPoolEstimate,
} from "../shared/contracts";
import { AccountCard, type CardAction } from "./AccountCard";
import type { AgentObservation } from "./agents";
import { focusConversationIdFromParams } from "./bottom/navigation";
import { resolveConsoleTheme, type ConsoleVisualTheme } from "./consoleThemes";
import {
  AccountAgentsDialog,
  ConfirmHideSystem,
  ConfirmRemove,
  ConfirmSignOut,
  NameDialog,
  NoteDialog,
  RecoverFilesDialog,
  RoutingPreviewDialog,
  WorkspaceDefaultsDialog,
} from "./dialogs";
import { displayLabel } from "./labels";
import { antigravityLogoSvg } from "./logo";
import { errorMessage, messages } from "./messages";
import { OrchestratorRows } from "./orchestrator";
import { SignIn } from "./signIn";
import { UsageSection } from "./stats";
import { font, mono, radius, space, tint, type Colors } from "./theme";
import {
  Avatar,
  Button,
  Callout,
  ConsoleSectionHeader,
  ConsoleSelect,
  ConsoleSettingsCard,
  ConsoleSettingsRow,
  ConsoleSwitch,
  Muted,
} from "./ui";
import { useAccounts } from "./useAccounts";

const EMPTY_ACCOUNTS: readonly AccountSummary[] = [];

type Dialog =
  | { kind: "add" }
  | { kind: "rename"; account: AccountSummary }
  | { kind: "editNote"; account: AccountSummary }
  | { kind: "remove"; account: AccountSummary }
  | { kind: "signOut"; account: AccountSummary }
  | { kind: "signIn"; account: AccountSummary }
  | { kind: "recoverFiles"; account: AccountSummary }
  | { kind: "manageAgents"; account: AccountSummary }
  | { kind: "hideSystem"; preview: AccountRemovalPreview }
  | { kind: "routingPreview" }
  | { kind: "workspaceDefaults" };

/** One compact row: logo, title with a muted status line, then Refresh and Add. */
function ConsoleHeader({
  visual,
  compact,
  summary,
  refreshing,
  onRefresh,
  onAdd,
}: {
  visual: ConsoleVisualTheme;
  compact: boolean;
  summary: string | null;
  refreshing: boolean;
  onRefresh(): void;
  onAdd(): void;
}) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? space.md : space.lg }}>
      <Avatar colors={colors} label="A" logo={antigravityLogoSvg("header")} size={compact ? 36 : 42} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={{ fontSize: compact ? 18 : 20, lineHeight: compact ? 24 : 26, fontWeight: "600", color: colors.foreground }}
        >
          {t("title")}
        </Text>
        {summary ? (
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted }}>
            {summary}
          </Text>
        ) : null}
      </View>
      <Button
        colors={colors}
        variant="secondary"
        icon="RefreshCw"
        label={compact ? "" : t("refreshAll")}
        accessibilityLabel={t("refreshAll")}
        loading={refreshing}
        onPress={onRefresh}
      />
      <Button
        colors={colors}
        variant="primary"
        icon="Plus"
        label={compact ? "" : t("add")}
        accessibilityLabel={t("add")}
        onPress={onAdd}
      />
    </View>
  );
}

function AddAccountCard({ visual, onAdd }: { visual: ConsoleVisualTheme; onAdd(): void }) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  return (
    <View
      style={{
        flexGrow: 1,
        minHeight: 160,
        borderWidth: 1,
        borderStyle: "dashed",
        borderColor: visual.borderStrong,
        borderRadius: radius.lg,
        padding: space.xl,
        alignItems: "center",
        justifyContent: "center",
        gap: space.md,
      }}
    >
      <View
        style={{
          width: 40,
          height: 40,
          borderRadius: 20,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tint(colors.foreground, 0.06),
        }}
      >
        <Icon name="UserPlus" size={18} color={colors.foregroundMuted} />
      </View>
      <Text style={{ ...font.heading, color: colors.foreground, textAlign: "center" }}>{t("empty.title")}</Text>
      <Button colors={colors} variant="primary" icon="Plus" label={t("add")} onPress={onAdd} />
    </View>
  );
}

function AccountsGrid({
  accounts,
  visual,
  modalColors,
  counts,
  busy,
  compact,
  useModalMenu,
  cardWidth,
  gap,
  openMenuId,
  showAddTile,
  canHideSystem,
  duplicateProfileLabel,
  weeklyEstimatesByEmail,
  onCloseMenu,
  onToggleMenu,
  onAction,
  onAdd,
}: {
  accounts: readonly AccountSummary[];
  visual: ConsoleVisualTheme;
  modalColors: Colors;
  counts: ReadonlyMap<string, number> | null;
  busy: Readonly<Record<string, CardAction | null>>;
  compact: boolean;
  useModalMenu: boolean;
  cardWidth: number;
  gap: number;
  openMenuId: string | null;
  showAddTile: boolean;
  canHideSystem: boolean;
  duplicateProfileLabel: string | null;
  weeklyEstimatesByEmail: Readonly<Record<string, readonly WeeklyPoolEstimate[]>>;
  onCloseMenu(): void;
  onToggleMenu(accountId: string): void;
  onAction(account: AccountSummary, action: CardAction): void;
  onAdd(): void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap, zIndex: openMenuId && !useModalMenu ? 60 : 0 }}>
      {openMenuId && !useModalMenu ? (
        <Pressable
          accessible={false}
          focusable={false}
          onPress={onCloseMenu}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 500 }}
        />
      ) : null}
      {accounts.map((account, index) => {
        const isOpen = openMenuId === account.id;
        return (
          <View
            key={account.id}
            style={{
              width: cardWidth || "100%",
              alignSelf: "stretch",
              zIndex: isOpen ? 1000 : accounts.length - index,
            }}
          >
            <AccountCard
              account={account}
              visual={visual}
              modalColors={modalColors}
              count={counts ? (counts.get(account.id) ?? 0) : undefined}
              now={now}
              busy={busy[account.id] ?? null}
              compact={compact}
              canMoveUp={index > 0}
              canMoveDown={index < accounts.length - 1}
              canHideSystem={account.kind === "system" ? canHideSystem : false}
              duplicateProfileLabel={account.kind === "system" ? duplicateProfileLabel : null}
              menuOpen={isOpen}
              weeklyEstimates={
                account.status === "signed-in" && account.email
                  ? weeklyEstimatesByEmail[account.email.trim().toLowerCase()]
                  : undefined
              }
              onToggleMenu={onToggleMenu}
              onAction={onAction}
            />
          </View>
        );
      })}
      {showAddTile ? (
        <View style={{ width: cardWidth || "100%", alignSelf: "stretch" }}>
          <AddAccountCard visual={visual} onAdd={onAdd} />
        </View>
      ) : null}
    </View>
  );
}

function ManageAgentsDialogHost({
  colors,
  account,
  accounts,
  observation,
  onOpenAgent,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  accounts: readonly AccountSummary[];
  observation: AgentObservation;
  onOpenAgent?: (agentId: string) => void;
  onClose(): void;
}) {
  const members = useSyncExternalStore(observation.subscribe, observation.members);
  const filtered = useMemo(
    () => members.filter((member) => member.account === account.id),
    [members, account.id],
  );
  return (
    <AccountAgentsDialog
      colors={colors}
      account={account}
      accounts={accounts}
      agents={filtered}
      onOpenAgent={onOpenAgent}
      onClose={onClose}
    />
  );
}

export function AccountsScreen({ theme, layout, navigation, host, observation, params }: PluginSurfaceProps & { observation: AgentObservation; params?: PluginScreenParams }) {
  const focusConversationId = focusConversationIdFromParams(params);
  const { colors } = theme;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const { data, error, accept, refetch } = useAccounts();
  const cache = useQueryClient();
  const wasRefreshing = useRef(false);
  useEffect(() => {
    if (wasRefreshing.current && data && !data.refreshing) {
      void cache.invalidateQueries({ queryKey: ["antigravity-accounts", "stats"] });
    }
    wasRefreshing.current = Boolean(data?.refreshing);
  }, [cache, data?.refreshing]);
  const counts = useSyncExternalStore(observation.subscribe, observation.counts);
  const create = useRpc(createAccountRpc);
  const refresh = useRpc(refreshAccountsRpc);
  const rename = useRpc(renameAccountRpc);
  const move = useRpc(moveAccountRpc);
  const setOptions = useRpc(setAccountOptionsRpc);
  const clearCooldown = useRpc(clearCooldownRpc);
  const remove = useRpc(removeAccountRpc);
  const setDefault = useRpc(setDefaultAccountRpc);
  const setFallback = useRpc(setFallbackRpc);
  const setBackgroundRefresh = useRpc(setBackgroundRefreshRpc);
  const saveConsoleTheme = useRpc(setConsoleThemeRpc);
  const setHiddenUi = useRpc(setHiddenUiRpc);
  const setSystemHidden = useRpc(setSystemHiddenRpc);
  const removalPreview = useRpc(accountRemovalPreviewRpc);
  const signOut = useRpc(signOutAccountRpc);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, CardAction | null>>({});
  const [hidingSystem, setHidingSystem] = useState(false);
  const hidingSystemRef = useRef(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [weeklyEstimatesByEmail, setWeeklyEstimatesByEmail] = useState<
    Readonly<Record<string, readonly WeeklyPoolEstimate[]>>
  >({});
  const [width, setWidth] = useState(0);
  const dialogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The picked theme paints at once; the daemon's copy catches up, and a failed save falls back to it.
  const [optimisticTheme, setOptimisticTheme] = useState<ConsoleThemeId | null>(null);
  const themeRequest = useRef(0);
  const visual = resolveConsoleTheme(optimisticTheme ?? data?.consoleTheme ?? DEFAULT_CONSOLE_THEME, colors);
  const canvas = visual.colors;

  useEffect(() => {
    return () => {
      if (dialogTimerRef.current) clearTimeout(dialogTimerRef.current);
    };
  }, []);

  const handleCloseMenu = useCallback(() => setOpenMenuId(null), []);
  const handleToggleMenu = useCallback((accountId: string) => {
    setOpenMenuId((current) => (current === accountId ? null : accountId));
  }, []);
  const handleAddDialog = useCallback(() => setDialog({ kind: "add" }), []);
  const changeTheme = useCallback(
    (theme: ConsoleThemeId) => {
      const request = ++themeRequest.current;
      setOptimisticTheme(theme);
      void saveConsoleTheme({ theme })
        .then((state) => {
          accept(state);
          if (themeRequest.current === request) setOptimisticTheme(null);
        })
        .catch((reason: unknown) => {
          if (themeRequest.current === request) setOptimisticTheme(null);
          toast.error(errorMessage(reason));
        });
    },
    [saveConsoleTheme, accept, toast],
  );

  const compact = layout.compact || (width > 0 && width < 560);
  const useModalMenu = compact || Platform.OS !== "web";
  const openMenuRef = useRef<string | null>(null);
  openMenuRef.current = openMenuId;

  const openDialog = useCallback((next: Dialog, fromClosingModal = false) => {
    if (dialogTimerRef.current) {
      clearTimeout(dialogTimerRef.current);
      dialogTimerRef.current = null;
    }
    if (fromClosingModal && Platform.OS !== "web") {
      dialogTimerRef.current = setTimeout(() => {
        dialogTimerRef.current = null;
        setDialog(next);
      }, 180);
      return;
    }
    setDialog(next);
  }, []);

  const updateHiddenUi = useCallback(
    (patch: Partial<HiddenUi>) => {
      void setHiddenUi(patch)
        .then(accept)
        .catch((reason: unknown) => toast.error(errorMessage(reason)));
    },
    [setHiddenUi, accept, toast],
  );

  const startHideSystem = useCallback(
    async (fromClosingModal = false) => {
      if (hidingSystemRef.current) return;
      hidingSystemRef.current = true;
      setHidingSystem(true);
      setBusy((current) => ({ ...current, [SYSTEM_ACCOUNT_ID]: "hideSystem" }));
      try {
        const preview = await removalPreview({ accountId: SYSTEM_ACCOUNT_ID });
        if (preview.activeAgents.length === 0 && preview.pendingInboundAgents.length === 0) {
          accept(await setSystemHidden({ hidden: true }));
        } else {
          openDialog({ kind: "hideSystem", preview }, fromClosingModal);
        }
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        hidingSystemRef.current = false;
        setHidingSystem(false);
        setBusy((current) => ({ ...current, [SYSTEM_ACCOUNT_ID]: null }));
      }
    },
    [removalPreview, setSystemHidden, accept, openDialog, toast],
  );

  const track = useCallback(
    async (accountId: string, action: CardAction, task: () => Promise<void>) => {
      setBusy((current) => ({ ...current, [accountId]: action }));
      try {
        await task();
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        setBusy((current) => ({ ...current, [accountId]: null }));
      }
    },
    [toast],
  );

  const onAction = useCallback(
    (account: AccountSummary, action: CardAction) => {
      const wasModalMenuOpen = Boolean(openMenuRef.current) && useModalMenu;
      setOpenMenuId(null);
      const input = { accountId: account.id };
      switch (action) {
        case "refresh":
          return void track(account.id, action, async () => {
            accept(await refresh({ accountId: account.id, async: true }));
          });
        case "makeDefault":
          return void track(account.id, action, async () => {
            accept(await setDefault(input));
          });
        case "moveUp":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "up" }));
          });
        case "moveDown":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "down" }));
          });
        case "toggleFallback":
          return void track(account.id, action, async () => {
            accept(await setOptions({ accountId: account.id, fallbackEnabled: !account.fallbackEnabled }));
          });
        case "clearCooldown":
          return void track(account.id, action, async () => {
            accept(await clearCooldown(input));
            toast.show(t("cooldownCleared", { label: displayLabel(account.label, t, account.kind) }), { variant: "success" });
          });
        case "signOut":
          return openDialog({ kind: "signOut", account }, wasModalMenuOpen);
        case "rename":
          return openDialog({ kind: "rename", account }, wasModalMenuOpen);
        case "editNote":
          return openDialog({ kind: "editNote", account }, wasModalMenuOpen);
        case "remove":
          return openDialog({ kind: "remove", account }, wasModalMenuOpen);
        case "signIn":
          return openDialog({ kind: "signIn", account }, wasModalMenuOpen);
        case "recoverFiles":
          return openDialog({ kind: "recoverFiles", account }, wasModalMenuOpen);
        case "manageAgents":
          return openDialog({ kind: "manageAgents", account }, wasModalMenuOpen);
        case "hideSystem":
          return void startHideSystem(wasModalMenuOpen);
      }
    },
    [useModalMenu, track, accept, refresh, setDefault, move, setOptions, clearCooldown, toast, t, openDialog, startHideSystem],
  );

  const padding = compact ? space.lg : space.xxl;
  const gap = compact ? space.md : space.lg;
  const contentWidth = Math.min(Math.max(width - padding * 2, 0), 980);
  const columns = contentWidth >= 820 ? 2 : 1;
  const cardWidth = columns === 2 ? (contentWidth - gap) / 2 : contentWidth;
  const profiles = data?.accounts.filter((account) => account.kind === "profile") ?? [];
  const duplicateProfile = data?.systemDuplicateOf
    ? data.accounts.find((account) => account.id === data.systemDuplicateOf)
    : undefined;
  const duplicateProfileLabel = duplicateProfile
    ? displayLabel(duplicateProfile.label, t, duplicateProfile.kind)
    : null;
  const fallback =
    data && data.defaultAccountId !== AUTO_ACCOUNT_ID
      ? data.accounts.find((account) => account.id === data.defaultAccountId)
      : undefined;
  const resolvedAutoAccount =
    data && data.defaultAccountId === AUTO_ACCOUNT_ID && data.resolvedDefaultAccountId
      ? data.accounts.find((account) => account.id === data.resolvedDefaultAccountId)
      : undefined;
  const defaultUnavailable =
    fallback && fallback.kind === "profile" && (!fallback.usable || fallback.status === "signed-out");
  const openAgent = useMemo(
    () =>
      navigation?.openAgent
        ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id })
        : undefined,
    [navigation, host.id],
  );
  // An odd number of cards leaves room for the add tile beside the last one.
  const showAddTile = data !== undefined && (profiles.length === 0 || (columns === 2 && data.accounts.length % 2 === 1));
  const online = data?.accounts.filter((account) => account.usable && account.status === "signed-in").length ?? 0;
  const route = data
    ? data.defaultAccountId === AUTO_ACCOUNT_ID
      ? t("console.routeAuto", { strategy: t(`console.strategy.${data.fallback.strategy}`) })
      : fallback
        ? t("console.routeFixed", { label: displayLabel(fallback.label, t, fallback.kind) })
        : null
    : null;
  const summary = data
    ? [t("console.signedIn", { online, total: data.accounts.length }), route].filter(Boolean).join(" · ")
    : null;

  return (
    <View style={{ flex: 1, backgroundColor: canvas.surface0 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        indicatorStyle={visual.isDark ? "white" : "black"}
        contentContainerStyle={{ padding, alignItems: "center" }}
      >
        {openMenuId && !useModalMenu ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("dialog.close")}
            onPress={() => setOpenMenuId(null)}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 1 }}
          />
        ) : null}
        <View
          style={{
            width: contentWidth || "100%",
            maxWidth: 980,
            gap: compact ? space.xxl : space.xxxl,
            zIndex: openMenuId && !useModalMenu ? 2 : 0,
          }}
        >
          {/* React Native Web gives each View its own stacking context (z-index: 0). Layer
              non-accessible dismiss Pressables at each ancestor so clicks outside the menu close
              it while menu items stay on top. */}
          {openMenuId && !useModalMenu ? (
            <Pressable
              accessible={false}
              focusable={false}
              onPress={() => setOpenMenuId(null)}
              style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 15 }}
            />
          ) : null}
          <ConsoleHeader
            visual={visual}
            compact={compact}
            summary={summary}
            refreshing={refreshingAll || Boolean(data?.refreshing)}
            onRefresh={() => {
              setOpenMenuId(null);
              setRefreshingAll(true);
              void cache.invalidateQueries({ queryKey: ["antigravity-accounts", "stats"] });
              void refresh({ async: true })
                .then(accept)
                .catch((reason: unknown) => toast.error(errorMessage(reason)))
                .finally(() => setRefreshingAll(false));
            }}
            onAdd={() => {
              setOpenMenuId(null);
              setDialog({ kind: "add" });
            }}
          />

          {error ? (
            <Callout
              colors={canvas}
              tone="danger"
              icon="CircleAlert"
              title={error.message}
              action={<Button colors={canvas} size="sm" label={t("retry")} onPress={() => void refetch()} />}
            />
          ) : null}
          {data && data.problems.length > 0 ? (
            <Callout colors={canvas} tone="warning" icon="TriangleAlert" title={t("hostProblems")}>
              {data.problems.map((problem) => (
                <Muted key={problem} colors={canvas}>
                  {problem}
                </Muted>
              ))}
            </Callout>
          ) : null}

          {contentWidth > 0 ? (
            <UsageSection
              visual={visual}
              modalColors={colors}
              width={contentWidth}
              compact={compact}
              accounts={data?.accounts ?? EMPTY_ACCOUNTS}
              focusConversationId={focusConversationId}
              onOpenAgent={openAgent}
              onWeeklyEstimatesChange={setWeeklyEstimatesByEmail}
            />
          ) : null}

          {!data && !error ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.xl, alignSelf: "center" }}>
              <ActivityIndicator color={canvas.accent} />
              <Muted colors={canvas}>{t("loading")}</Muted>
            </View>
          ) : null}

          {data ? (
            <View style={{ gap: space.md, zIndex: openMenuId && !useModalMenu ? 20 : 0 }}>
              {openMenuId && !useModalMenu ? (
                <Pressable
                  accessible={false}
                  focusable={false}
                  onPress={handleCloseMenu}
                  style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 50 }}
                />
              ) : null}
              <ConsoleSectionHeader visual={visual} title={t("accountsHeading")} count={data.accounts.length} />
              <AccountsGrid
                accounts={data.accounts}
                visual={visual}
                modalColors={colors}
                counts={counts}
                busy={busy}
                compact={compact}
                useModalMenu={useModalMenu}
                cardWidth={cardWidth}
                gap={gap}
                openMenuId={openMenuId}
                showAddTile={showAddTile}
                canHideSystem={data.canHideSystem}
                duplicateProfileLabel={duplicateProfileLabel}
                weeklyEstimatesByEmail={weeklyEstimatesByEmail}
                onCloseMenu={handleCloseMenu}
                onToggleMenu={handleToggleMenu}
                onAction={onAction}
                onAdd={handleAddDialog}
              />
            </View>
          ) : null}

          {data ? (
            <View style={{ gap: space.md }}>
              <ConsoleSectionHeader visual={visual} title={t("settingsHeading")} />
              <ConsoleSettingsCard visual={visual}>
                <ConsoleSettingsRow
                  visual={visual}
                  first
                  label={t("overview.default")}
                  hint={
                    data.defaultAccountId === AUTO_ACCOUNT_ID
                      ? resolvedAutoAccount
                        ? t("auto.resolvedHint", {
                            label: displayLabel(resolvedAutoAccount.label, t, resolvedAutoAccount.kind),
                          })
                        : t("auto.noEligible")
                      : undefined
                  }
                >
                  <ConsoleSelect<string>
                    colors={canvas}
                    modalColors={colors}
                    title={t("overview.default")}
                    value={data.defaultAccountId}
                    options={[
                      { value: AUTO_ACCOUNT_ID, label: t("auto.option") },
                      ...data.accounts
                        .filter((account) => account.usable || account.id === data.defaultAccountId)
                        .map((account) => ({ value: account.id, label: displayLabel(account.label, t, account.kind) })),
                    ]}
                    onValueChange={(accountId) => {
                      void setDefault({ accountId: accountId as DefaultAccountId })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow visual={visual} label={t("settings.fallback")}>
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.fallback")}
                    value={data.fallback.enabled}
                    onValueChange={(enabled) => {
                      void setFallback({ enabled })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow visual={visual} label={t("settings.retries")} disabled={!data.fallback.enabled}>
                  <ConsoleSelect
                    colors={canvas}
                    modalColors={colors}
                    title={t("settings.retries")}
                    disabled={!data.fallback.enabled}
                    value={String(data.fallback.retries)}
                    options={[0, 1, 2, 3].map((count) => ({
                      value: String(count),
                      label: count === 0 ? t("settings.retryNone") : t("settings.retryCount", { count }),
                    }))}
                    onValueChange={(value) => {
                      void setFallback({ retries: Number(value) })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.strategy")}
                  disabled={!data.fallback.enabled && data.defaultAccountId !== AUTO_ACCOUNT_ID}
                >
                  <ConsoleSelect<FallbackStrategy>
                    colors={canvas}
                    modalColors={colors}
                    title={t("settings.strategy")}
                    disabled={!data.fallback.enabled && data.defaultAccountId !== AUTO_ACCOUNT_ID}
                    value={data.fallback.strategy}
                    options={[
                      { value: "order", label: t("settings.strategyOrder") },
                      { value: "quota", label: t("settings.strategyQuota") },
                      { value: "reset", label: t("settings.strategyReset") },
                    ]}
                    onValueChange={(strategy) => {
                      void setFallback({ strategy })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.preemptive")}
                  hint={t("settings.preemptiveHint")}
                  disabled={!data.fallback.enabled}
                >
                  <ConsoleSelect
                    colors={canvas}
                    modalColors={colors}
                    title={t("settings.preemptive")}
                    disabled={!data.fallback.enabled}
                    value={String(data.fallback.preemptiveThreshold)}
                    options={[
                      { value: "0", label: t("settings.preemptiveOff") },
                      { value: "0.05", label: t("settings.preemptivePct", { pct: 5 }) },
                      { value: "0.1", label: t("settings.preemptivePct", { pct: 10 }) },
                      { value: "0.15", label: t("settings.preemptivePct", { pct: 15 }) },
                      { value: "0.2", label: t("settings.preemptivePct", { pct: 20 }) },
                    ]}
                    onValueChange={(value) => {
                      void setFallback({ preemptiveThreshold: Number(value) })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.backgroundRefresh")}
                  hint={t("settings.backgroundRefreshHint")}
                >
                  <ConsoleSelect<BackgroundRefreshMode>
                    colors={canvas}
                    modalColors={colors}
                    title={t("settings.backgroundRefresh")}
                    value={data.backgroundRefresh}
                    options={[
                      { value: "all", label: t("settings.backgroundRefreshAll") },
                      { value: "active", label: t("settings.backgroundRefreshActive") },
                      { value: "manual", label: t("settings.backgroundRefreshManual") },
                    ]}
                    onValueChange={(mode) => {
                      void setBackgroundRefresh({ mode })
                        .then(accept)
                        .catch((reason: unknown) => toast.error(errorMessage(reason)));
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("workspaceDefaults.row")}
                  hint={
                    Object.keys(data.workspaceDefaults ?? {}).length > 0
                      ? t("workspaceDefaults.configured", {
                          count: Object.keys(data.workspaceDefaults ?? {}).length,
                        })
                      : t("workspaceDefaults.noneConfigured")
                  }
                >
                  <Button
                    colors={canvas}
                    size="sm"
                    variant="secondary"
                    icon="FolderCog"
                    label={t("workspaceDefaults.manage")}
                    onPress={() => setDialog({ kind: "workspaceDefaults" })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow visual={visual} label={t("routing.previewRow")} hint={t("routing.previewRowHint")}>
                  <Button
                    colors={canvas}
                    size="sm"
                    variant="secondary"
                    icon="GitBranch"
                    label={t("routing.previewButton")}
                    onPress={() => setDialog({ kind: "routingPreview" })}
                  />
                </ConsoleSettingsRow>
                <OrchestratorRows visual={visual} modalColors={colors} accounts={data.accounts} />
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showSystemCard")}
                  hint={
                    !data.systemHidden && !data.canHideSystem
                      ? t("settings.showSystemCardDisabledHint")
                      : t("settings.showSystemCardHint")
                  }
                  disabled={!data.systemHidden && !data.canHideSystem}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showSystemCard")}
                    value={!data.systemHidden}
                    disabled={hidingSystem || (!data.systemHidden && !data.canHideSystem)}
                    onValueChange={(shown) => {
                      if (shown) {
                        if (hidingSystemRef.current) return;
                        hidingSystemRef.current = true;
                        setHidingSystem(true);
                        void setSystemHidden({ hidden: false })
                          .then(accept)
                          .catch((reason: unknown) => toast.error(errorMessage(reason)))
                          .finally(() => {
                            hidingSystemRef.current = false;
                            setHidingSystem(false);
                          });
                      } else {
                        void startHideSystem(false);
                      }
                    }}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showAccountPill")}
                  hint={t("settings.showAccountPillHint")}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showAccountPill")}
                    value={!data.hiddenUi.account}
                    onValueChange={(shown) => updateHiddenUi({ account: !shown })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showContextPill")}
                  hint={t("settings.showContextPillHint")}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showContextPill")}
                    value={!data.hiddenUi.context}
                    onValueChange={(shown) => updateHiddenUi({ context: !shown })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showNativeContext")}
                  hint={t("settings.showNativeContextHint")}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showNativeContext")}
                    value={!data.hiddenUi.nativeContext}
                    onValueChange={(shown) => updateHiddenUi({ nativeContext: !shown })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showSpeedItem")}
                  hint={t("settings.showSpeedItemHint")}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showSpeedItem")}
                    value={!data.hiddenUi.speed}
                    onValueChange={(shown) => updateHiddenUi({ speed: !shown })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow
                  visual={visual}
                  label={t("settings.showSidebarUsage")}
                  hint={t("settings.showSidebarUsageHint")}
                >
                  <ConsoleSwitch
                    visual={visual}
                    label={t("settings.showSidebarUsage")}
                    value={!data.hiddenUi.sidebarUsage}
                    onValueChange={(shown) => updateHiddenUi({ sidebarUsage: !shown })}
                  />
                </ConsoleSettingsRow>
                <ConsoleSettingsRow visual={visual} label={t("overview.cli")} hint={data.agyPath ?? undefined}>
                  <Text style={{ ...font.small, fontFamily: mono, color: data.agyPath ? canvas.foreground : canvas.statusWarning }}>
                    {data.agyPath ? t("overview.cliValue", { version: data.agyVersion ?? "?" }) : t("overview.cliMissing")}
                  </Text>
                </ConsoleSettingsRow>
                <ConsoleSettingsRow visual={visual} label={t("console.theme")} hint={t("console.themeHint")}>
                  <ConsoleSelect<ConsoleThemeId>
                    colors={canvas}
                    modalColors={colors}
                    title={t("console.theme")}
                    value={visual.id}
                    options={CONSOLE_THEME_IDS.map((id) => ({
                      value: id,
                      label: t(`console.themes.${id}.name`),
                      description: t(`console.themes.${id}.description`),
                    }))}
                    onValueChange={changeTheme}
                  />
                </ConsoleSettingsRow>
              </ConsoleSettingsCard>
              {defaultUnavailable && fallback ? (
                <Callout
                  colors={canvas}
                  tone="warning"
                  icon="TriangleAlert"
                  title={t(
                    data.systemHidden ? "overview.defaultUnavailableHidden" : "overview.defaultUnavailable",
                    { label: displayLabel(fallback.label, t, fallback.kind) },
                  )}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      </ScrollView>

      {dialog?.kind === "add" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.addTitle")}
          initial=""
          confirmLabel={t("dialog.continue")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            const result = await create({ label });
            accept(result.state);
            if (Platform.OS !== "web") {
              setDialog(null);
              openDialog({ kind: "signIn", account: result.account }, true);
            } else {
              setDialog({ kind: "signIn", account: result.account });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.renameTitle")}
          initial={displayLabel(dialog.account.label, t, dialog.account.kind)}
          confirmLabel={t("dialog.save")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            accept(await rename({ accountId: dialog.account.id, label }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "editNote" ? (
        <NoteDialog
          colors={colors}
          accountLabel={displayLabel(dialog.account.label, t, dialog.account.kind)}
          initial={dialog.account.note ?? ""}
          onClose={() => setDialog(null)}
          onSubmit={async (note) => {
            accept(await setOptions({ accountId: dialog.account.id, note }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "remove" ? (
        <ConfirmRemove
          colors={colors}
          accountId={dialog.account.id}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          onMigrateFirst={() => {
            const target = dialog.account;
            openDialog({ kind: "manageAgents", account: target }, Platform.OS !== "web");
          }}
          onClose={() => setDialog(null)}
          onConfirm={async (force) => {
            const { state, moved } = await remove({ accountId: dialog.account.id, ...(force ? { force: true } : {}) });
            accept(state);
            setDialog(null);
            if (moved) {
              toast.show(t("dialog.removedMoved", { count: moved.items.length, folder: moved.folder }), {
                variant: "success",
                durationMs: 8000,
              });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "signOut" ? (
        <ConfirmSignOut
          colors={colors}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          activeCount={counts?.get(dialog.account.id) ?? 0}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            accept(await signOut({ accountId: dialog.account.id }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "routingPreview" ? (
        <RoutingPreviewDialog colors={colors} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "workspaceDefaults" && data ? (
        <WorkspaceDefaultsDialog
          colors={colors}
          accounts={data.accounts}
          workspaceDefaults={data.workspaceDefaults ?? {}}
          onUpdated={accept}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "signIn" ? (
        <SignIn key={dialog.account.id} account={dialog.account} colors={colors} accept={accept} close={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "recoverFiles" ? (
        <RecoverFilesDialog colors={colors} account={dialog.account} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "manageAgents" && data ? (
        <ManageAgentsDialogHost
          colors={colors}
          account={dialog.account}
          accounts={data.accounts}
          observation={observation}
          onOpenAgent={openAgent}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "hideSystem" && data ? (
        <ConfirmHideSystem
          colors={colors}
          preview={dialog.preview}
          accounts={data.accounts}
          preferredTargetId={data.systemDuplicateOf}
          onHidden={(state) => {
            accept(state);
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </View>
  );
}
