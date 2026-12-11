import type { PluginClientContext, PluginScreenParams } from "@getpaseo/plugin/client";
import { ACCOUNTS_SCREEN_CONVERSATION_PARAM } from "../../shared/contracts";

export function openAccountsScreen(
  client: Pick<PluginClientContext, "openScreen">,
  conversationId?: string | null,
): void {
  const id = conversationId?.trim();
  client.openScreen(
    id
      ? { screenId: "accounts", params: { [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: id } }
      : { screenId: "accounts" },
  );
}

export function focusConversationIdFromParams(params?: PluginScreenParams | null): string | null {
  const raw = params?.[ACCOUNTS_SCREEN_CONVERSATION_PARAM];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
