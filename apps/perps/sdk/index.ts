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

/** The market's name, for display. */
export const MARKET = "ETH-PERP";

/** Amounts and prices have 6 decimals, as in the contract. */
export const ONE = 1_000_000n;

/** A trade must leave equity of at least 10% of the position's value. */
export const INITIAL_MARGIN_DIVISOR = 10n;

/** A position whose equity falls below 5% of its value is liquidated. */
export const MAINTENANCE_MARGIN_DIVISOR = 20n;

/**
 * The mutations a session key may sign. Pass it as `AddCredential`'s
 * `permissions` when signing.
 */
export const SESSION_PERMISSIONS = [
  "Deposit",
  "Trade",
] as const satisfies readonly PerpsMutationName[];

/** An account's state, as `app.state.accounts[accountID]` reads it. */
export type Account = {
  collateral: bigint;
  size: bigint;
  entryPrice: bigint;
};

/** `human` as a fixed-point amount with 6 decimals. */
export function toFixed(human: number): bigint {
  return BigInt(Math.round(human * Number(ONE)));
}

/** A fixed-point amount with 6 decimals as a number. */
export function fromFixed(amount: bigint): number {
  return Number(amount) / Number(ONE);
}

/** Collateral plus the position's profit or loss at `price`. */
export function equity(account: Account, price: bigint): bigint {
  return (
    account.collateral + (account.size * (price - account.entryPrice)) / ONE
  );
}

/** The position's value at `price`. */
export function notional(account: Account, price: bigint): bigint {
  const size = account.size < 0n ? -account.size : account.size;
  return (size * price) / ONE;
}

export function isLiquidatable(account: Account, price: bigint): boolean {
  return (
    equity(account, price) * MAINTENANCE_MARGIN_DIVISOR <
    notional(account, price)
  );
}

/**
 * The price at which the position falls below maintenance margin, or `null`
 * without a position.
 */
export function liquidationPrice(account: Account): bigint | null {
  if (account.size === 0n) return null;
  // Solves 20 * (collateral + size * (p - entry) / 1e6) = |size| * p / 1e6.
  const { collateral, size, entryPrice } = account;
  const abs = size < 0n ? -size : size;
  const numerator =
    (size * entryPrice - collateral * ONE) * MAINTENANCE_MARGIN_DIVISOR;
  const denominator = size * MAINTENANCE_MARGIN_DIVISOR - abs;
  const price = numerator / denominator;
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
