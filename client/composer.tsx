import { useComposer, useTranslation, type PluginComposer } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { ACCOUNT_METADATA_KEY, AUTO_ACCOUNT_ID, SYSTEM_ACCOUNT_ID, isAntigravityProvider } from "../shared/contracts";
import { displayLabel, shortPlan } from "./labels";
import { messages } from "./messages";
import { accountSupportsModel, activeCooldownForModel, compactQuotaSummary, pickBestLocal } from "./quota";
import { useAccounts } from "./useAccounts";

function DraftAccount({ composer }: { composer: PluginComposer }) {
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  if (!data) return null;
  const selected = composer.agent.metadata[ACCOUNT_METADATA_KEY];
  const hasSelected =
    typeof selected === "string" &&
    (selected === AUTO_ACCOUNT_ID || data.accounts.some((account) => account.id === selected));
  const configuredDefault =
    data.defaultAccountId === AUTO_ACCOUNT_ID
      ? null
      : data.accounts.find((account) => account.id === data.defaultAccountId);
  const effectiveDefaultId =
    configuredDefault && (!configuredDefault.usable || configuredDefault.status === "signed-out")
      ? (data.accounts.find((account) => account.id === SYSTEM_ACCOUNT_ID && account.usable)?.id ?? data.defaultAccountId)
      : data.defaultAccountId;
  const activeValue = hasSelected ? selected : effectiveDefaultId;
  const draftModel = composer.agent.model ?? null;
  // Offer usable accounts that are not known to be signed out (keep the currently selected one visible if already picked).
  const selectable = data.accounts.filter(
    (account) => account.usable && (account.status !== "signed-out" || account.id === activeValue),
  );
  const candidates = selectable.length > 0 ? selectable : data.accounts.filter((account) => account.usable);
  // Compute the Auto recommendation specifically for this draft's model rather than the global default.
  const recommendedAuto = pickBestLocal(data.accounts, draftModel, data.fallback.strategy);
  const recommendedName = recommendedAuto ? displayLabel(recommendedAuto.label, t, recommendedAuto.kind) : null;

  const options = [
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
      onValueChange={({ value }) => composer.setMetadata({ [ACCOUNT_METADATA_KEY]: value })}
    />
  );
}

/** Account picker for drafts and the New workspace composer; running agents use the pill. */
export function ComposerAccount() {
  const composer = useComposer();
  if (composer.context === "agent" || !isAntigravityProvider(composer.agent.provider)) return null;
  return <DraftAccount composer={composer} />;
}
