import { useComposer, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  ACCOUNT_METADATA_KEY,
  AUTO_ACCOUNT_ID,
  accountIdFromMetadata,
  accountModelsRpc,
  isAntigravityProvider,
} from "../shared/contracts";
import { useAccounts } from "./useAccounts";
import { pickBestLocal } from "./quota";
import { attachCatalog } from "./nativeCatalog";

export function CatalogSync({ host }: { host: string }) {
  const composer = useComposer();
  const { data } = useAccounts();
  const read = useRpc(accountModelsRpc);
  const { metadata, model } = composer.agent;
  const live = composer.context === "agent";
  // The provider rail opens before Paseo switches the composer to Antigravity.
  // A foreign model must not constrain Auto or suppress the target catalog.
  const native = isAntigravityProvider(composer.agent.provider);
  const selected = live && (native || metadata[ACCOUNT_METADATA_KEY] != null)
    ? accountIdFromMetadata(metadata)
    : metadata[ACCOUNT_METADATA_KEY];
  const id = selected ?? data?.defaultAccountId;
  const account = !data
    ? undefined
    : id === AUTO_ACCOUNT_ID
      ? pickBestLocal(data.accounts, native ? model : null, data.fallback.strategy)
      : data.accounts.find((a) => a.id === id);
  const enabled = !!account?.usable && account.status !== "signed-out";
  const { data: rows } = useQuery({
    queryKey: [
      "antigravity-accounts",
      "native",
      host,
      account?.id,
      account?.email,
      account?.plan,
      account?.supportedModels,
    ],
    enabled,
    queryFn: () => read({ accountId: account!.id }),
    staleTime: 60_000,
    refetchInterval: 600_000,
    retry: 1,
  });
  const fallback =
    (!live || !native) &&
    !selected &&
    !(
      composer.context === "draft" &&
      Object.keys(data?.workspaceDefaults ?? {}).length
    )
      ? account?.id
      : undefined;
  useEffect(() => {
    if (enabled && account && rows?.length)
      return attachCatalog(
        host,
        account.id,
        rows,
        fallback,
        id === AUTO_ACCOUNT_ID,
      );
  }, [host, account?.id, enabled, rows, fallback, id]);
  return null;
}
