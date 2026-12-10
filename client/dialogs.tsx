import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SettingsSelect, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  RECOVERY_FOLDER_NAME,
  SYSTEM_ACCOUNT_ID,
  accountRemovalPreviewRpc,
  migrateAccountAgentsRpc,
  recoverSavedFilesRpc,
  routingPreviewRpc,
  savedFilesRpc,
  setSystemHiddenRpc,
  setWorkspaceDefaultAccountRpc,
  type AccountRemovalPreview,
  type AccountSummary,
  type AccountsState,
  type DefaultAccountId,
  type RoutingDecision,
  type SavedFiles,
} from "../shared/contracts";
import type { ObservedAgent } from "./agents";
import { percent, relative } from "./format";
import { displayLabel, shortPlan } from "./labels";
import { errorMessage, messages } from "./messages";
import { font, mono, radius, space, tabular, tint, type Colors } from "./theme";
import { Badge, Button, Callout, Divider, Muted } from "./ui";

export function NameDialog({
  colors,
  title,
  body,
  initial,
  confirmLabel,
  onSubmit,
  onClose,
}: {
  colors: Colors;
  title: string;
  body?: string;
  initial: string;
  confirmLabel: string;
  onSubmit(name: string): Promise<void>;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const valid = name.trim().length > 0 && name.trim() !== initial.trim();

  async function save() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(name.trim());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={title} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        {body ? <Muted colors={colors}>{body}</Muted> : null}
        <View style={{ gap: space.xs + 2 }}>
          <Text style={{ ...font.small, fontWeight: "500", color: colors.foreground }}>{t("dialog.name")}</Text>
          <TextInput
            accessibilityLabel={t("dialog.name")}
            autoFocus
            maxLength={40}
            value={name}
            editable={!busy}
            onChangeText={setName}
            onSubmitEditing={() => void save()}
            placeholder={t("dialog.namePlaceholder")}
            placeholderTextColor={tint(colors.foregroundMuted, 0.7)}
            style={{
              ...font.body,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: radius.md,
              paddingHorizontal: space.md,
              paddingVertical: space.sm + 2,
            }}
          />
        </View>
        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button colors={colors} variant="primary" label={confirmLabel} loading={busy} disabled={!valid} onPress={() => void save()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Modal to set or clear a short note/tag on any account (system or profile). */
export function NoteDialog({
  colors,
  accountLabel,
  initial,
  onSubmit,
  onClose,
}: {
  colors: Colors;
  accountLabel: string;
  initial: string;
  onSubmit(note: string | null): Promise<void>;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const [note, setNote] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = note.trim() !== initial.trim();

  async function save(next: string | null) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(next && next.trim().length > 0 ? next.trim() : null);
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={t("dialog.noteTitle", { label: accountLabel })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <Muted colors={colors}>{t("dialog.noteHint")}</Muted>
        <View style={{ gap: space.xs + 2 }}>
          <Text style={{ ...font.small, fontWeight: "500", color: colors.foreground }}>{t("dialog.noteLabel")}</Text>
          <TextInput
            accessibilityLabel={t("dialog.noteLabel")}
            autoFocus
            maxLength={80}
            value={note}
            editable={!busy}
            onChangeText={setNote}
            onSubmitEditing={() => void save(note)}
            placeholder={t("dialog.notePlaceholder")}
            placeholderTextColor={tint(colors.foregroundMuted, 0.7)}
            style={{
              ...font.body,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: radius.md,
              paddingHorizontal: space.md,
              paddingVertical: space.sm + 2,
            }}
          />
        </View>
        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          {initial.trim().length > 0 ? (
            <Button
              colors={colors}
              variant="ghost"
              label={t("dialog.noteClear")}
              disabled={busy}
              onPress={() => void save(null)}
            />
          ) : null}
          <View style={{ flex: 1 }} />
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button
            colors={colors}
            variant="primary"
            label={t("dialog.save")}
            loading={busy}
            disabled={!changed}
            onPress={() => void save(note)}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Names shown in the Remove / Recover dialog before "and N more". */
const SHOWN_FILES = 6;

function SavedList({ colors, items }: { colors: Colors; items: string[] }) {
  const { t } = useTranslation(messages);
  // "and 1 more" takes the same line the last name would.
  const shown = items.length > SHOWN_FILES + 1 ? items.slice(0, SHOWN_FILES) : items;
  const rest = items.length - shown.length;
  return (
    <View style={{ gap: space.xxs }}>
      {shown.map((item) => (
        <Text key={item} numberOfLines={1} style={{ ...font.caption, fontFamily: mono, color: colors.foregroundMuted }}>
          {item}
        </Text>
      ))}
      {rest > 0 ? <Muted colors={colors} small>{t("dialog.removeMore", { count: rest })}</Muted> : null}
    </View>
  );
}

export function ConfirmRemove({
  colors,
  accountId,
  label,
  onMigrateFirst,
  onConfirm,
  onClose,
}: {
  colors: Colors;
  accountId: string;
  label: string;
  onMigrateFirst?: () => void;
  onConfirm(force: boolean): Promise<void>;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const readPreview = useRpc(accountRemovalPreviewRpc);
  // null while checking; "unknown" when the preview failed (removal still moves local files).
  const [preview, setPreview] = useState<AccountRemovalPreview | "unknown" | null>(null);
  const [forceChecked, setForceChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setPreview(null);
    setForceChecked(false);
    readPreview({ accountId }).then(
      (result) => live && setPreview(result),
      () => live && setPreview("unknown"),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const activeAgents = preview && preview !== "unknown" ? preview.activeAgents : [];
  const runningCount = activeAgents.filter((agent) => agent.running).length;
  const pendingInbound = preview && preview !== "unknown" ? preview.pendingInboundAgents : [];
  const saved = preview && preview !== "unknown" ? preview.savedFiles : null;
  const requiresForce = activeAgents.length > 0;
  const canSubmit = preview !== null && (!requiresForce || forceChecked);

  return (
    <Modal open title={t("dialog.removeTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <Muted colors={colors}>{t("dialog.removeBody")}</Muted>

        {preview === null ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Muted colors={colors}>{t("loading")}</Muted>
          </View>
        ) : null}

        {activeAgents.length > 0 ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="TriangleAlert"
            title={t("dialog.removeActiveAgentsTitle", {
              total: activeAgents.length,
              running: runningCount,
            })}
            action={
              onMigrateFirst ? (
                <Button
                  colors={colors}
                  size="sm"
                  variant="secondary"
                  icon="ArrowLeftRight"
                  label={t("dialog.removeMigrateFirst")}
                  disabled={busy}
                  onPress={onMigrateFirst}
                />
              ) : undefined
            }
          >
            <View style={{ gap: 2 }}>
              {activeAgents.slice(0, 4).map((agent) => (
                <Text key={agent.id} numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                  {`${agent.title?.trim() || agent.id.slice(0, 12)} (${agent.running ? t("dialog.agentsRunning") : t("dialog.agentsIdle")})`}
                </Text>
              ))}
              {activeAgents.length > 4 ? (
                <Muted colors={colors} small>
                  {t("dialog.removeMore", { count: activeAgents.length - 4 })}
                </Muted>
              ) : null}
            </View>
          </Callout>
        ) : null}

        {pendingInbound.length > 0 ? (
          <Muted colors={colors} small>
            {t("dialog.removePendingInbound", { count: pendingInbound.length })}
          </Muted>
        ) : null}

        {/* The folder goes on a line of its own, so its spaces never split it. */}
        {preview === "unknown" ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="FolderInput"
            title={`${t("dialog.removeFilesUnknown")}\n~/${RECOVERY_FOLDER_NAME}`}
          />
        ) : saved && saved.items.length > 0 ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="FolderInput"
            title={`${t("dialog.removeFiles", { count: saved.items.length })}\n${saved.folder}`}
          >
            <SavedList colors={colors} items={saved.items} />
          </Callout>
        ) : null}

        {requiresForce ? (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: forceChecked }}
            disabled={busy}
            onPress={() => setForceChecked((current) => !current)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}
          >
            <Icon
              name={forceChecked ? "CheckSquare" : "Square"}
              size={16}
              color={forceChecked ? colors.statusDanger : colors.foregroundMuted}
            />
            <Text style={{ ...font.small, color: colors.foreground, flex: 1 }}>
              {t("dialog.removeForceAck")}
            </Text>
          </Pressable>
        ) : null}

        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button
            colors={colors}
            variant="danger"
            icon="Trash2"
            label={requiresForce ? t("dialog.removeForceConfirm") : t("dialog.removeConfirm")}
            loading={busy}
            disabled={!canSubmit}
            onPress={() => {
              setBusy(true);
              setError("");
              void onConfirm(requiresForce).catch((reason: unknown) => {
                setError(errorMessage(reason));
                setBusy(false);
              });
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Confirmation & migration modal before hiding the System sign-in card while agents still reference it. */
export function ConfirmHideSystem({
  colors,
  preview,
  accounts,
  preferredTargetId,
  onHidden,
  onClose,
}: {
  colors: Colors;
  preview: AccountRemovalPreview;
  accounts: readonly AccountSummary[];
  preferredTargetId: string | null;
  onHidden(state: AccountsState): void;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const migrate = useRpc(migrateAccountAgentsRpc);
  const setSystemHidden = useRpc(setSystemHiddenRpc);
  const activeAgents = preview.activeAgents;
  const runningCount = activeAgents.filter((agent) => agent.running).length;
  const pendingInbound = preview.pendingInboundAgents;
  const targets = useMemo(
    () =>
      accounts.filter(
        (entry) => entry.kind === "profile" && entry.usable && entry.status !== "signed-out",
      ),
    [accounts],
  );
  const defaultTarget =
    (preferredTargetId && targets.some((entry) => entry.id === preferredTargetId)
      ? preferredTargetId
      : targets[0]?.id) ?? "";
  const [targetId, setTargetId] = useState<string>(defaultTarget);
  const [busy, setBusy] = useState<"migrate" | "force" | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!targets.some((entry) => entry.id === targetId)) {
      setTargetId(defaultTarget);
    }
  }, [targets, targetId, defaultTarget]);

  async function onMigrateAndHide() {
    if (!targetId || busy !== null) return;
    setBusy("migrate");
    setError("");
    try {
      const result = await migrate({
        fromAccountId: SYSTEM_ACCOUNT_ID,
        toAccountId: targetId,
        mode: "after-turn",
      });
      const targetAccount = targets.find((entry) => entry.id === targetId);
      const summary = t("dialog.migrateDone", {
        label: displayLabel(result.targetLabel, t, targetAccount?.kind),
        switched: result.switched,
        scheduled: result.scheduled,
        skipped: result.skipped,
      });
      if (result.failed.length > 0) {
        const details = result.failed
          .slice(0, 3)
          .map((item) => `${item.title?.trim() || item.agentId.slice(0, 12)}: ${item.error}`)
          .join("\n");
        const message = `${summary} ${t("dialog.migrateFailed", { count: result.failed.length })}\n${details}`;
        toast.error(message);
        setError(message);
        setBusy(null);
        return;
      }
      const next = await setSystemHidden({ hidden: true, force: true });
      toast.show(summary, { variant: "success", durationMs: 6000 });
      onHidden(next);
    } catch (reason) {
      const message = errorMessage(reason);
      toast.error(message);
      setError(message);
      setBusy(null);
    }
  }

  async function onHideDirectly() {
    if (busy !== null) return;
    setBusy("force");
    setError("");
    try {
      const next = await setSystemHidden({ hidden: true, force: true });
      onHidden(next);
    } catch (reason) {
      const message = errorMessage(reason);
      toast.error(message);
      setError(message);
      setBusy(null);
    }
  }

  return (
    <Modal open title={t("dialog.hideSystemTitle")} onOpenChange={(open) => { if (!open && busy === null) onClose(); }}>
      <Modal.Content>
        <Muted colors={colors}>{t("dialog.hideSystemBody")}</Muted>

        {activeAgents.length > 0 ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="TriangleAlert"
            title={t("dialog.removeActiveAgentsTitle", {
              total: activeAgents.length,
              running: runningCount,
            })}
          >
            <View style={{ gap: 2 }}>
              {activeAgents.slice(0, 4).map((agent) => (
                <Text key={agent.id} numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                  {`${agent.title?.trim() || agent.id.slice(0, 12)} (${agent.running ? t("dialog.agentsRunning") : t("dialog.agentsIdle")})`}
                </Text>
              ))}
              {activeAgents.length > 4 ? (
                <Muted colors={colors} small>
                  {t("dialog.removeMore", { count: activeAgents.length - 4 })}
                </Muted>
              ) : null}
            </View>
          </Callout>
        ) : null}

        {pendingInbound.length > 0 ? (
          <Muted colors={colors} small>
            {t("dialog.removePendingInbound", { count: pendingInbound.length })}
          </Muted>
        ) : null}

        {activeAgents.length > 0 && targets.length > 0 ? (
          <SettingsSelect
            label={t("dialog.migrateTarget")}
            value={targetId}
            options={targets.map((entry) => {
              const name = displayLabel(entry.label, t, entry.kind);
              return {
                value: entry.id,
                label: [name, shortPlan(entry.plan, name)].filter(Boolean).join(" · "),
              };
            })}
            onValueChange={setTargetId}
            disabled={busy !== null}
          />
        ) : null}

        <Muted colors={colors} small>{t("dialog.hideSystemForceHint")}</Muted>

        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy !== null} onPress={onClose} />
          <Button
            colors={colors}
            variant="secondary"
            icon="EyeOff"
            label={t("dialog.hideSystemForce")}
            loading={busy === "force"}
            disabled={busy !== null}
            onPress={() => void onHideDirectly()}
          />
          {activeAgents.length > 0 && targets.length > 0 ? (
            <Button
              colors={colors}
              variant="primary"
              icon="ArrowLeftRight"
              label={t("dialog.hideSystemMigrateAndHide")}
              loading={busy === "migrate"}
              disabled={busy !== null || !targetId}
              onPress={() => void onMigrateAndHide()}
            />
          ) : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Confirmation modal before signing out a profile account. */
export function ConfirmSignOut({
  colors,
  label,
  activeCount,
  onConfirm,
  onClose,
}: {
  colors: Colors;
  label: string;
  activeCount: number;
  onConfirm(): Promise<void>;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <Modal open title={t("dialog.signOutTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <Muted colors={colors}>{t("dialog.signOutBody")}</Muted>
        {activeCount > 0 ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="TriangleAlert"
            title={t("dialog.signOutActiveWarn", { count: activeCount })}
          />
        ) : null}
        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.cancel")} disabled={busy} onPress={onClose} />
          <Button
            colors={colors}
            variant="danger"
            icon="LogOut"
            label={t("action.signOut")}
            loading={busy}
            onPress={() => {
              setBusy(true);
              setError("");
              void onConfirm().catch((reason: unknown) => {
                setError(errorMessage(reason));
                setBusy(false);
              });
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Shows files agents created directly in a profile HOME and lets the user move them out safely. */
export function RecoverFilesDialog({
  colors,
  account,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const listSaved = useRpc(savedFilesRpc);
  const recover = useRpc(recoverSavedFilesRpc);
  const [saved, setSaved] = useState<SavedFiles | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = displayLabel(account.label, t, account.kind);

  useEffect(() => {
    let live = true;
    setLoading(true);
    listSaved({ accountId: account.id }).then(
      (result) => {
        if (!live) return;
        setSaved(result);
        setLoading(false);
      },
      (reason: unknown) => {
        if (!live) return;
        setError(errorMessage(reason));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.id]);

  async function onRecover() {
    setBusy(true);
    setError("");
    try {
      const { moved } = await recover({ accountId: account.id });
      if (moved) {
        const copiedCount = moved.copied?.length ?? 0;
        const movedCount = Math.max(0, moved.items.length - copiedCount);
        const message =
          copiedCount === 0
            ? t("dialog.removedMoved", { count: moved.items.length, folder: moved.folder })
            : movedCount === 0
              ? t("dialog.recoverCopied", { count: copiedCount, folder: moved.folder })
              : t("dialog.recoverMixed", { moved: movedCount, copied: copiedCount, folder: moved.folder });
        toast.show(message, {
          variant: "success",
          durationMs: copiedCount > 0 ? 10_000 : 8000,
        });
      }
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={t("dialog.recoverTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        {loading ? (
          <Muted colors={colors}>{t("loading")}</Muted>
        ) : saved && saved.items.length > 0 ? (
          <>
            <Muted colors={colors}>{t("dialog.recoverBody")}</Muted>
            <Callout
              colors={colors}
              tone="neutral"
              icon="FolderInput"
              title={`${t("dialog.recoverFiles", { count: saved.items.length })}\n${saved.folder}`}
            >
              <SavedList colors={colors} items={saved.items} />
            </Callout>
          </>
        ) : !error ? (
          <Muted colors={colors}>{t("dialog.recoverEmpty")}</Muted>
        ) : null}
        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.close")} disabled={busy} onPress={onClose} />
          {saved && saved.items.length > 0 ? (
            <Button
              colors={colors}
              variant="primary"
              icon="FolderInput"
              label={t("dialog.recoverConfirm")}
              loading={busy}
              onPress={() => void onRecover()}
            />
          ) : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Lists active agents running on an account and offers one-click bulk migration to another account. */
export function AccountAgentsDialog({
  colors,
  account,
  accounts,
  agents,
  onOpenAgent,
  onClose,
}: {
  colors: Colors;
  account: AccountSummary;
  accounts: readonly AccountSummary[];
  agents: readonly ObservedAgent[];
  onOpenAgent?: (agentId: string) => void;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const migrate = useRpc(migrateAccountAgentsRpc);
  const label = displayLabel(account.label, t, account.kind);
  const targets = useMemo(
    () =>
      accounts.filter(
        (entry) => entry.id !== account.id && entry.usable && entry.status !== "signed-out",
      ),
    [accounts, account.id],
  );
  const [targetId, setTargetId] = useState<string>(targets[0]?.id ?? "");
  const [mode, setMode] = useState<"after-turn" | "idle-only" | "now">("after-turn");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!targets.some((entry) => entry.id === targetId)) {
      setTargetId(targets[0]?.id ?? "");
    }
  }, [targets, targetId]);

  async function onMigrate() {
    if (!targetId || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await migrate({
        fromAccountId: account.id,
        toAccountId: targetId,
        mode,
      });
      const targetAccount = targets.find((entry) => entry.id === targetId);
      const summary = t("dialog.migrateDone", {
        label: displayLabel(result.targetLabel, t, targetAccount?.kind),
        switched: result.switched,
        scheduled: result.scheduled,
        skipped: result.skipped,
      });
      if (result.failed.length > 0) {
        const details = result.failed
          .slice(0, 3)
          .map((item) => `${item.title?.trim() || item.agentId.slice(0, 12)}: ${item.error}`)
          .join("\n");
        setError(`${summary} ${t("dialog.migrateFailed", { count: result.failed.length })}\n${details}`);
        setBusy(false);
      } else {
        toast.show(summary, { variant: "success", durationMs: 6000 });
        onClose();
      }
    } catch (reason) {
      setError(errorMessage(reason));
      setBusy(false);
    }
  }

  return (
    <Modal open title={t("dialog.agentsTitle", { label })} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        {agents.length === 0 ? (
          <Muted colors={colors}>{t("dialog.agentsEmpty")}</Muted>
        ) : (
          <View style={{ gap: space.xs }}>
            {agents.map((member) => (
              <View
                key={member.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingVertical: space.xs + 2,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.md,
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Icon name="Bot" size={14} color={member.running ? colors.accent : colors.foregroundMuted} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ ...font.small, fontWeight: "500", color: colors.foreground }}>
                    {member.title?.trim() || member.id.slice(0, 12)}
                  </Text>
                  {member.model ? (
                    <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                      {member.model}
                    </Text>
                  ) : null}
                </View>
                <Badge
                  colors={colors}
                  label={member.running ? t("dialog.agentsRunning") : t("dialog.agentsIdle")}
                  tone={member.running ? "accent" : "neutral"}
                  dot
                />
                {onOpenAgent ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("dialog.agentsOpen")}
                    onPress={() => {
                      onClose();
                      onOpenAgent(member.id);
                    }}
                    style={{ paddingHorizontal: space.sm, paddingVertical: space.xs }}
                  >
                    <Text style={{ ...font.caption, fontWeight: "600", color: colors.accent }}>
                      {t("dialog.agentsOpen")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        )}

        {agents.length > 0 ? (
          <>
            <Divider colors={colors} />
            <Text style={{ ...font.heading, color: colors.foreground }}>{t("dialog.migrateHeading")}</Text>
            {targets.length === 0 ? (
              <Muted colors={colors}>{t("dialog.migrateNoTarget")}</Muted>
            ) : (
              <View style={{ gap: space.sm }}>
                <SettingsSelect
                  label={t("dialog.migrateTarget")}
                  value={targetId}
                  options={targets.map((entry) => {
                    const name = displayLabel(entry.label, t, entry.kind);
                    return {
                      value: entry.id,
                      label: [name, shortPlan(entry.plan, name)].filter(Boolean).join(" · "),
                    };
                  })}
                  onValueChange={setTargetId}
                  disabled={busy}
                />
                <SettingsSelect
                  label={t("dialog.migrateMode")}
                  hint={mode === "after-turn" ? t("dialog.migrateModeAfterTurnHint") : undefined}
                  value={mode}
                  options={[
                    { value: "after-turn", label: t("dialog.migrateModeAfterTurn") },
                    { value: "idle-only", label: t("dialog.migrateModeIdleOnly") },
                    { value: "now", label: t("dialog.migrateModeNow") },
                  ]}
                  onValueChange={(value) => setMode(value as "after-turn" | "idle-only" | "now")}
                  disabled={busy}
                />
              </View>
            )}
          </>
        ) : null}

        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button colors={colors} variant="ghost" label={t("dialog.close")} disabled={busy} onPress={onClose} />
          {agents.length > 0 && targets.length > 0 ? (
            <Button
              colors={colors}
              variant="primary"
              icon="ArrowLeftRight"
              label={t("dialog.migrateAction")}
              loading={busy}
              onPress={() => void onMigrate()}
            />
          ) : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}

const ROUTING_SAMPLE_MODELS = [
  { value: "__default__", labelKey: "routing.sampleDefault" as const, model: null },
  { value: "gemini-4-neon-high", labelKey: "cooldownPool.gemini" as const, model: "gemini-4-neon-high" },
  { value: "gemini-4-argon-high", labelKey: "cooldownPool.argon" as const, model: "gemini-4-argon-high" },
  { value: "claude-opus-5-5", labelKey: "cooldownPool.third-party" as const, model: "claude-opus-5-5" },
] as const;

/** Explains how Auto / fallback routing currently scores and filters accounts for a given model pool. */
export function RoutingPreviewDialog({
  colors,
  onClose,
}: {
  colors: Colors;
  onClose(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const preview = useRpc(routingPreviewRpc);
  const [selected, setSelected] = useState<string>("__default__");
  const [decision, setDecision] = useState<RoutingDecision | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    const sample = ROUTING_SAMPLE_MODELS.find((entry) => entry.value === selected);
    setLoading(true);
    setError("");
    preview({ model: sample?.model ?? null }).then(
      (result) => {
        if (!live) return;
        setDecision(result);
        setLoading(false);
      },
      (reason: unknown) => {
        if (!live) return;
        setError(errorMessage(reason));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  return (
    <Modal open title={t("routing.previewTitle")} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content>
        <SettingsSelect
          label={t("routing.previewPool")}
          value={selected}
          options={ROUTING_SAMPLE_MODELS.map((entry) => ({ value: entry.value, label: t(entry.labelKey) }))}
          onValueChange={setSelected}
        />

        {loading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Muted colors={colors}>{t("loading")}</Muted>
          </View>
        ) : error ? (
          <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} />
        ) : decision ? (
          <View style={{ gap: space.sm }}>
            <Muted colors={colors} small>
              {t("routing.meta", {
                pool: t(`cooldownPool.${decision.pool}`),
                strategy: t(`routing.strategy.${decision.strategy}`),
              })}
            </Muted>
            {decision.chosenLabel ? (
              <Callout
                colors={colors}
                tone="accent"
                icon="Sparkles"
                title={t("routing.previewChosen", { label: displayLabel(decision.chosenLabel, t) })}
              />
            ) : (
              <Callout colors={colors} tone="warning" icon="TriangleAlert" title={t("auto.noEligible")} />
            )}
            <View style={{ gap: space.xs }}>
              {decision.candidates.map((candidate) => {
                const chosen = candidate.accountId === decision.chosenId;
                return (
                  <View
                    key={candidate.accountId}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      paddingVertical: space.xs + 2,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: chosen ? tint(colors.accent, 0.45) : colors.border,
                      backgroundColor: chosen ? tint(colors.accent, 0.06) : colors.surface1,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          ...font.small,
                          fontWeight: chosen ? "600" : "500",
                          color: chosen ? colors.accent : colors.foreground,
                        }}
                      >
                        {displayLabel(candidate.label, t)}
                      </Text>
                      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
                        {t(`routing.reason.${candidate.reason}`)}
                        {candidate.checkedAt ? ` · ${relative(candidate.checkedAt, Date.now(), locale)}` : ""}
                      </Text>
                    </View>
                    <Text style={{ ...font.small, ...tabular, fontWeight: "600", color: colors.foreground }}>
                      {candidate.score !== null ? percent(candidate.score, locale) : "—"}
                    </Text>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Button colors={colors} variant="ghost" label={t("dialog.close")} onPress={onClose} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

const INHERIT_GLOBAL_VALUE = "__inherit__";

/** Configures per-workspace default Antigravity accounts (overriding the global default). */
export function WorkspaceDefaultsDialog({
  colors,
  accounts,
  workspaceDefaults,
  onUpdated,
  onClose,
}: {
  colors: Colors;
  accounts: readonly AccountSummary[];
  workspaceDefaults: Readonly<Record<string, DefaultAccountId>>;
  onUpdated(state: AccountsState): void;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const toast = useToast();
  const saveDefault = useRpc(setWorkspaceDefaultAccountRpc);
  const [fetchedWorkspaces, setFetchedWorkspaces] = useState<Array<{ id: string; name: string; subtitle: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  // Fetch host workspaces once on dialog mount so saving a default does not trigger a reload flash.
  useEffect(() => {
    let live = true;
    setLoading(true);
    paseo.workspaces
      .list({ page: { limit: 100 } })
      .then((result) => {
        if (!live) return;
        const rows: Array<{ id: string; name: string; subtitle: string }> = [];
        for (const ws of result.entries) {
          if (ws.background || ws.archivingAt) continue;
          const title = ws.title?.trim() || ws.name || ws.id;
          rows.push({
            id: ws.id,
            name: title,
            subtitle: ws.projectDisplayName && ws.projectDisplayName !== title ? ws.projectDisplayName : "",
          });
        }
        setFetchedWorkspaces(rows);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!live) return;
        setError(errorMessage(reason));
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [paseo]);

  const workspaces = useMemo(() => {
    const seen = new Set(fetchedWorkspaces.map((ws) => ws.id));
    const extra: Array<{ id: string; name: string; subtitle: string }> = [];
    // Keep any persisted override whose workspace isn't on the first page so the user can clear it.
    for (const wsId of Object.keys(workspaceDefaults)) {
      if (seen.has(wsId)) continue;
      extra.push({ id: wsId, name: wsId, subtitle: "" });
    }
    return [...fetchedWorkspaces, ...extra];
  }, [fetchedWorkspaces, workspaceDefaults]);

  const options = useMemo(
    () => [
      { value: INHERIT_GLOBAL_VALUE, label: t("workspaceDefaults.inherit") },
      { value: AUTO_ACCOUNT_ID, label: t("auto.option") },
      ...accounts
        .filter((account) => account.usable)
        .map((account) => ({ value: account.id, label: displayLabel(account.label, t, account.kind) })),
    ],
    [accounts, t],
  );

  async function updateWorkspace(workspaceId: string, value: string) {
    setSavingId(workspaceId);
    setError("");
    try {
      const next = await saveDefault({
        workspaceId,
        accountId: value === INHERIT_GLOBAL_VALUE ? null : (value as DefaultAccountId),
      });
      onUpdated(next);
      toast.show(t("workspaceDefaults.saved"), { variant: "success", durationMs: 2500 });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSavingId(null);
    }
  }

  return (
    <Modal open title={t("workspaceDefaults.title")} onOpenChange={(open) => { if (!open && !savingId) onClose(); }}>
      <Modal.Content>
        <Muted colors={colors}>{t("workspaceDefaults.hint")}</Muted>
        {loading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Muted colors={colors}>{t("loading")}</Muted>
          </View>
        ) : workspaces.length === 0 ? (
          <Muted colors={colors}>{t("workspaceDefaults.empty")}</Muted>
        ) : (
          <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: space.sm }}>
            {workspaces.map((ws) => {
              const current = workspaceDefaults[ws.id] ?? INHERIT_GLOBAL_VALUE;
              return (
                <SettingsSelect
                  key={ws.id}
                  label={ws.name}
                  hint={ws.subtitle || undefined}
                  value={current}
                  options={options}
                  disabled={savingId !== null}
                  onValueChange={(value) => void updateWorkspace(ws.id, value)}
                />
              );
            })}
          </ScrollView>
        )}
        {error ? <Callout colors={colors} tone="danger" icon="CircleAlert" title={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Button colors={colors} variant="ghost" label={t("dialog.close")} disabled={savingId !== null} onPress={onClose} />
        </View>
      </Modal.Content>
    </Modal>
  );
}
