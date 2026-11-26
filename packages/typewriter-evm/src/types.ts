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

export type ExecuteGroupParams = {
  from: Address.Address;
  to: Address.Address;
  /** Applied before the group, and kept for later calls. */
  block?: BlockParams;
  /** The slot of `to` whose word replaces bytes 4..36 of each tx's calldata. */
  execution_hash_slot: Hex.Hex;
  /** A tx that succeeds with more gas is undone. */
  max_gas: number;
  txs: {
    data: Hex.Hex;
    /**
     * A `bytes`-wide value at byte `offset` of `slot` of `to`, which must be
     * zero or at least `min` when the tx is about to run.
     */
    expiration?: { slot: Hex.Hex; offset: number; bytes: number; min: number };
  }[];
};

export type ExecuteGroupTxResult =
  | { outcome: "expired"; expiration: number }
  | { outcome: "too_large"; gas_used: number }
  /** `execute` failed for this tx, which changed nothing. */
  | { outcome: "error"; error: string }
  | ({ outcome: "executed"; from_execution_hash: Hex.Hex } & ExecuteResult);

export type ExecuteGroupResult = ExecuteGroupTxResult[];

export type Request =
  | { method: "execute"; id: number; params: ExecuteParams }
  | { method: "readStorage"; id: number; params: ReadStorageParams }
  | { method: "revertJournals"; id: number; params: JournalIdsParams }
  | { method: "pruneJournals"; id: number; params: JournalIdsParams }
  | { method: "executeGroup"; id: number; params: ExecuteGroupParams };

export type Response<T = unknown> =
  | { id: number; ok: true; result: T }
  | { id: number; ok: false; error: string };
