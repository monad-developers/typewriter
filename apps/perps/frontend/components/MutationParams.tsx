import { fromFixed, MARKETS } from "perps-sdk";
import type { ApiMutation } from "../hooks/useMutations";

const PARAM_EXCLUDES = new Set([
  "execution_index",
  "accepted_at",
  "block_number",
  "block_hash",
  "block_timestamp",
  "transaction_index",
  "transaction_hash",
  "status",
  "authorization_account_id",
  "authorization_credential_id",
  "authorization_nonce",
  "authorization_expiration",
  "authorization_signature",
]);

/** Params with 6 decimals, shown as numbers. */
const FIXED_PARAMS = new Set(["amount", "size"]);

function formatValue(label: string, value: unknown): string {
  if (value === null) return "null";
  if (FIXED_PARAMS.has(label)) {
    return fromFixed(BigInt(value as bigint | string)).toString();
  }
  if (label === "market") {
    return MARKETS[Number(value)]?.name ?? String(value);
  }
  if (label === "prices" && Array.isArray(value)) {
    return value
      .map(
        (price, id) => `${MARKETS[id]?.name ?? id} ${fromFixed(BigInt(price))}`,
      )
      .join(", ");
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    return JSON.stringify(value, (_, item) =>
      typeof item === "bigint" ? item.toString() : item,
    );
  }
  return String(value);
}

export function MutationParams({ mutation }: { mutation: ApiMutation }) {
  const rows = Object.entries(mutation).filter(
    ([key, value]) => !PARAM_EXCLUDES.has(key) && value !== undefined,
  );

  if (rows.length === 0) {
    return <code className="break-all">params: none</code>;
  }

  return (
    <>
      {rows.map(([key, value]) => (
        <code key={key} className="break-all">
          {key}: {formatValue(key, value)}
        </code>
      ))}
    </>
  );
}
