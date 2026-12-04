import { type Cause, Data } from "effect";
import type { Hex } from "ox";
import type { EvmError } from "typewriter-evm";
import { type Abi, decodeErrorResult, formatEther } from "viem";
import type { MigrationError } from "./db-migrate";
import type { DbError } from "./db-transport";
import type { DeploymentError } from "./deploy";
import { TX_GAS_LIMIT_CAP } from "./gas";
import type { RpcError } from "./rpc";
import type { NoDataReturnedError } from "./rpc-request";
import type { ReceivedMutation } from "./typewriter-types";
import type { WatchError } from "./watch";

/** Revert data from revm, decoded against the app's ABI when it matches. */
export type Revert = {
  data: Hex.Hex;
  /** The custom error's name, or `Error`/`Panic` for the built-in ones. */
  errorName: string | undefined;
  args: readonly unknown[] | undefined;
};

export function decodeRevert(abi: Abi, data: Hex.Hex): Revert {
  try {
    const { errorName, args } = decodeErrorResult({ abi, data });
    return { data, errorName, args };
  } catch {
    // Empty revert data, or a selector that isn't in the ABI.
    return { data, errorName: undefined, args: undefined };
  }
}

/** `prefix`, and the decoded error with its arguments, like `Error("reason")`. */
export function revertMessage(prefix: string, revert: Revert) {
  if (revert.errorName === undefined) return prefix;
  const args = (revert.args ?? [])
    .map((arg) => (typeof arg === "string" ? JSON.stringify(arg) : String(arg)))
    .join(", ");
  return `${prefix} with ${revert.errorName}(${args})`;
}

/** `execute` got a mutation name that the app does not define. */
export class UnknownMutationError extends Data.TaggedError(
  "UnknownMutationError",
)<{
  mutation: string;
}> {
  override get message() {
    return `Unknown mutation '${this.mutation}'`;
  }
}

/** `execute` got params or an authorization that its mutation does not take. */
export class InvalidMutationError extends Data.TaggedError(
  "InvalidMutationError",
)<{
  mutation: string;
  cause: unknown;
}> {
  override get message() {
    return `Invalid '${this.mutation}' mutation`;
  }
}

/**
 * The function that computes a privileged mutation's params from state threw,
 * returned a promise, or returned params that the mutation doesn't take.
 */
export class PrivilegedParamsError extends Data.TaggedError(
  "PrivilegedParamsError",
)<{
  mutation: string;
  cause: unknown;
}> {
  override get message() {
    return `Could not compute the params of privileged mutation '${this.mutation}'`;
  }
}

export class EncodeMutationError extends Data.TaggedError(
  "EncodeMutationError",
)<{
  mutation: ReceivedMutation;
  cause: unknown;
}> {
  override get message() {
    return `Failed to encode '${this.mutation.name}' mutation`;
  }
}

/** A mutation reverted when executed in revm. */
export class MutationRevertedError extends Data.TaggedError(
  "MutationRevertedError",
)<Revert> {
  override get message() {
    return revertMessage("Mutation reverted", this);
  }
}

/** A mutation halted when executed in revm, e.g. on an invalid opcode. */
export class MutationHaltedError extends Data.TaggedError(
  "MutationHaltedError",
)<{
  reason: string;
}> {
  override get message() {
    return `Mutation halted with ${this.reason}`;
  }
}

/** A mutation's authorization or credential expires before `minExpiration`. */
export class MutationExpiresTooSoonError extends Data.TaggedError(
  "MutationExpiresTooSoonError",
)<{
  expiration: number;
  minExpiration: number;
}> {
  override get message() {
    return `Mutation expires at ${this.expiration}, before ${this.minExpiration}`;
  }
}

/** A mutation takes more gas than a settlement can. */
export class MutationTooLargeError extends Data.TaggedError(
  "MutationTooLargeError",
)<{
  gas: number;
}> {
  override get message() {
    return `Mutation takes ${this.gas} gas, more than a settlement can`;
  }
}

export class SignTransactionError extends Data.TaggedError(
  "SignTransactionError",
)<{
  cause: unknown;
}> {
  override get message() {
    return "Failed to sign settlement transaction";
  }
}

/**
 * `scheduler` can't authorize settlements of `address`: at startup it has no
 * secp256k1 scheduler credential, or later `execute` rejects credential
 * `credentialID` in revm, since it expired or was removed.
 */
export class SchedulerCredentialError extends Data.TaggedError(
  "SchedulerCredentialError",
)<{
  scheduler: Hex.Hex;
  address: Hex.Hex;
  credentialID: bigint | undefined;
  reason: string;
}> {
  override get message() {
    return `Scheduler ${this.scheduler} can't authorize settlements of ${this.address}: ${this.reason}; add a secp256k1 scheduler credential for it with schedulerAddCredential, and restart`;
  }
}

