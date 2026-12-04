import { Duration, Effect, Schedule } from "effect";
import { AbiFunction, Hex } from "ox";
import { getAbiItem, toEventSelector } from "viem";
import type { DeployedTypewriterApp } from "./config";
import {
  decodeAuthorizationCalldata,
  decodeMutationCalldata,
} from "./encoding";
import { BlockNotFoundError, Rpc, type RpcError } from "./rpc";
import { requestBlock } from "./rpc-request";
import { TYPEWRITER_ABI } from "./typewriter-constants";
import type { ReceivedMutation } from "./typewriter-types";
import type { LocalLog } from "./watch";

const EXECUTE_FUNCTION = AbiFunction.fromAbi(TYPEWRITER_ABI, "execute");

export const FORCE_INCLUSION_QUEUED = toEventSelector(
  getAbiItem({ abi: TYPEWRITER_ABI, name: "ForceInclusionQueued" }),
);
export const FORCE_EXECUTED = toEventSelector(
  getAbiItem({ abi: TYPEWRITER_ABI, name: "ForceExecuted" }),
);
export const SETTLED = toEventSelector(
  getAbiItem({ abi: TYPEWRITER_ABI, name: "Settled" }),
);

/** How many blocks one `eth_getLogs` asks for. */
const LOG_RANGE_BLOCKS = 1000n;

/** What `execute` calldata settles: its mutations, then its enqueues. */
export type DecodedSettlement = {
  fromExecutionHash: Hex.Hex;
  /** The timestamp it pinned, which it executes at. */
  timestamp: bigint;
  mutations: ReceivedMutation[];
  queueIndexes: bigint[];
};

export function decodeSettlement(
  app: DeployedTypewriterApp,
  calldata: Hex.Hex,
): DecodedSettlement {
  const [fromExecutionHash, timestamp, batch, queueIndexes] =
    AbiFunction.decodeData(EXECUTE_FUNCTION, calldata);
  // Privileged mutations, whose authorization data is empty, have their own
  // ID space.
  const names = new Map<string, string>(
    Object.entries(app.mutations).map(([name, { id, privileged }]) => [
      `${privileged === true}:${id}`,
      name,
    ]),
  );
  return {
    fromExecutionHash,
    timestamp: BigInt(timestamp),
    mutations: batch.mutations.map((id, i) => {
      const authorizationData = batch.authorizationData[i]!;
      const privileged = authorizationData === "0x";
      const name = names.get(`${privileged}:${id}`)!;
      const config = app.mutations[name]!;
      return {
        name,
        params: decodeMutationCalldata(config, batch.mutationData[i]!).params,
        authorization: privileged
          ? undefined
          : decodeAuthorizationCalldata(authorizationData),
        config,
        status: "received",
      } as ReceivedMutation;
    }),
    queueIndexes: [...queueIndexes],
  };
}

/** A block of the chain, as a replayed log needs it. */
export type ChainBlock = { number: bigint; hash: Hex.Hex; timestamp: bigint };

/** A log of the contract, with what replaying it needs. */
export type ChainLog = {
  block: ChainBlock;
  log: LocalLog;
  transactionIndex: number;
  /** A `Settled` log's transaction calldata. */
  calldata?: Hex.Hex;
};

/**
 * The contract's `Settled`, `ForceExecuted` and `ForceInclusionQueued` logs
 * after block `from` up to block `to`, in chain order, with each settlement's
 * calldata. `to` is final, so the logs are too.
 */
/**
 * The input of a transaction in block `blockHash`. A provider behind the one
 * that had the log doesn't have it yet, so the read is retried on the next.
 */
function readInput(transactionHash: Hex.Hex, blockHash: Hex.Hex) {
  return Effect.gen(function* () {
    const rpc = yield* Rpc;
    const transaction = yield* rpc.request({
      method: "eth_getTransactionByHash",
      params: [transactionHash],
    });
    if (transaction === null || transaction.blockHash !== blockHash) {
      return yield* new BlockNotFoundError({ block: blockHash });
    }
    return transaction.input;
  }).pipe(
    Effect.retry({
      while: (error) => error._tag === "BlockNotFoundError",
      schedule: Schedule.spaced(Duration.millis(200)),
    }),
  );
}

export function readChainLogs(
  app: DeployedTypewriterApp,
  from: bigint,
  to: bigint,
): Effect.Effect<ChainLog[], RpcError, Rpc> {
  return Effect.gen(function* () {
    const rpc = yield* Rpc;
    const logs: ChainLog[] = [];
    const blocks = new Map<Hex.Hex, ChainBlock>();
    for (let start = from + 1n; start <= to; start += LOG_RANGE_BLOCKS) {
      const last = start + LOG_RANGE_BLOCKS - 1n;
      const page = yield* rpc.request({
        method: "eth_getLogs",
        params: [
          {
            fromBlock: Hex.fromNumber(start),
            toBlock: Hex.fromNumber(last < to ? last : to),
            address: app.address,
            topics: [[SETTLED, FORCE_EXECUTED, FORCE_INCLUSION_QUEUED]],
          },
        ],
      });
      for (const log of page) {
        let block = blocks.get(log.blockHash!);
        if (block === undefined) {
          const { number, hash, timestamp } = yield* requestBlock(
            log.blockHash!,
          );
          block = { number, hash, timestamp };
          blocks.set(log.blockHash!, block);
        }
        const topics = log.topics as LocalLog["topics"];
        const transactionHash = log.transactionHash!;
        logs.push({
          block,
          log: { topics, data: log.data, transactionHash },
          transactionIndex: Hex.toNumber(log.transactionIndex!),
          ...(topics[0] === SETTLED && {
            calldata: yield* readInput(transactionHash, log.blockHash!),
          }),
        });
      }
    }
    return logs;
  });
}
