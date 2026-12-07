import type { AccountSummary, StatsRange } from "../shared/contracts";

type Slot = Pick<AccountSummary, "kind" | "isDefaultForNewAgents" | "email" | "status">;
interface AccountFilter {
  accountId: string | null;
  userPickedAccount: boolean;
  observedAt: number;
}

export function signedInDefaultProfileEmail(slots: readonly Slot[]): string | null {
  return slots.find(slot => slot.kind === "profile" && slot.isDefaultForNewAgents && slot.status === "signed-in")
    ?.email?.trim().toLowerCase() || null;
}

export function initialAccountFilter(slots: readonly Slot[]): AccountFilter {
  const system = slots.find(slot => slot.kind === "system" && slot.status === "signed-in");
  const activeEmail = system?.email?.trim().toLowerCase() || signedInDefaultProfileEmail(slots);
  return {
    accountId: slots.length > 1 ? activeEmail : null,
    userPickedAccount: false,
    observedAt: -1,
  };
}

type Action =
  | { type: "pick"; accountId: string | null }
  | { type: "sync"; activeEmail: string | null; multiple: boolean; observedAt: number };

export function updateAccountFilter(state: AccountFilter, action: Action): AccountFilter {
  if (action.type === "pick") return { ...state, accountId: action.accountId, userPickedAccount: true };
  // Switching a query key can return a cached observation from before the latest login switch.
  if (state.userPickedAccount || action.observedAt < state.observedAt) return state;
  const accountId = action.multiple ? action.activeEmail : null;
  if (state.accountId === accountId && state.observedAt === action.observedAt) return state;
  return { accountId, userPickedAccount: false, observedAt: action.observedAt };
}

/** Weekly reset times belong to a specific login. Keep previous figures on screen but wait for its new period. */
export function canShowUsagePeriod(selected: StatsRange, received: StatsRange | undefined, placeholder: boolean): boolean {
  return selected === received && (selected !== "weekly" || !placeholder);
}
