import {
  useComposer,
  useTranslation,
  type PluginComposer,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { ACCOUNT_METADATA_KEY, AUTO_ACCOUNT_ID, SYSTEM_ACCOUNT_ID, isAntigravityProvider } from "../shared/contracts";
import { AgentAccountItem } from "./bottom/AccountItem";
import { displayLabel, shortPlan } from "./labels";
import { messages } from "./messages";
import { accountSupportsModel, activeCooldownForModel, compactQuotaSummary, pickBestLocal } from "./quota";
import { useAccounts } from "./useAccounts";

const WORKSPACE_OR_GLOBAL_DEFAULT = "__default__";

function DraftAccount({ composer }: { composer: PluginComposer }) {
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  const selected = composer.agent.metadata[ACCOUNT_METADATA_KEY];
  const accounts = data?.accounts ?? [];
  const hasSelected =
    typeof selected === "string" &&
    (selected === AUTO_ACCOUNT_ID || accounts.some((account) => account.id === selected));
  const hasWorkspaceDefaults =
    composer.context === "draft" && Object.keys(data?.workspaceDefaults ?? {}).length > 0;
  const configuredDefault =
    !data || data.defaultAccountId === AUTO_ACCOUNT_ID
      ? null
      : accounts.find((account) => account.id === data.defaultAccountId);
  const effectiveDefaultId = !data
    ? SYSTEM_ACCOUNT_ID
    : configuredDefault && (!configuredDefault.usable || configuredDefault.status === "signed-out")
      ? (accounts.find((account) => account.id === SYSTEM_ACCOUNT_ID && account.usable)?.id ?? data.defaultAccountId)
      : data.defaultAccountId;
  const draftModel = composer.agent.model ?? null;
  // Offer usable accounts that are not known to be signed out (keep the currently selected one visible if already picked).
  const selectable = accounts.filter(
    (account) => account.usable && (account.status !== "signed-out" || account.id === (hasSelected ? selected : effectiveDefaultId)),
  );
  const candidates = selectable.length > 0 ? selectable : accounts.filter((account) => account.usable);
  const fallbackTarget =
    hasWorkspaceDefaults
      ? WORKSPACE_OR_GLOBAL_DEFAULT
      : effectiveDefaultId === AUTO_ACCOUNT_ID || candidates.some((account) => account.id === effectiveDefaultId)
        ? effectiveDefaultId
        : (candidates[0]?.id ?? AUTO_ACCOUNT_ID);
  // Ensure the Select value always matches an available option even if a previously picked account became unusable.
  const rawActive = hasSelected ? selected : fallbackTarget;
  const activeValue =
    rawActive === WORKSPACE_OR_GLOBAL_DEFAULT ||
    rawActive === AUTO_ACCOUNT_ID ||
    candidates.some((account) => account.id === rawActive)
      ? rawActive
      : fallbackTarget;

  // Sync draft metadata when a previously chosen account was removed or isolated so UI and payload never diverge.
  useEffect(() => {
    if (!data || typeof selected !== "string") return;
    const stillValid =
      selected === AUTO_ACCOUNT_ID || candidates.some((account) => account.id === selected);
    if (!stillValid) {
      void composer.setMetadata({
        [ACCOUNT_METADATA_KEY]: activeValue === WORKSPACE_OR_GLOBAL_DEFAULT ? null : activeValue,
      });
    }
  }, [data, selected, candidates, activeValue, composer]);

  if (!data) return null;
  // Compute the Auto recommendation specifically for this draft's model rather than the global default.
  const recommendedAuto = pickBestLocal(
    accounts,
    draftModel,
    data.fallback.strategy,
    Date.now(),
    data.fallback.preemptiveThreshold,
  );
  const recommendedName = recommendedAuto ? displayLabel(recommendedAuto.label, t, recommendedAuto.kind) : null;

  const options = [
    ...(hasWorkspaceDefaults
      ? [
          {
            value: WORKSPACE_OR_GLOBAL_DEFAULT,
            label: t("composerWorkspaceDefault"),
            description: t("composerWorkspaceDefaultDesc"),
          },
        ]
      : []),
    {
      value: AUTO_ACCOUNT_ID,
      label: t("auto.label"),
      description: recommendedName
        ? t("auto.composerDescription", { account: recommendedName })
        : t("auto.noEligible"),
    },
    ...candidates.map((account) => {
      const name = displayLabel(account.label, t, account.kind);
      const email = account.kind === "profile" && account.status === "signed-out" ? null : account.email;
      const planTag = shortPlan(account.plan, name);
      const quota = compactQuotaSummary(account, draftModel, locale);
      const cooling = activeCooldownForModel(account, draftModel);
      const supported = accountSupportsModel(account, draftModel);
      const detail = [
        account.note,
        quota,
        supported === false ? t("modelUnsupported") : null,
        cooling ? t("coolingShort") : null,
        planTag,
        email ?? t(`kind.${account.kind}`),
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        value: account.id,
        label: name,
        description: t("composerDescription", {
          detail,
          status: t(`status.${account.status}`),
        }),
      };
    }),
  ];
  return (
    <Select
      title={t("account")}
      icon={activeValue === AUTO_ACCOUNT_ID ? "Sparkles" : "UserRound"}
      value={activeValue}
      options={options}
      // An explicit value keeps that choice even when the global default changes later.
      onValueChange={({ value }) =>
        composer.setMetadata({
          [ACCOUNT_METADATA_KEY]: value === WORKSPACE_OR_GLOBAL_DEFAULT ? null : value,
        })
      }
    />
  );
}

/** Account picker for drafts and the New workspace composer; running agents use the bottom toolbar button. */
export function ComposerAccount(props: PluginComposerItemProps) {
  const composer = useComposer();
  if (!isAntigravityProvider(composer.agent.provider)) return null;
  if (composer.context === "agent") return <AgentAccountItem {...props} />;
  return <DraftAccount composer={composer} />;
}
