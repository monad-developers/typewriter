import { useQuery } from "@tanstack/react-query";
import type { Hex } from "viem";
import { request } from "../lib/api";
import type { ApiMutation } from "./useMutations";
import type { Position } from "./usePosition";

export type ApiKey = {
  keyType: 0 | 1 | 2;
  permissions: bigint;
  expiration: number;
  publicKey: Hex;
};

export type ApiAccount = {
  address: Hex;
  credentials: ApiKey[];
  position: Position;
  mutations: ApiMutation[];
};

export function useAccount(idOrAddress: string | undefined) {
  return useQuery({
    queryKey: ["account", idOrAddress],
    queryFn: async () => {
      return request<ApiAccount>(`/api/account/${idOrAddress}`);
    },
    enabled: !!idOrAddress,
    refetchInterval: 1000,
  });
}
