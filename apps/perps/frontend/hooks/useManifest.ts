import { useQuery } from "@tanstack/react-query";
import type { PerpsManifest } from "perps-sdk";
import { request } from "../lib/api";

export function useManifest() {
  return useQuery({
    queryKey: ["manifest"],
    queryFn: () => request<PerpsManifest>("/api/manifest"),
    staleTime: Number.POSITIVE_INFINITY,
  });
}
