import { useQuery } from "@tanstack/react-query";
import type { Hex } from "viem";
import { ApiError, request } from "../lib/api";

export type Position = {
  collateral: bigint;
  size: bigint;
  entryPrice: bigint;
  equity: bigint;
  liquidationPrice: bigint | null;
};

const EMPTY: Position = {
  collateral: 0n,
  size: 0n,
  entryPrice: 0n,
  equity: 0n,
  liquidationPrice: null,
};

export function usePosition(account: Hex | undefined) {
  return useQuery({
    queryKey: ["position", account],
    queryFn: async () => {
      try {
        return await request<Position>(`/api/position?account=${account}`);
      } catch (error) {
        // An account that was just created may not be accepted yet.
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        return EMPTY;
      }
    },
    enabled: !!account,
    refetchInterval: 500,
  });
}
