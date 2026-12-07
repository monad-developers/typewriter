import { useQuery } from "@tanstack/react-query";
import { request } from "../lib/api";

/** Every market's oracle price, by market ID. */
export function useMarket() {
  return useQuery({
    queryKey: ["market"],
    queryFn: () => request<{ prices: bigint[] }>("/api/market"),
    refetchInterval: 250,
  });
}