/** Each part of the program runs forever, so it stops only on a bug. */
export class ProgramStoppedError extends Data.TaggedError(
  "ProgramStoppedError",
) {
  override get message() {
    return "Typewriter program stopped unexpectedly";
  }
}

/** A mutation that was enqueued onchain reverted when enqueued in revm. */
export class EnqueueRevertedError extends Data.TaggedError(
  "EnqueueRevertedError",
)<Revert> {
  override get message() {
    return revertMessage("Enqueued mutation reverted", this);
  }
}

/** A mutation that was enqueued onchain halted when enqueued in revm. */
export class EnqueueHaltedError extends Data.TaggedError("EnqueueHaltedError")<{
  reason: string;
}> {
  override get message() {
    return `Enqueued mutation halted with ${this.reason}`;
  }
}

/** An RPC provider serves a different chain than `config.chainId`. */
export class ChainIdMismatchError extends Data.TaggedError(
  "ChainIdMismatchError",
)<{
  origin: string;
  expected: number;
  actual: number;
}> {
  override get message() {
    return `RPC ${this.origin} serves chain ${this.actual}, but config.chainId is ${this.expected}`;
  }
}

/**
 * The database doesn't recover to the chain: its checkpoint, or the
 * settlements it stored, don't match what the chain or revm has. Nothing it
 * holds is changed; restore it, or start a new `config.deployment`.
 */
export class RecoveryError extends Data.TaggedError("RecoveryError")<{
  reason: string;
}> {
  override get message() {
    return `Failed to recover from the database: ${this.reason}`;
  }
}

/**
 * The chain went another way than revm: a settlement reverted, one passed
 * its window without landing, or someone else force-executed while
 * settlements were in flight. A new process starts from the chain.
 */
export class RestartRequiredError extends Data.TaggedError(
  "RestartRequiredError",
)<{
  reason: string;
}> {
  override get message() {
    return `Restart required: ${this.reason}`;
  }
}

/** A final `forceExecute` failed in revm, so revm and the chain differ. */
export class ForceExecuteMismatchError extends Data.TaggedError(
  "ForceExecuteMismatchError",
)<{
  queueIndex: bigint;
  blockNumber: bigint;
}> {
  override get message() {
    return `Queue index ${this.queueIndex} was force-executed onchain in block ${this.blockNumber}, but failed in revm`;
  }
}

/**
 * The relayer's balance at a block can't pay for one settlement of the most
 * gas at the block's base fee.
 */
export class RelayerBalanceError extends Data.TaggedError(
  "RelayerBalanceError",
)<{
  reason: "insufficient";
  relayer: Hex.Hex;
  blockNumber: bigint;
  /** In wei. */
  balance: bigint;
  /** What one settlement needs. */
  required: bigint;
}> {
  override get message() {
    const mon = (wei: bigint) => `${formatEther(wei)} MON`;
    return `Relayer ${this.relayer} has ${mon(this.balance)} at block ${this.blockNumber}, less than the ${mon(this.required)} that one settlement of ${TX_GAS_LIMIT_CAP.toLocaleString("en-US")} gas costs at the block's base fee and the runtime's tip, so no settlement can land. Fund the relayer.`;
  }
}

/**
 * `program` stopped, so a waiting `execute` will never get an answer. `cause`
 * is how the program exited: a {@link ProgramError}, or an interruption.
 */
export class TypewriterStoppedError extends Data.TaggedError(
  "TypewriterStoppedError",
)<{
  cause: Cause.Cause<ProgramError>;
}> {
  override get message() {
    return "Typewriter stopped";
  }
}

export type ExecuteMutationError =
  | PrivilegedParamsError
  | EncodeMutationError
  | EvmError
  | MutationRevertedError
  | MutationHaltedError
  | MutationExpiresTooSoonError
  | MutationTooLargeError;

/** Why `execute` did not accept a mutation. */
export type ExecuteError =
  | UnknownMutationError
  | InvalidMutationError
  | ExecuteMutationError
  | TypewriterStoppedError;

export type ProgramError =
  | WatchError
  | DbError
  | EvmError
  | RestartRequiredError
  | ForceExecuteMismatchError
  | RelayerBalanceError
  | EnqueueRevertedError
  | EnqueueHaltedError
  | SignTransactionError
  | SchedulerCredentialError
  | ProgramStoppedError;

export type CreateTypewriterError =
  | DbError
  | EnqueueRevertedError
  | EnqueueHaltedError
  | ForceExecuteMismatchError
  | RecoveryError
  | ExecuteMutationError
  | SignTransactionError
  | DeploymentError
  | RpcError
  | NoDataReturnedError
  | MigrationError
  | ChainIdMismatchError
  | RelayerBalanceError
  | SchedulerCredentialError
  | EvmError;
