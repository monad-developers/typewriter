import { formatPrice, fromFixed, MARKETS } from "perps-sdk";
import type { ApiMutation } from "../hooks/useMutations";

const KEY_TYPE_NAMES = ["p256", "webauthn-p256", "secp256k1"];

function has(mutation: ApiMutation, column: string) {
  return mutation[column] !== undefined && mutation[column] !== null;
}

function fixed(value: unknown) {
  return fromFixed(BigInt(value as bigint | string));
}

function shortHex(hex: string) {
  return `${hex.slice(0, 6)}...${hex.slice(-4)}`;
}

/** What a mutation did, from the columns of its row. */
export function describeMutation(mutation: ApiMutation): string {
  if (has(mutation, "keyType") && has(mutation, "publicKey")) {
    const keyType =
      KEY_TYPE_NAMES[Number(mutation.keyType)] ?? `keyType ${mutation.keyType}`;
    return has(mutation, "permissions")
      ? `add ${keyType} key`
      : `create account with ${keyType} key`;
  }
  if (has(mutation, "credentialID")) return "remove key";
  if (has(mutation, "amount")) {
    return `deposit $${fixed(mutation.amount).toFixed(2)}`;
  }
  if (has(mutation, "size")) {
    const size = fixed(mutation.size);
    const market = MARKETS[Number(mutation.market)]?.name ?? "?";
    return `${size > 0 ? "buy" : "sell"} ${Math.abs(size).toFixed(4)} ${market}`;
  }
  if (has(mutation, "prices")) {
    const prices = (mutation.prices as (bigint | string)[]).map(
      (price, id) => `${MARKETS[id]?.name ?? id} ${formatPrice(BigInt(price))}`,
    );
    return `set prices: ${prices.join(", ")}`;
  }
  if (has(mutation, "account")) {
    return `liquidate ${shortHex(String(mutation.account))}`;
  }
  return `mutation #${mutation.execution_index.toString()}`;
}

export function MutationDescription({ mutation }: { mutation: ApiMutation }) {
  return <>{describeMutation(mutation)}</>;
}
