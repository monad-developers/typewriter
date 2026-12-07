import { Hex, Secp256k1 } from "ox";
import { fromPublicKey } from "ox/Address";
import type {
  TypewriterManifest,
  TypewriterMutationInput,
  TypewriterSolidityEntrypoint,
} from "typewriter";
import { createSigner, KeyType, packNonce } from "typewriter/client";
import type Perps from "../contracts/src/Perps.sol";

type PerpsMetadata =
  typeof Perps extends TypewriterSolidityEntrypoint<infer metadata>
    ? metadata
    : never;

export type PerpsMutations = PerpsMetadata extends {
  readonly mutations: infer mutations extends TypewriterManifest["mutations"];
}
  ? mutations
  : never;

export type PerpsManifest = TypewriterManifest<PerpsMutations>;

export type PerpsMutation = TypewriterMutationInput<PerpsMutations>;

/** The mutations accounts sign; the privileged ones are left out. */
export type PerpsMutationName = keyof PerpsManifest["mutations"] & string;

/** The markets, by ID: the `market` of a `Trade`, and the order of `SetPrices`. */
export const MARKETS = [
  { id: 0, name: "ETH-PERP", startPrice: 3000 },
  { id: 1, name: "BTC-PERP", startPrice: 90_000 },
  { id: 2, name: "MON-PERP", startPrice: 0.03 },
] as const;

/** Amounts and prices have 6 decimals, as in the contract. */
export const ONE = 1_000_000n;

/** A price in dollars, with all 6 decimals under $1 so a cents-priced market moves visibly. */
export function formatPrice(price: bigint) {
  const dollars = Number(price) / Number(ONE);
  return `$${dollars.toFixed(Math.abs(dollars) < 1 ? 6 : 2)}`;
}

/**
 * A trade may leave positions worth at most 50x equity, and positions worth
 * more than that are liquidated.
 */
export const MAX_LEVERAGE = 50n;

/**
 * The mutations a session key may sign. Pass it as `AddCredential`'s
 * `permissions` when signing.
 */
export const SESSION_PERMISSIONS = [
  "Deposit",
  "Trade",
] as const satisfies readonly PerpsMutationName[];

export type Position = { size: bigint; entryPrice: bigint };

/** An account's collateral, and its position in each market by ID. */
export type Account = { collateral: bigint; positions: Position[] };

/** `human` as a fixed-point amount with 6 decimals. */
export function toFixed(human: number): bigint {
  return BigInt(Math.round(human * Number(ONE)));
}

/** A fixed-point amount with 6 decimals as a number. */
export function fromFixed(amount: bigint): number {
  return Number(amount) / Number(ONE);
}

const abs = (value: bigint) => (value < 0n ? -value : value);

/** A position's profit or loss at `price`. */
export function pnl(position: Position, price: bigint): bigint {
  return (position.size * (price - position.entryPrice)) / ONE;
}

/** Collateral plus every position's profit or loss at `prices`. */
export function equity(account: Account, prices: readonly bigint[]): bigint {
  return account.positions.reduce(
    (total, position, market) => total + pnl(position, prices[market]!),
    account.collateral,
  );
}

/** The value of every position at `prices`. */
export function notional(account: Account, prices: readonly bigint[]): bigint {
  return account.positions.reduce(
    (total, position, market) =>
      total + (abs(position.size) * prices[market]!) / ONE,
    0n,
  );
}

/** Whether the positions are worth more than 50x equity, so liquidated. */
export function isOverLeveraged(
  account: Account,
  prices: readonly bigint[],
): boolean {
  return equity(account, prices) * MAX_LEVERAGE < notional(account, prices);
}

/**
 * The price of `market` at which the account is liquidated, if the other
 * markets' prices stay where they are, or `null` without a position there.
 */
export function liquidationPrice(
  account: Account,
  prices: readonly bigint[],
  market: number,
): bigint | null {
  const size = account.positions[market]!.size;
  if (size === 0n) return null;
  // With d the price move, solves 50 * (E + size * d) = N + |size| * d, where
  // E and N are equity and notional now.
  const slope = size * MAX_LEVERAGE - abs(size);
  if (slope === 0n) return null;
  const move =
    ((notional(account, prices) - equity(account, prices) * MAX_LEVERAGE) *
      ONE) /
    slope;
  const price = prices[market]! + move;
  return price > 0n ? price : 0n;
}

/** A nonce on a random lane, so it doesn't wait on the account's others. */
export function randomNonce(): bigint {
  return packNonce(BigInt(Hex.random(24)), 0n);
}

/** Signs perps mutations with a raw secp256k1 private key. */
export function secp256k1Signer(manifest: PerpsManifest, privateKey: Hex.Hex) {
  return createSigner(manifest, {
    keyType: KeyType.Secp256k1,
    address: fromPublicKey(Secp256k1.getPublicKey({ privateKey })),
    async sign(payload) {
      return Secp256k1.sign({ payload, privateKey });
    },
  });
}
