import { useQuery } from "@tanstack/react-query";
import { MARKETS } from "perps-sdk";
import type { Hex } from "viem";
import { ApiError, request } from "../lib/api";

export type MarketPosition = {
  size: bigint;
  entryPrice: bigint;
  pnl: bigint;
  liquidationPrice: bigint | null;
};

/** An account's collateral, and its position in each market by ID. */
export type Position = {
  collateral: bigint;
  equity: bigint;
  notional: bigint;
  positions: MarketPosition[];
};

const EMPTY: Position = {
  collateral: 0n,
  equity: 0n,
  notional: 0n,
  positions: MARKETS.map(() => ({
    size: 0n,
    entryPrice: 0n,
    pnl: 0n,
    liquidationPrice: null,
  })),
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
