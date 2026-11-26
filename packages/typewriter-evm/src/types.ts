// Wire types — one-to-one with src/harness.rs.
//
// Snake-case for payload fields, camelCase for the request method
// discriminator (matches `#[serde(tag = "method", rename_all = "camelCase")]`
// on the Rust Request enum).

import type { Address, Hex } from "ox";

export type Spec = "MonadEight" | "MonadNine" | "MonadTen" | "MonadNext";

export type BlockParams = {
  number?: Hex.Hex;
  timestamp?: Hex.Hex;
  basefee?: Hex.Hex;
  coinbase?: Address.Address;
};

export type AccountParams = {
  balance?: Hex.Hex;
  nonce?: number;
  code?: Hex.Hex;
  storage?: { [slot: Hex.Hex]: Hex.Hex };
};

export type InitParams = {
  /** The hardfork every execution runs under. */
  spec: Spec;
  chain_id?: number;
  block?: BlockParams;
  accounts?: { [address: Address.Address]: AccountParams };
};

export type ExecuteParams = {
  from: Address.Address;
  to: Address.Address;
  data: Hex.Hex;
  value?: Hex.Hex;
  /** Applied before the call, and kept for later ones. */
  block?: BlockParams;
  access_list?: AccessList;
};

export type AccessList = {
  address: Address.Address;
  storageKeys: Hex.Hex[];
}[];

type TxResult = {
  gas_used: number;
  access_list: AccessList;
};

type Revert = { status: "revert"; data: Hex.Hex };
// A failure other than REVERT, such as out of gas or an invalid opcode.
type Halt = { status: "halt"; reason: string };

export type ExecuteResult = TxResult & {
  // Writes to the called contract.
  slot_writes: { slot: Hex.Hex; value: Hex.Hex }[];
  // The 64-byte KECCAK256 inputs: a mapping key and the mapping's slot.
  keccak_preimages: Hex.Hex[];
} & ({ status: "success"; journal_id: number } | Revert | Halt);

export type ReadStorageParams = {
  address: Address.Address;
  slots: Hex.Hex[];
};

export type ReadStorageResult = { [slot: Hex.Hex]: Hex.Hex };

export type JournalIdsParams = {
  journal_ids: number[];
};

/**
 * An authorization, with the key type and public key it is predicted to be
 * verified with. Numbers are hex, as the U256 the native side reads.
 */
export type SignedAuthorization = {
  key_type: number;
  public_key: Hex.Hex;
  signature: Hex.Hex;
  account_id: Hex.Hex;
  credential_id: Hex.Hex;
  nonce: Hex.Hex;
  expiration: Hex.Hex;
  mutation: number;
  mutation_data: Hex.Hex;
};

export type PrefetchSignaturesParams = {
  /** The contract's `DOMAIN_SEPARATOR`. */
  domain_separator: Hex.Hex;
  /** `AUTHORIZATION_TYPEHASH`. */
  typehash: Hex.Hex;
  signatures: SignedAuthorization[];
};

/** Counters since the process started, shared by every EVM in it. */
export type SignatureCacheStats = {
  /** Checks queued for the workers. */
  prefetched: number;
  /** Lookups that found a result, after waiting for a worker or not. */
  hits: number;
  /** Hits that waited for a worker to finish. */
  waits: number;
  /** Lookups that ran the check themselves. */
  misses: number;
};

export type Request =
  | { method: "execute"; id: number; params: ExecuteParams }
  | { method: "readStorage"; id: number; params: ReadStorageParams }
  | { method: "revertJournals"; id: number; params: JournalIdsParams }
  | { method: "pruneJournals"; id: number; params: JournalIdsParams };

export type Response<T = unknown> =
  | { id: number; ok: true; result: T }
  | { id: number; ok: false; error: string };
