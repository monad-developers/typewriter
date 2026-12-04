import { useQuery } from "@tanstack/react-query";
import { request } from "../lib/api";

export function useMarket() {
  return useQuery({
    queryKey: ["market"],
    queryFn: () => request<{ price: bigint }>("/api/market"),
    refetchInterval: 500,
  });
}
