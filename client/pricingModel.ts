import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { getPricingRpc } from "../shared/contracts";

export const PRICING_QUERY_KEY = ["antigravity-accounts", "pricing"] as const;

export function usePricing(enabled = true) {
  const read = useRpc(getPricingRpc);
  return useQuery({
    queryKey: PRICING_QUERY_KEY,
    queryFn: () => read({}),
    enabled,
    staleTime: 60_000,
  });
}
