import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PerpsManifest } from "perps-sdk";
import { incrementNonce, type TypedMutation } from "typewriter/client";
import { request } from "../lib/api";
import { useManifest } from "./useManifest";
import { signMutation } from "./useSign";
import { useStoredAccount } from "./useStoredAccount";

type SessionMutationName = "Deposit" | "Trade";

/** Signs `name` with the session key and posts it. */
export function useSignedMutation<const name extends SessionMutationName>(
  name: name,
) {
  const { data: manifest } = useManifest();
  const storageKey = manifest?.deployment;
  const { data: account } = useStoredAccount();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (
      params: TypedMutation<PerpsManifest, name>["params"],
    ) => {
      if (!account) throw new Error("No account");
      if (manifest === undefined) throw new Error("Missing manifest");
      const signed = await signMutation(account, manifest, name, params);
      await request("/api", { method: "POST", body: signed });
      return { ...account, nonce: incrementNonce(account.nonce) };
    },
    onSuccess: async (nextAccount) => {
      queryClient.setQueryData(["storedAccount", storageKey], nextAccount);
      await queryClient.invalidateQueries({ queryKey: ["position"] });
    },
  });
}
