import { Effect } from "effect";
import { AbiFunction, AbiParameters, Hash, Hex } from "ox";
import { decodeEventLog, getAbiItem, toEventSelector } from "viem";
import type { DeployedTypewriterApp } from "../src/config";
import { decodeAuthorizationCalldata } from "../src/encoding";
import {
  BUILTIN_MUTATIONS,
  EXPIRATION_MARGIN,
  TYPEWRITER_ABI,
} from "../src/typewriter-constants";
import type { Inclusion } from "../src/typewriter-types";
import type { Chain } from "./chain";
import { mutationKey, type Submission } from "./run";

/** A mutation that executed onchain. */
export type Executed = {
  key: string;
  executionIndex: bigint;
  inclusion: Inclusion;
  /** The timestamp its settlement pinned. */
  timestamp: bigint;
  /** Its batch, counted across settlements. Unset when force-executed. */
  batch: number | undefined;
  /** Its queue index when force-executed. */
  queueIndex: bigint | undefined;
};

/** A settlement transaction on the canonical chain. */
export type Settlement = Inclusion & {
  reverted: boolean;
  /** It reverted because an earlier settlement did, so the execution hash moved. */
  mismatched: boolean;
  /** The execution indexes of its mutations, in execution order. */
  executionIndexes: bigint[];
  /** It landed before the timestamp it pinned, or more than `EXPIRATION_MARGIN` seconds after it. */
  late: boolean;
  gasLimit: bigint;
  gasUsed: bigint;
};

/** What happened onchain, read from the canonical chain after the run. */
export type Onchain = {
  settlements: Settlement[];
  /** In execution order. */
  executed: Executed[];
  /** The keys of each batch, in execution order. */
  batches: string[][];
  /** The queue index of each `enqueue` transaction. */
  queueIndexes: Map<Hex.Hex, bigint>;
  /** The hash of each canonical block, by number. */
  blockHashes: Map<bigint, Hex.Hex>;
  /** The contract's `executionHash` after the last settlement. */
  executionHash: Hex.Hex;
  /** The `forceExecute` transactions that executed, which others sent. */
  forceExecutions: Hex.Hex[];
};

/** `_accumulate` in Typewriter.sol. */
function accumulate(
  hash: Hex.Hex,
  mutation: number,
  mutationData: Hex.Hex,
  authorizationData: Hex.Hex,
): Hex.Hex {
  return Hash.keccak256(
    AbiParameters.encode(
      AbiParameters.from(["bytes32", "uint8", "bytes32", "bytes32"]),
      [
        hash,
        mutation,
        Hash.keccak256(mutationData),
        Hash.keccak256(authorizationData),
      ],
    ),
  );
}

const EXECUTE = AbiFunction.fromAbi(TYPEWRITER_ABI, "execute");
const FORCE_EXECUTED = toEventSelector(
  getAbiItem({ abi: TYPEWRITER_ABI, name: "ForceExecuted" }),
);

type Transaction = {
  hash: Hex.Hex;
  from: Hex.Hex;
  to: Hex.Hex | null;
  input: Hex.Hex;
  gas: Hex.Hex;
  transactionIndex: Hex.Hex;
};

/**
 * Reads every settlement and `enqueue` of the canonical chain. A batch entry
 * is keyed by its authorization, like the events.
 */
