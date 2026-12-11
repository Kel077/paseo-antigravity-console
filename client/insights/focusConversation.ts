/**
 * Whether a focus-conversation screen param should open the conversation bill dialog.
 * Each distinct non-empty id opens once; an empty or missing id never opens.
 */
export function shouldOpenFocusConversation(
  focusConversationId: string | null | undefined,
  lastHandledId: string | null,
): boolean {
  return Boolean(focusConversationId) && focusConversationId !== lastHandledId;
}