export function readOnchain({
  app,
  chain,
  submissions,
}: {
  app: DeployedTypewriterApp;
  chain: Chain;
  submissions: readonly Submission[];
}): Effect.Effect<Onchain> {
  return Effect.gen(function* () {
    const keyByEnqueue = new Map(
      submissions.map((submission) => [
        submission.transactionHash,
        submission.key,
      ]),
    );
    const relayer = app.relayer.address.toLowerCase();
    const address = app.address.toLowerCase();

    const onchain: Onchain = {
      settlements: [],
      executed: [],
      batches: [],
      queueIndexes: new Map(),
      blockHashes: new Map(),
      executionHash: `0x${"0".repeat(64)}`,
      forceExecutions: [],
    };
    const keyByQueueIndex = new Map<bigint, string>();
    const queuedByIndex = new Map<
      bigint,
      { mutation: number; mutationData: Hex.Hex; authorizationData: Hex.Hex }
    >();

    const head = Number(yield* chain.request({ method: "eth_blockNumber" }));
    for (let number = 0; number <= head; number++) {
      const block = (yield* chain.request({
        method: "eth_getBlockByNumber",
        params: [Hex.fromNumber(number), true],
      }))!;
      onchain.blockHashes.set(BigInt(number), block.hash!);

      for (const transaction of block.transactions as unknown as Transaction[]) {
        if (transaction.to?.toLowerCase() !== address) continue;
        const receipt = (yield* chain.request({
          method: "eth_getTransactionReceipt",
          params: [transaction.hash],
        }))!;

        const inclusion: Inclusion = {
          blockNumber: BigInt(number),
          blockHash: block.hash!,
          blockTimestamp: BigInt(block.timestamp),
          transactionHash: transaction.hash,
          transactionIndex: Number(transaction.transactionIndex),
        };

        if (transaction.from.toLowerCase() !== relayer) {
          for (const log of receipt.logs) {
            const topics = log.topics as [Hex.Hex, ...Hex.Hex[]];
            if (topics[0] === FORCE_EXECUTED) {
              // A `forceExecute` the client sent, at its block's timestamp.
              const { args } = decodeEventLog({
                abi: TYPEWRITER_ABI,
                eventName: "ForceExecuted",
                topics,
                data: log.data,
                strict: true,
              });
              const queued = queuedByIndex.get(args.index)!;
              onchain.executionHash = accumulate(
                onchain.executionHash,
                queued.mutation,
                queued.mutationData,
                queued.authorizationData,
              );
              onchain.executed.push({
                key:
                  keyByQueueIndex.get(args.index) ??
                  `unknown queue index ${args.index}`,
                executionIndex: BigInt(onchain.executed.length),
                inclusion,
                timestamp: inclusion.blockTimestamp,
                batch: undefined,
                queueIndex: args.index,
              });
              onchain.forceExecutions.push(transaction.hash);

              continue;
            }
            const { args } = decodeEventLog({
              abi: TYPEWRITER_ABI,
              eventName: "ForceInclusionQueued",
              topics,
              data: log.data,
              strict: true,
            });
            onchain.queueIndexes.set(transaction.hash, args.index);
            queuedByIndex.set(args.index, args);
            keyByQueueIndex.set(
              args.index,
              keyByEnqueue.get(transaction.hash) ??
                `unsubmitted enqueue ${args.index}`,
            );
          }
          continue;
        }

        const [fromExecutionHash, pinnedTimestamp, batch, forceExecuteIndexes] =
          AbiFunction.decodeData(EXECUTE, transaction.input);
        const settlement: Settlement = {
          ...inclusion,
          reverted: receipt.status !== "0x1",
          mismatched: fromExecutionHash !== onchain.executionHash,

          executionIndexes: [],
          late:
            BigInt(pinnedTimestamp) > inclusion.blockTimestamp ||
            inclusion.blockTimestamp - BigInt(pinnedTimestamp) >
              BigInt(EXPIRATION_MARGIN),
          gasLimit: BigInt(transaction.gas),
          gasUsed: BigInt(receipt.gasUsed),
        };
        onchain.settlements.push(settlement);
        if (settlement.reverted) {
          continue;
        }

        const execute = (
          executed: Pick<Executed, "key" | "batch" | "queueIndex">,
        ) => {
          const executionIndex = BigInt(onchain.executed.length);
          settlement.executionIndexes.push(executionIndex);
          onchain.executed.push({
            ...executed,
            executionIndex,
            inclusion,
            timestamp: BigInt(pinnedTimestamp),
          });
        };
        if (batch.mutations.length > 0) {
          const keys = batch.authorizationData.map((authorizationData, i) => {
            onchain.executionHash = accumulate(
              onchain.executionHash,
              batch.mutations[i]!,
              batch.mutationData[i]!,
              authorizationData,
            );
            const key = mutationKey({
              name:
                batch.mutations[i] === BUILTIN_MUTATIONS.CreateAccount.id
                  ? "CreateAccount"
                  : "",
              authorization: decodeAuthorizationCalldata(authorizationData),
            });
            execute({
              key,
              batch: onchain.batches.length,
              queueIndex: undefined,
            });
            return key;
          });
          onchain.batches.push(keys);
        }
        for (const queueIndex of forceExecuteIndexes) {
          const queued = queuedByIndex.get(queueIndex)!;
          onchain.executionHash = accumulate(
            onchain.executionHash,
            queued.mutation,
            queued.mutationData,
            queued.authorizationData,
          );
          execute({
            key:
              keyByQueueIndex.get(queueIndex) ??
              `unknown queue index ${queueIndex}`,
            batch: undefined,
            queueIndex,
          });
        }
      }
    }
    return onchain;
  });
}
