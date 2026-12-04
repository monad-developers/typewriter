import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Predicate,
  Queue,
  Result,
  Schedule,
  Scheduler,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { AbiFunction, type Address, Hash, Hex } from "ox";
import {
  createStorageView,
  type StorageLayout,
  type StorageView,
} from "storage-layout";
import {
  createEVM,
  type EVM,
  type EvmError,
  type ExecuteResult,
} from "typewriter-evm";
import {
  decodeEventLog,
  formatEther,
  formatTransactionReceipt,
  type TransactionReceipt,
} from "viem";
import {
  type DeployedTypewriterApp,
  deployedApp,
  type MutationsConfig,
  type PrivilegedMutationName,
  type SequencingConfig,
  type SignedMutationName,
  type StorageConfig,
  type TypewriterApp,
  type TypewriterManifest,
} from "./config";
import { Database, type Db } from "./db";
import { deploymentLockKey, dropSchema } from "./db-migrate";
import {
  type AcceptedAtRow,
  accountStorage,
  type Checkpoint,
  clearMutationInclusion,
  deleteExecutionsFrom,
  includeBlockMutations,
  insertKeccakPreimages,
  insertMutations,
  insertSettlements,
  insertStorageSlots,
  moveCheckpoint,
  restoreAcceptedAt,
  type SettlementRow,
  selectAcceptedAt,
  selectCheckpoint,
  selectKeccakPreimages,
  selectSettlements,
  selectStorageSlots,
  upsertEnqueuedSlots,
} from "./db-query";
import type { TypewriterMutationSchema } from "./db-schema";
import {
  type CompiledStatement,
  compile,
  type DbError,
  type DbStatement,
} from "./db-transport";
import { resolveDeployment } from "./deploy";
import {
  EMPTY_BATCH,
  encodeBatchArg,
  encodeEnqueueCalldata,
  encodeExecuteCalldata,
  encodeMutationCalldata,
  type SchedulerAuthorization,
} from "./encoding";
import { accessList, gasLimit, groupByGas, settlementGas } from "./gas";
import { durationMs, startTimer } from "./logger";
import {
  executeInputSchema,
  mutationNameGuard,
  privilegedParamsSchema,
} from "./mutation-schema";
import {
  decodeSettlement,
  FORCE_EXECUTED,
  FORCE_INCLUSION_QUEUED,
  readChainLogs,
  SETTLED,
} from "./recovery";
import { makeRelayerLedger, maxSettlementCost } from "./relayer-balance";
import { Rpc, type RpcError } from "./rpc";
import { requestBlock, requestNonce } from "./rpc-request";
import {
  findSchedulerCredential,
  readSchedulerCredentials,
  schedulerOf,
  seedScheduler,
} from "./scheduler";
import {
  EXECUTE_EIP712_TYPES,
  EXPIRATION_MARGIN,
  MAX_FEE_PER_GAS,
  MAX_PRIORITY_FEE_PER_GAS,
  TYPEWRITER_ABI,
  TYPEWRITER_EIP712_DOMAIN,
} from "./typewriter-constants";
import {
  ChainIdMismatchError,
  type CreateTypewriterError,
  decodeRevert,
  EncodeMutationError,
  EnqueueHaltedError,
  EnqueueRevertedError,
  type ExecuteError,
  type ExecuteMutationError,
  ForceExecuteMismatchError,
  InvalidMutationError,
  MutationExpiresTooSoonError,
  MutationHaltedError,
  MutationRevertedError,
  MutationTooLargeError,
  PrivilegedParamsError,
  type ProgramError,
  ProgramStoppedError,
  RecoveryError,
  RelayerBalanceError,
  RestartRequiredError,
  type Revert,
  revertMessage,
  SchedulerCredentialError,
  SignTransactionError,
  TypewriterStoppedError,
  UnknownMutationError,
} from "./typewriter-errors";
import type {
  AcceptedMutation,
  Authorization,
  BatchEvent,
  BatchListener,
  BlockEvent,
  BlockListener,
  ExecuteInput,
  IncludedMutation,
  Inclusion,
  LandedSettlement,
  MutationEvent,
  MutationListener,
  On,
  PrivilegedMutationParams,
  ReceivedMutation,
  RejectedMutation,
  RuntimeBatch,
  RuntimeBlock,
  RuntimeMutation,
  RuntimeSettlement,
  SentSettlement,
  SettlementBase,
  TypewriterMutationInput,
} from "./typewriter-types";
import {
  type FetchedBlock,
  type LocalBlock,
  type LocalLog,
  watchChain,
} from "./watch";

export type StorageRootProperty<
  storageConfig extends StorageConfig,
  name extends "accounts" | "state",
> =
  StorageView<storageConfig, false> extends infer root
    ? name extends keyof root
      ? root[name]
      : never
    : never;

export type TypewriterEffect<
  storageConfig extends StorageConfig = StorageConfig,
  mutationsConfig extends MutationsConfig = MutationsConfig,
  sequencingConfig extends SequencingConfig = SequencingConfig,
> = {
  state: StorageRootProperty<storageConfig, "state">;
  accounts: StorageRootProperty<storageConfig, "accounts">;
  schema: TypewriterMutationSchema<mutationsConfig>;
  manifest: TypewriterManifest<mutationsConfig>;
  /** The deployment's contract. */
  address: Address.Address;
  /**
   * Whether this start deployed the contract, so the deployment is new and
   * its state is empty. `false` when it resumed an existing deployment.
   */
  isNewDeployment: boolean;
  execute: <const name extends SignedMutationName<mutationsConfig>>(
    submitted: TypewriterMutationInput<mutationsConfig, name>,
  ) => Effect.Effect<void, ExecuteError>;
  /**
   * Executes a privileged mutation as the scheduler, with no account or
   * signature: the scheduler's authority over the app. Only call it from your
   * own trusted code, never with input a client chose.
   */
  executePrivileged: <
    const name extends PrivilegedMutationName<mutationsConfig>,
  >(
    name: name,
    params: PrivilegedMutationParamsInput<storageConfig, mutationsConfig, name>,
  ) => Effect.Effect<void, ExecuteError>;
  on: On<sequencingConfig, mutationsConfig, Effect.Effect<() => void>>;
  /**
   * Accepts, submits and watches for blocks. It fails when the typewriter
   * can't continue, for example when it loses the deployment lock. Run it for
   * as long as the typewriter is in use.
   */
  program: Effect.Effect<never, ProgramError>;
};

/**
 * A privileged mutation's params, or a synchronous function that computes
 * them from the app's `state` just before the mutation executes, after every
 * execution before it in its batch.
 */
export type PrivilegedMutationParamsInput<
  storageConfig extends StorageConfig,
  mutationsConfig extends MutationsConfig,
  name extends PrivilegedMutationName<mutationsConfig>,
> =
  | PrivilegedMutationParams<mutationsConfig, name>
  | ((
      state: StorageRootProperty<storageConfig, "state">,
    ) => PrivilegedMutationParams<mutationsConfig, name>);

/** A privileged mutation that a trigger returns, to execute next. */
export type TriggeredMutation<
  storageConfig extends StorageConfig,
  mutationsConfig extends MutationsConfig,
> = {
  [name in PrivilegedMutationName<mutationsConfig>]: {
    name: name;
    params: PrivilegedMutationParamsInput<storageConfig, mutationsConfig, name>;
  };
}[PrivilegedMutationName<mutationsConfig>];

/**
 * Privileged mutations to execute right after a mutation is accepted, keyed
 * by that mutation's name. Each trigger gets the app's `state`, which already
 * holds the accepted mutation's writes, and the accepted mutation's event. The
 * mutations it returns execute next, in order, before anything else in the
 * batch, and don't fire triggers themselves. A trigger is synchronous and
 * holds up the batch while it runs, so keep it cheap. One that throws is
 * logged and fires nothing, and a returned mutation that is rejected is
 * logged and dropped.
 */
export type TypewriterTriggers<
  storageConfig extends StorageConfig = StorageConfig,
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = {
  [name in keyof mutationsConfig & string]?: (args: {
    state: StorageRootProperty<storageConfig, "state">;
    mutation: Extract<
      MutationEvent<mutationsConfig>,
      { name: name; status: "accepted" }
    >;
  }) => readonly TriggeredMutation<storageConfig, mutationsConfig>[];
};

const WATCH_BUFFER_SIZE = 16;

/** How many times startup reads a new start block after a reorg replaced one. */
const STARTUP_READ_RETRIES = 10;

const RPC_ERRORS = new Set([
  "RpcNetworkError",
  "RpcHttpError",
  "RpcResponseError",
  "RpcTimeoutError",
  "BlockNotFoundError",
]);

const SLOT_CACHE_MAX_ENTRIES = 200_000;

/** How many blocks a sent settlement waits before it is sent again. */
const REBROADCAST_BLOCKS = 3n;

/**
 * How often the runtime reads the relayer's balance at a final block, to
 * check it against its settlements' fees.
 */
const BALANCE_CHECK_INTERVAL_MS = 60_000;

type RuntimeExecuteInput = {
  mutation: { name: string; params: unknown } & ExecuteInput<
    Omit<Authorization, "signature">
  >;
  signature: Hex.Hex;
};

/** A mutation from `execute`, or the queue index of an enqueue to force-execute. */
type Work =
  | {
      mutation: ReceivedMutation;
      /** Resolves once the mutation's row commits, or fails once it is rejected. */
      reply: Deferred.Deferred<AcceptedMutation, ExecuteMutationError>;
    }
  | { queueIndex: bigint };

/** One execution in revm, alone, before it settles with others. */
type Execution = {
  mutation: { executionIndex: bigint };
  /** The `executionHash` it executed from. */
  fromExecutionHash: Hex.Hex;
  executeResult: Extract<ExecuteResult, { status: "success" }>;
  /** The calldata it executed with, alone. */
  calldata: Hex.Hex;
};

/**
 * Moves `value` to the `to` status in place, so everything that holds it
 * sees the change. `fields` are the fields that `to` adds.
 */
function updateStatus<
  from extends { status: string },
  to extends { status: string },
>(value: from, fields: Omit<to, Exclude<keyof from, "status">>): to {
  // @ts-expect-error `from` and `to` have different statuses, and `fields` sets it.
  return Object.assign(value, fields);
}

function updateMutationToAccepted(
  mutation: ReceivedMutation,
  executionIndex: bigint,
): AcceptedMutation {
  return updateStatus<ReceivedMutation, AcceptedMutation>(mutation, {
    status: "accepted",
    executionIndex,
  });
}

function updateMutationToRejected(
  mutation: ReceivedMutation,
  error: ExecuteMutationError,
): RejectedMutation {
  return updateStatus<ReceivedMutation, RejectedMutation>(mutation, {
    status: "rejected",
    error,
  });
}

function updateMutationToIncluded(
  mutation: AcceptedMutation,
  inclusion: Inclusion,
): IncludedMutation {
  return updateStatus<AcceptedMutation, IncludedMutation>(mutation, {
    ...inclusion,
    status: "included",
  });
}

function updateMutationToUnincluded(
  mutation: IncludedMutation,
): AcceptedMutation {
  const unincluded = mutation as Partial<IncludedMutation>;
  delete unincluded.blockNumber;
  delete unincluded.blockHash;
  delete unincluded.blockTimestamp;
  delete unincluded.transactionHash;
  delete unincluded.transactionIndex;
  unincluded.status = "accepted" as never;
  return unincluded as unknown as AcceptedMutation;
}

function mutationToEvent(mutation: RuntimeMutation): MutationEvent {
  const { config: _config, resolveParams: _resolveParams, ...event } = mutation;
  return event as MutationEvent;
}

function batchToEvent(batch: RuntimeBatch): BatchEvent {
  return {
    ...batch,
    mutations: batch.mutations.map(mutationToEvent),
  } as BatchEvent;
}

/**
 * The `execute` calldata of `mutation` alone, authorized by scheduler
 * credential `credentialID` without a signature, as revm runs it from the
 * scheduler. Fails if a field is malformed.
 */
function encodeMutation(
  mutation: ReceivedMutation,
  fromExecutionHash: Hex.Hex,
  timestamp: bigint,
  credentialID: bigint,
): Effect.Effect<Hex.Hex, EncodeMutationError> {
  return Effect.try({
    try: () =>
      encodeExecuteCalldata(
        fromExecutionHash,
        timestamp,
        encodeBatchArg([mutation]),
        [],
        { credentialID, signature: "0x" },
      ),
    catch: (cause) => new EncodeMutationError({ mutation, cause }),
  });
}

function toBlockParams(block: { number: bigint; timestamp: bigint }) {
  return {
    number: Hex.fromNumber(block.number),
    timestamp: Hex.fromNumber(block.timestamp),
  };
}

function settlementCalldata(
  settlement: Pick<
    RuntimeSettlement,
    "fromExecutionHash" | "timestamp" | "batch" | "queueIndexes"
  >,
  authorization: SchedulerAuthorization,
): Hex.Hex {
  return encodeExecuteCalldata(
    settlement.fromExecutionHash,
    settlement.timestamp,
    settlement.batch === undefined
      ? EMPTY_BATCH
      : encodeBatchArg(settlement.batch.mutations),
    settlement.queueIndexes,
    authorization,
  );
}

/** The arguments of an `enqueue` call, from its `ForceInclusionQueued` log. */
type ForceInclusionQueued = {
  index: bigint;
  mutation: number;
  mutationData: Hex.Hex;
  authorizationData: Hex.Hex;
};

function decodeForceInclusionQueued(log: LocalLog): ForceInclusionQueued {
  return decodeEventLog({
    abi: TYPEWRITER_ABI,
    eventName: "ForceInclusionQueued",
    topics: log.topics,
    data: log.data,
    strict: true,
  }).args;
}

const FORCE_EXECUTE_FUNCTION = AbiFunction.fromAbi(
  TYPEWRITER_ABI,
  "forceExecute",
);

/** The queue index that a `ForceExecuted` log executed. */
function decodeForceExecuted(log: LocalLog): bigint {
  return decodeEventLog({
    abi: TYPEWRITER_ABI,
    eventName: "ForceExecuted",
    topics: log.topics,
    data: log.data,
    strict: true,
  }).args.index;
}

/**
 * Where the force-inclusion queue's length is, and where each entry's
 * `enqueuedTimestamp` is, which `forceExecute` and `execute` zero.
 */
function queueLocations(layout: StorageLayout) {
  const queue = layout.storage.find(({ label }) => label === "queue")!;
  const entry = layout.types[layout.types[queue.type]!.base!]!;
  const timestamp = entry.members!.find(
    ({ label }) => label === "enqueuedTimestamp",
  )!;
  const lengthSlot = BigInt(queue.slot);
  const first = Hex.toBigInt(
    Hash.keccak256(Hex.padLeft(Hex.fromNumber(lengthSlot), 32)),
  );
  const words = BigInt(entry.numberOfBytes) / 32n;
  const toSlot = (slot: bigint) => Hex.padLeft(Hex.fromNumber(slot), 32);
  return {
    length: toSlot(lengthSlot),
    timestamp: (index: bigint) => ({
      slot: toSlot(first + index * words + BigInt(timestamp.slot)),
      shift: BigInt(timestamp.offset * 8),
    }),
  };
}

/**
 * Logs the relayer's balance at block `number`, with what its settlements
 * spent since the last log, and how many settlements of the recent average
 * fee it still pays for.
 */
function logRelayerBalance(
  relayer: Address.Address,
  balance: bigint,
  block: { number: bigint },
  since?: { spent: bigint; averageFee: bigint | undefined },
) {
  return Effect.logInfo("Relayer balance").pipe(
    Effect.annotateLogs({
      relayer,
      balance_mon: formatEther(balance),
      balance_wei: balance,
      block_number: block.number,
      ...(since !== undefined && { spent_mon: formatEther(since.spent) }),
      ...(since?.averageFee !== undefined &&
        since.averageFee > 0n && {
          runway_settlements: balance / since.averageFee,
        }),
    }),
  );
}

/** Fails when the relayer can't pay for one settlement of the most gas at `baseFee`. */
function checkRelayerBalance(
  relayer: Address.Address,
  balance: bigint,
  blockNumber: bigint,
  baseFee: bigint,
): Effect.Effect<void, RelayerBalanceError> {
  const required = maxSettlementCost(baseFee);
  if (balance < required) {
    return Effect.fail(
      new RelayerBalanceError({
        reason: "insufficient",
        relayer,
        blockNumber,
        balance,
        required,
      }),
    );
  }
  return Effect.void;
}

function createRuntimeState(
  app: DeployedTypewriterApp,
  db: Db,
  code: Hex.Hex,
  /** Reads slots of the app at the start block. */
  readSlots: (slots: Hex.Hex[]) => Effect.Effect<Hex.Hex[], RpcError>,
  /** The storage loads as of the executions before this index. */
  executionIndex: bigint,
): Effect.Effect<
  {
    evm: EVM;
    accounts: StorageView<StorageLayout, false>[string];
    state: StorageView<StorageLayout, false>[string];
    scheduler: ReturnType<typeof schedulerOf>;
    /** The keccak256 preimages the storage view enumerates mapping keys from. */
    preimages: Set<Hex.Hex>;
    invalidateStorageCache: (slots?: readonly Hex.Hex[]) => void;
  },
  DbError | EvmError | RpcError
> {
  return Effect.gen(function* () {
    const [preimageRows, storageRows] = yield* db.run([
      selectKeccakPreimages(app.typewriterSchema),
      selectStorageSlots(app.typewriterSchema, executionIndex),
    ]);
    const preimages = new Set(preimageRows.map((row) => row.preimage));
    const initialAccountStorage = accountStorage(
      storageRows as { slot: Hex.Hex; value: Hex.Hex }[],
    );
    yield* seedScheduler(
      app.storageLayout,
      initialAccountStorage,
      preimages,
      readSlots,
    );

    if (code === "0x") {
      yield* Effect.logWarning(
        "Detected no contract code at the typewriter address; mutations will execute without it",
      ).pipe(Effect.annotateLogs({ address: app.address }));
    }
    const evm = yield* createEVM({
      spec: app.hardfork,
      chain_id: app.chainId,
      accounts: {
        [app.address]: {
          code: code === "0x" ? undefined : code,
          storage: initialAccountStorage,
        },
      },
    });

    const slotCache = new Map<Hex.Hex, Hex.Hex>();
    const invalidateStorageCache = (slots?: readonly Hex.Hex[]) => {
      if (slots === undefined) {
        slotCache.clear();
        return;
      }

      for (const slot of slots) {
        slotCache.delete(slot);
      }
    };

    const storageProxy = createStorageView(
      app.storageLayout,
      (slots) => {
        const missingSlots = slots.filter((slot) => !slotCache.has(slot));
        if (missingSlots.length > 0) {
          const fetched = Effect.runSync(
            evm.readStorage({ address: app.address, slots: missingSlots }),
          );
          for (const [slot, value] of Object.entries(fetched) as [
            Hex.Hex,
            Hex.Hex,
          ][]) {
            slotCache.set(slot, value);
          }

          while (slotCache.size > SLOT_CACHE_MAX_ENTRIES) {
            const oldestSlot = slotCache.keys().next().value;
            slotCache.delete(oldestSlot!);
          }
        }

        return slots.map((slot) => slotCache.get(slot)!);
      },
      preimages,
    );

    return {
      evm,
      // biome-ignore lint/complexity/useLiteralKeys: generic storage layouts expose root variables through an index signature.
      accounts: storageProxy["accounts"],
      // biome-ignore lint/complexity/useLiteralKeys: generic storage layouts expose root variables through an index signature.
      state: storageProxy["state"],
      scheduler: schedulerOf(storageProxy),
      preimages,
      invalidateStorageCache,
    };
  });
}

export function createTypewriterEffect<
  const storageConfig extends StorageConfig,
  const mutationsConfig extends MutationsConfig,
  const sequencingConfig extends SequencingConfig,
>(
  config: TypewriterApp,
  /**
   * Internal, for the simulation only: the contract it deployed itself, which
   * an empty schema resumes. Not part of `createTypewriter`.
   */
  simulationAddress?: Address.Address,
): Effect.Effect<
  TypewriterEffect<storageConfig, mutationsConfig, sequencingConfig>,
  CreateTypewriterError,
  Database | Rpc | Scope.Scope
> {
  return Effect.gen(function* () {
    // TODO(kyle) validate the fixed Typewriter entrypoints

    // -------------------------------------------------------------------------
    // Startup

    const database = yield* Database;
    const rpc = yield* Rpc;
    const scope = yield* Scope.Scope;

    const [chainIds] = yield* Effect.all(
      [
        rpc.requestEach({ method: "eth_chainId" }),
        rpc.requestEach({
          method: "eth_getBlockByNumber",
          params: ["finalized", false],
        }),
      ],
      { concurrency: "unbounded" },
    );
    for (const { origin, result } of chainIds) {
      const actual = Hex.toNumber(result);
      if (actual !== config.chainId) {
        return yield* new ChainIdMismatchError({
          origin,
          expected: config.chainId,
          actual,
        });
      }
    }

    // A process waits here for as long as another holds the deployment, as a
    // new process in a rolling deploy does. Every query from here on runs on
    // the session that holds the lock, so nothing commits once it is lost.
    const { db, lost: lockLost } = yield* database.lock(
      deploymentLockKey(config.deployment),
    );
    if (config.dev) {
      // The schema lasts as long as this process's chain. The finalizer runs
      // before the lock is released, since it is added after it.
      yield* Effect.addFinalizer(() =>
        dropSchema(db, config.deployment).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to drop dev schema", cause),
          ),
        ),
      );
    }

    const deployment = yield* resolveDeployment(config, db, simulationAddress);
    const app = deployedApp(config, deployment.address);
    const executionHashSlot = Hex.padLeft(
      Hex.fromNumber(
        BigInt(
          app.storageLayout.storage.find(
            ({ label }) => label === "executionHash",
          )!.slot,
        ),
      ),
      32,
    );

    const [checkpoint] = (yield* db.run(
      selectCheckpoint(app.typewriterSchema),
    )) as Checkpoint[];
    if (checkpoint === undefined) {
      return yield* new RecoveryError({
        reason: "the schema has no checkpoint",
      });
    }

    // The calldata of every settlement accepted since the checkpoint, which
    // recovery reconciles with the chain.
    const stored = (yield* db.run(
      selectSettlements(app.typewriterSchema),
    )) as SettlementRow[];
    // When the rows recovery inserts again were first accepted.
    const acceptedAt = (
      (yield* db.run(
        selectAcceptedAt(app.mutationSchema, checkpoint.execution_index),
      )) as AcceptedAtRow[][]
    ).flat();

    // The runtime runs from this block. Each read is by its hash, so it sees
    // the same block on any provider. A reorg can replace it before the reads
    // are done, and then they all start again from the new latest block. It
    // is at or after the deployment, even on a provider that lags.
    const {
      startBlock,
      startNonce,
      startBalance,
      runtimeState: {
        evm,
        accounts,
        state,
        scheduler,
        preimages,
        invalidateStorageCache,
      },
    } = yield* Effect.gen(function* () {
      const startBlock = yield* requestBlock("latest").pipe(
        Effect.repeat({
          until: (block) =>
            deployment.deployedIn === undefined ||
            block.number >= deployment.deployedIn,
          schedule: Schedule.spaced(
            Duration.millis(app.blockPollingIntervalMs),
          ),
        }),
      );
      const [code, startNonce, startBalance] = yield* Effect.all(
        [
          rpc.request({
            method: "eth_getCode",
            params: [app.address, { blockHash: startBlock.hash }],
          }),
          // At the start block, as the balance is, so the ledger sees the
          // fees of every transaction the relayer sends after it.
          requestNonce(app.relayer.address, startBlock.hash),
          rpc
            .request({
              method: "eth_getBalance",
              params: [app.relayer.address, { blockHash: startBlock.hash }],
            })
            .pipe(Effect.map(Hex.toBigInt)),
        ],
        { concurrency: "unbounded" },
      );
      const runtimeState = yield* createRuntimeState(
        app,
        db,
        code,
        (slots) =>
          Effect.forEach(
            slots,
            (slot) =>
              rpc.request({
                method: "eth_getStorageAt",
                params: [app.address, slot, { blockHash: startBlock.hash }],
              }),
            { concurrency: "unbounded" },
          ),
        checkpoint.execution_index,
      );
      return { startBlock, code, startNonce, startBalance, runtimeState };
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Failed to read the start block", error),
      ),
      Effect.retry({
        while: (error) => RPC_ERRORS.has(error._tag),
        times: STARTUP_READ_RETRIES,
        schedule: Schedule.spaced(Duration.millis(app.blockPollingIntervalMs)),
      }),
    );

    yield* logRelayerBalance(app.relayer.address, startBalance, startBlock);
    yield* checkRelayerBalance(
      app.relayer.address,
      startBalance,
      startBlock.number,
      startBlock.baseFeePerGas ?? 0n,
    );

    // Every settlement is authorized by the scheduler's credential. revm runs
    // each execution from the scheduler without a signature, against the
    // scheduler as of the start block, since only the scheduler's own
    // functions change it and revm never runs them. So `execute` in revm
    // checks the credential's expiration at each settlement's timestamp, but
    // never sees it removed: a settlement after its removal reverts onchain.
    const schedulerCredentialID = findSchedulerCredential(
      readSchedulerCredentials(scheduler),
      app.scheduler.address,
      startBlock.timestamp,
    );
    if (schedulerCredentialID === undefined) {
      return yield* new SchedulerCredentialError({
        scheduler: app.scheduler.address,
        address: app.address,
        credentialID: undefined,
        reason: "it has no live scheduler credential",
      });
    }
    // The ID that removing this scheduler's credential takes.
    yield* Effect.logInfo("Using scheduler credential").pipe(
      Effect.annotateLogs({
        scheduler: app.scheduler.address,
        credential_id: schedulerCredentialID,
        relayer: app.relayer.address,
      }),
    );
    /**
     * Fails if `revert` is `execute` rejecting the scheduler's credential.
     * revm calls it from the scheduler without a signature, so these errors
     * mean only that the credential expired or is gone, never that the
     * mutation is at fault.
     */
    const checkSchedulerCredential = (revert: Revert) =>
      revert.errorName === "SchedulerCredentialExpired" ||
      revert.errorName === "SchedulerCredentialNotFound"
        ? Effect.fail(
            new SchedulerCredentialError({
              scheduler: app.scheduler.address,
              address: app.address,
              credentialID: schedulerCredentialID,
              reason: revertMessage(
                `credential ${schedulerCredentialID} fails \`execute\` in revm`,
                revert,
              ),
            }),
          )
        : Effect.void;
    /** Whether the scheduler sends what it authorizes, so no signature is needed. */
    const schedulerRelays =
      app.scheduler.address.toLowerCase() === app.relayer.address.toLowerCase();
    /** The relayer's balance as the runtime's settlements change it. */
    const relayerLedger = makeRelayerLedger({
      balance: startBalance,
      number: startBlock.number,
    });
    let relayerCheckedAt = yield* Clock.currentTimeMillis;

    // A settlement this database stored can still land until a block past it
    // is final, so recovery replays up to one, unless none is stored. A
    // provider that lags can't take the checkpoint back.
    const reconciled = yield* requestBlock("finalized").pipe(
      Effect.repeat({
        until: (block) =>
          block.number >= checkpoint.block_number &&
          (stored.length === 0 || block.number >= startBlock.number),
        schedule: Schedule.spaced(Duration.millis(app.blockPollingIntervalMs)),
      }),
    );
    // The checkpoint is final, so it's still on the chain, unless the
    // database belongs to another one. Read by hash: by number, a provider
    // that lags can still answer with a block a reorg has since replaced.
    yield* requestBlock(checkpoint.block_hash).pipe(
      Effect.catchTag("BlockNotFoundError", () =>
        Effect.fail(
          new RecoveryError({
            reason: `the checkpoint is block ${checkpoint.block_number} ${checkpoint.block_hash}, which the chain doesn't have`,
          }),
        ),
      ),
    );
    // -------------------------------------------------------------------------
    // State

    /** The chain's newest block, not the watch's, so a lagging watch can't make settlements land late. */
    let latest = {
      number: startBlock.number,
      timestamp: startBlock.timestamp,
    };
    let nextExecutionIndex = checkpoint.execution_index;
    let nextNonce = startNonce;
    let nextBatchId = Math.max(
      checkpoint.next_batch_id,
      ...stored.map(({ batch_id }) => (batch_id ?? -1) + 1),
    );
    /** Every settlement not yet final, in nonce order. */
    let settlements: RuntimeSettlement[] = [];
    /**
     * Blocks with enqueues or force-executions, which the evm replays once
     * they are final.
     */
    let unfinalizedLogBlocks: LocalBlock[] = [];
    /** Receipts of sent settlements, requested as soon as the watch fetches their block. */
    const prefetchedReceipts = new Map<
      string,
      { number: bigint; receipt: Fiber.Fiber<TransactionReceipt | undefined> }
    >();

    /** Guards the evm. Whoever executes a group holds it for the whole group. */
    const withEvm = Semaphore.withPermits(yield* Semaphore.make(1), 1);

    const inbox = yield* Queue.unbounded<Work>();
    yield* Scope.addFinalizer(scope, Queue.shutdown(inbox));
    const stopped = yield* Deferred.make<never, TypewriterStoppedError>();

    const mutationListeners = new Set<MutationListener>();
    const batchListeners = new Set<BatchListener>();
    const blockListeners = new Set<BlockListener<"fifo" | "batch">>();

    // `execute` takes only the mutations accounts sign, and `executePrivileged`
    // only the privileged ones, which encode with no authorization.
    const signedMutations = Object.entries(app.mutations).filter(
      ([, config]) => config.privileged !== true,
    );
    const privilegedMutations = Object.entries(app.mutations).filter(
      ([, config]) => config.privileged === true,
    );
    const isMutationName = mutationNameGuard(
      signedMutations.map(([name]) => name),
    );
    const isPrivilegedMutationName = mutationNameGuard(
      privilegedMutations.map(([name]) => name),
    );
    const executeInputSchemas = new Map(
      signedMutations.map(([name, config]) => [
        name,
        executeInputSchema(name, config.params),
      ]),
    );
    const privilegedParamsSchemas = new Map(
      privilegedMutations.map(([name, config]) => [
        name,
        privilegedParamsSchema(config.params),
      ]),
    );
    const batchOrderByName = new Map(
      (app.sequencing.order === "batch" ? app.sequencing.batchOrder : []).map(
        (name, position) => [name, position],
      ),
    );
    // -------------------------------------------------------------------------
    // Events and persistence

    /** Calls `listeners` with `event`, which is built now and delivered later. */
    const emit = <event>(
      name: "mutation" | "batch" | "block",
      listeners: ReadonlySet<(event: event) => void>,
      event: event,
      copy: (event: event) => event = structuredClone,
    ) =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const warn = (error: unknown) =>
          Effect.logWarning("Failed event listener", error).pipe(
            Effect.annotateLogs({ event: name }),
          );
        yield* Effect.forEach(
          listeners,
          (cb) =>
            Effect.try({
              try: () => {
                const result: unknown = cb(copy(event));
                if (Predicate.isPromise(result)) {
                  result.catch((error) =>
                    Effect.runForkWith(context)(warn(error)),
                  );
                }
              },
              catch: (error) => error,
            }).pipe(Effect.catch(warn)),
          { discard: true },
        );
      });

    const emitMutation = (mutation: RuntimeMutation) =>
      emit(
        "mutation",
        mutationListeners,
        mutationToEvent(mutation),
        (event) => {
          if (event.status !== "rejected") return structuredClone(event);
          const { error, ...rest } = event;
          return { ...structuredClone(rest), error };
        },
      );

    const emitBatch = (batch: RuntimeBatch) =>
      app.sequencing.order === "batch"
        ? emit("batch", batchListeners, batchToEvent(batch))
        : Effect.void;

    const emitBlock = (block: RuntimeBlock) => {
      const { batches, ...rest } = block;
      return [
        emit(
          "block",
          blockListeners,
          (app.sequencing.order === "fifo"
            ? {
                ...rest,
                mutations: batches.flatMap((batch) =>
                  batch.mutations.map(mutationToEvent),
                ),
              }
            : { ...rest, batches: batches.map(batchToEvent) }) as BlockEvent<
            "fifo" | "batch"
          >,
        ),
        ...batches.flatMap((batch) => [
          emitBatch(batch),
          ...batch.mutations.map(emitMutation),
        ]),
      ];
    };

    /**
     * The database writer. Every write goes through its queue, so writes
     * commit in the order they are queued, many in one transaction.
     */
    const writes = yield* Queue.unbounded<{
      statements: CompiledStatement[];
      committed: Deferred.Deferred<void>;
    }>();
    yield* Scope.addFinalizer(scope, Queue.shutdown(writes));

    /** Queues `statements` now, and returns what resolves once they commit. */
    const write = (statements: DbStatement<unknown>[]) => {
      const committed = Deferred.makeUnsafe<void>();
      Queue.offerUnsafe(writes, {
        statements: statements.map(compile),
        committed,
      });
      return committed;
    };

    /**
     * Replies and events. Each is queued once its write commits, and the
     * writer resolves writes in order, so they run in the order the writes
     * were queued.
     */
    const emits = yield* Queue.unbounded<Effect.Effect<void>[]>();
    yield* Scope.addFinalizer(scope, Queue.shutdown(emits));

    /**
     * Queues `statements` to commit, and then runs `after`, in the order the
     * commits were queued, without waiting for it here.
     */
    const commit = (
      statements: DbStatement<unknown>[],
      after: Effect.Effect<void>[],
    ) =>
      Deferred.await(write(statements)).pipe(
        Effect.andThen(Queue.offer(emits, after)),
        Effect.forkIn(scope),
        Effect.asVoid,
      );

    /** Broadcasts a settlement for the first time, once its row has committed. */
    const send = (settlement: SentSettlement) =>
      Effect.suspend(() => {
        settlement.committed = true;
        return Effect.logDebug("Sending settlement transaction").pipe(
          Effect.annotateLogs({
            nonce: settlement.nonce,
            transaction_hash: settlement.hash,
            gas_limit: settlement.gasLimit,
            mutation_count: settlement.batch?.mutations.length ?? 0,
            enqueue_count: settlement.queueIndexes.length,
          }),
          Effect.andThen(broadcast(settlement)),
          Effect.asVoid,
        );
      });

    const emitterProgram = Effect.forever(
      Effect.gen(function* () {
        for (const event of yield* Queue.take(emits)) yield* event;
      }),
    );

    const writerProgram = Effect.forever(
      Effect.gen(function* () {
        const jobs = yield* Queue.takeAll(writes);
        const statements = jobs.flatMap(({ statements }) => statements);
        if (statements.length > 0) {
          const startedAt = yield* startTimer;
          yield* db.run(statements);
          yield* Effect.logDebug("Persisted runtime writes").pipe(
            Effect.annotateLogs({
              job_count: jobs.length,
              duration: yield* durationMs(startedAt),
            }),
          );
        }
        for (const { committed } of jobs) {
          yield* Deferred.succeed(committed, undefined);
        }
      }),
    );

    // -------------------------------------------------------------------------
    // Submission

    // Sends to every provider, and is sent again until it lands, so a
    // provider that fails or answers wrongly only delays it.
    const broadcast = (
      settlement: Pick<SentSettlement, "raw" | "hash" | "nonce">,
    ) =>
      rpc
        .requestAll({
          method: "eth_sendRawTransaction",
          params: [settlement.raw],
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logDebug("Failed settlement broadcast", error).pipe(
              Effect.annotateLogs({
                transaction_hash: settlement.hash,
                nonce: settlement.nonce,
              }),
            ),
          ),
          Effect.forkIn(scope),
        );

    /**
     * Signs the transaction that sends `settlement` from the relayer. Unless
     * the relayer is the scheduler, the scheduler first signs the settlement
     * for it.
     */
    const sign = (settlement: SettlementBase) =>
      Effect.tryPromise({
        try: async (): Promise<{ raw: Hex.Hex; calldata: Hex.Hex }> => {
          const signature = schedulerRelays
            ? "0x"
            : await app.scheduler.signTypedData({
                domain: {
                  ...TYPEWRITER_EIP712_DOMAIN,
                  chainId: app.chainId,
                  verifyingContract: app.address,
                },
                types: EXECUTE_EIP712_TYPES,
                primaryType: "Execute",
                message: {
                  fromExecutionHash: settlement.fromExecutionHash,
                  toExecutionHash: settlement.toExecutionHash,
                  timestamp: Number(settlement.timestamp),
                  relayer: app.relayer.address,
                },
              });
          const calldata = settlementCalldata(settlement, {
            credentialID: schedulerCredentialID,
            signature,
          });
          const raw = (await app.relayer.signTransaction({
            type: "eip1559",
            chainId: app.chainId,
            nonce: settlement.nonce,
            to: app.address,
            data: calldata,
            gas: BigInt(settlement.gasLimit),
            accessList: settlement.accessList,
            maxFeePerGas: MAX_FEE_PER_GAS,
            maxPriorityFeePerGas: MAX_PRIORITY_FEE_PER_GAS,
          })) as Hex.Hex;
          return { raw, calldata };
        },
        catch: (cause) => new SignTransactionError({ cause }),
      });

    // -------------------------------------------------------------------------
    // Execution in the evm, always under `withEvm`

    const readExecutionHash = evm
      .readStorage({ address: app.address, slots: [executionHashSlot] })
      .pipe(Effect.map((values) => Hex.padLeft(Object.values(values)[0]!, 32)));

    /** Updates the storage view for an execution. */
    const recordExecution = (
      executeResult: ExecuteResult,
      newPreimages: Hex.Hex[],
    ) => {
      invalidateStorageCache(
        executeResult.slot_writes.map((write) => write.slot),
      );
      for (const preimage of executeResult.keccak_preimages) {
        if (preimages.has(preimage)) continue;
        preimages.add(preimage);
        newPreimages.push(preimage);
      }
    };

    /** Rejects a mutation whose authorization or credential expires before `minExpiration`. */
    const checkExpiration = (
      mutation: ReceivedMutation,
      minExpiration: number,
    ): Effect.Effect<void, MutationExpiresTooSoonError> =>
      Effect.gen(function* () {
        const { authorization } = mutation;
        // A privileged mutation doesn't expire.
        if (authorization === undefined) return;
        if (
          authorization.expiration !== 0 &&
          authorization.expiration < minExpiration
        ) {
          return yield* new MutationExpiresTooSoonError({
            expiration: authorization.expiration,
            minExpiration,
          });
        }

        if (mutation.name === "CreateAccount") return;
        const { credentials } = (
          accounts as unknown as Record<
            Hex.Hex,
            {
              credentials: { [index: number]: { expiration: number } };
            }
          >
        )[authorization.accountID]!;
        const credentialExpiration =
          credentials[Number(authorization.credentialID)]!.expiration;
        if (
          credentialExpiration !== 0 &&
          credentialExpiration < minExpiration
        ) {
          return yield* new MutationExpiresTooSoonError({
            expiration: credentialExpiration,
            minExpiration,
          });
        }
      });

    /**
     * Computes the params of a privileged mutation submitted with a function
     * of state, from the state it is about to execute against: after every
     * execution before it in its group. It fails, rejecting only the
     * mutation, if the function throws, isn't synchronous, or returns params
     * that don't fit the mutation.
     */
    const resolveParams = (
      mutation: ReceivedMutation,
    ): Effect.Effect<void, PrivilegedParamsError> =>
      Effect.gen(function* () {
        const resolve = mutation.resolveParams;
        if (resolve === undefined) return;
        delete mutation.resolveParams;
        const result = yield* Effect.try({
          try: () => resolve(state),
          catch: (cause) =>
            new PrivilegedParamsError({ mutation: mutation.name, cause }),
        });
        if (
          typeof (result as PromiseLike<unknown> | undefined)?.then ===
          "function"
        ) {
          return yield* new PrivilegedParamsError({
            mutation: mutation.name,
            cause: new Error(
              "A privileged mutation's params function must return its params synchronously, not a promise",
            ),
          });
        }
        mutation.params = yield* Schema.decodeUnknownEffect(
          privilegedParamsSchemas.get(mutation.name)!,
        )(structuredClone(result)).pipe(
          Effect.mapError(
            (cause) =>
              new PrivilegedParamsError({ mutation: mutation.name, cause }),
          ),
        );
      });

    /**
     * The privileged mutations that `mutation`'s trigger returns, to execute
     * right after it. A trigger that throws or returns something other than
     * an array is logged and fires nothing, and an entry that names no
     * privileged mutation is logged and skipped, so a broken trigger never
     * stops a batch.
     */
    const fireTrigger = (
      mutation: AcceptedMutation,
    ): Effect.Effect<ReceivedMutation[]> =>
      Effect.gen(function* () {
        const trigger = app.triggers.get(mutation.name);
        if (trigger === undefined) return [];
        const log = (message: string, cause?: unknown) =>
          Effect.logError(message, cause).pipe(
            Effect.annotateLogs({ trigger: mutation.name }),
          );
        const result = yield* Effect.result(
          Effect.try({
            try: () =>
              trigger({
                state,
                mutation: structuredClone(mutationToEvent(mutation)),
              }),
            catch: (cause) => cause,
          }),
        );
        if (Result.isFailure(result)) {
          yield* log("Failed trigger", result.failure);
          return [];
        }
        if (!Array.isArray(result.success)) {
          yield* log(
            "A trigger must return an array of privileged mutations synchronously",
          );
          return [];
        }
        const triggered: ReceivedMutation[] = [];
        for (const entry of result.success as unknown[]) {
          const { name, params } = (entry ?? {}) as {
            name?: unknown;
            params?: unknown;
          };
          if (!isPrivilegedMutationName(name)) {
            yield* log(
              `A trigger returned ${String(name)}, which is not a privileged mutation`,
            );
            continue;
          }
          // Params, static or a function of state, are checked just before
          // the mutation executes, like a function's from `executePrivileged`.
          triggered.push({
            name,
            params: undefined,
            authorization: undefined,
            resolveParams:
              typeof params === "function"
                ? (params as (state: unknown) => unknown)
                : () => params,
            status: "received",
            config: app.mutations[name]!,
          });
        }
        return triggered;
      });

    const executeMutation = (
      mutation: ReceivedMutation,
      newPreimages: Hex.Hex[],
      block: { number: bigint; timestamp: bigint },
      /**
       * `accepted`: a mutation accepted before, executing again, which can't
       * be rejected for its expiration margin: an earlier settlement of it
       * could still land within it. `onchain`: one that executed onchain,
       * which only has to execute again.
       */
      again?: "accepted" | "onchain",
    ) =>
      Effect.gen(function* () {
        const { timestamp } = block;
        yield* resolveParams(mutation);
        const fromExecutionHash = yield* readExecutionHash;
        const calldata = yield* encodeMutation(
          mutation,
          fromExecutionHash,
          timestamp,
          schedulerCredentialID,
        );
        if (again === undefined) {
          yield* checkExpiration(
            mutation,
            Number(timestamp) + EXPIRATION_MARGIN,
          );
        }
        const executeResult = yield* evm.execute({
          from: app.scheduler.address,
          to: app.address,
          data: calldata,
          block: toBlockParams(block),
        });
        if (executeResult.status === "revert") {
          const revert = decodeRevert(app.abi, executeResult.data);
          yield* checkSchedulerCredential(revert);
          return yield* new MutationRevertedError(revert);
        }
        if (executeResult.status === "halt") {
          return yield* new MutationHaltedError({
            reason: executeResult.reason,
          });
        }
        if (
          again !== "onchain" &&
          executeResult.gas_used > settlementGas(app.hardfork)
        ) {
          yield* evm.revertJournals({
            journal_ids: [executeResult.journal_id],
          });
          invalidateStorageCache();
          return yield* new MutationTooLargeError({
            gas: executeResult.gas_used,
          });
        }
        recordExecution(executeResult, newPreimages);
        return {
          mutation: updateMutationToAccepted(mutation, nextExecutionIndex++),
          fromExecutionHash,
          executeResult,
          calldata,
        };
      });

    /**
     * Force-executes an enqueue, or returns `undefined` if it fails, unless
     * it fails on the scheduler's credential, which stops the runtime.
     */
    const executeEnqueue = (
      queueIndex: bigint,
      newPreimages: Hex.Hex[],
      block: { number: bigint; timestamp: bigint },
    ) =>
      Effect.gen(function* () {
        const fromExecutionHash = yield* readExecutionHash;
        const calldata = encodeExecuteCalldata(
          fromExecutionHash,
          block.timestamp,
          EMPTY_BATCH,
          [queueIndex],
          { credentialID: schedulerCredentialID, signature: "0x" },
        );
        const executeResult = yield* evm.execute({
          from: app.scheduler.address,
          to: app.address,
          data: calldata,
          block: toBlockParams(block),
        });
        if (
          executeResult.status === "success" &&
          executeResult.gas_used <= settlementGas(app.hardfork)
        ) {
          recordExecution(executeResult, newPreimages);
          return {
            queueIndex,
            mutation: { executionIndex: nextExecutionIndex++ },
            fromExecutionHash,
            executeResult,
            calldata,
          };
        }
        if (executeResult.status === "success") {
          yield* evm.revertJournals({
            journal_ids: [executeResult.journal_id],
          });
          invalidateStorageCache();
        }
        const revert =
          executeResult.status === "revert"
            ? decodeRevert(app.abi, executeResult.data)
            : undefined;
        if (revert !== undefined) yield* checkSchedulerCredential(revert);
        yield* Effect.logWarning(
          revert !== undefined
            ? revertMessage("Discarded enqueued mutation", revert)
            : "Discarded enqueued mutation",
        ).pipe(Effect.annotateLogs({ queue_index: queueIndex }));
        return undefined;
      });

    /**
     * Executes a group: its mutations, then its enqueues. What executes is
     * split into settlements, each signed with the next nonce. Returns the
     * group's rows, settlements included, and what runs once they commit:
     * each settlement's broadcast, each `reply`, and the events. A settlement
     * is sent only once its row has committed, so a process that starts
     * after a crash knows every settlement that can land.
     */
    const executeGroup = (
      received: {
        mutation: ReceivedMutation;
        reply?: Deferred.Deferred<AcceptedMutation, ExecuteMutationError>;
      }[],
      queueIndexes: bigint[],
      /** Mutations accepted before, executing again after a restart. */
      again?: "accepted",
      /** The block to execute at, `latest` unless given. */
      at?: { number: bigint; timestamp: bigint },
    ) =>
      Effect.gen(function* () {
        const block = at ?? latest;
        // Preimages are loaded from Postgres at startup and survive rewinds.
        const newPreimages: Hex.Hex[] = [];
        const accepted: (Execution & { mutation: AcceptedMutation })[] = [];
        const outcomes: (AcceptedMutation | RejectedMutation)[] = [];
        // Each call is answered once the group commits, rejected or not, with
        // its event, so a crash before then leaves the call unanswered.
        const replies: Effect.Effect<void>[] = [];
        const run = (
          mutation: ReceivedMutation,
          reply:
            | Deferred.Deferred<AcceptedMutation, ExecuteMutationError>
            | undefined,
        ) =>
          Effect.gen(function* () {
            const result = yield* Effect.result(
              executeMutation(mutation, newPreimages, block, again),
            );
            if (Result.isFailure(result)) {
              if (result.failure._tag === "SchedulerCredentialError") {
                return yield* result.failure;
              }
              outcomes.push(updateMutationToRejected(mutation, result.failure));
              if (reply) {
                replies.push(
                  Deferred.fail(reply, result.failure).pipe(Effect.asVoid),
                );
              }
              return undefined;
            }
            accepted.push(result.success);
            outcomes.push(result.success.mutation);
            if (reply) {
              replies.push(
                Deferred.succeed(reply, result.success.mutation).pipe(
                  Effect.asVoid,
                ),
              );
            }
            return result.success.mutation;
          });
        for (const { mutation, reply } of received) {
          const acceptedMutation = yield* run(mutation, reply);
          // A mutation executing again already has its triggered mutations
          // among those executing again.
          if (acceptedMutation === undefined || again !== undefined) continue;
          // Triggered mutations don't fire triggers.
          for (const triggered of yield* fireTrigger(acceptedMutation)) {
            const result = yield* run(triggered, undefined);
            if (result === undefined) {
              const rejected = outcomes.at(-1) as RejectedMutation;
              yield* Effect.logWarning(
                "Rejected triggered mutation",
                rejected.error,
              ).pipe(
                Effect.annotateLogs({
                  trigger: acceptedMutation.name,
                  mutation: triggered.name,
                }),
              );
            }
          }
        }
        const forced: (Execution & { queueIndex: bigint })[] = [];
        for (const queueIndex of queueIndexes) {
          const execution = yield* executeEnqueue(
            queueIndex,
            newPreimages,
            block,
          );
          if (execution !== undefined) forced.push(execution);
        }
        const toExecutionHash = yield* readExecutionHash;

        // Rejections commit nothing, so they can be delivered before the
        // group commits.
        const rejections = outcomes
          .filter(({ status }) => status === "rejected")
          .map(emitMutation);
        const events = outcomes
          .filter(({ status }) => status !== "rejected")
          .map(emitMutation);
        const executions = [...accepted, ...forced];
        const executionGroups = groupByGas(
          app.hardfork,
          executions,
          !schedulerRelays,
        );
        const groups = executionGroups.map((group, i): SettlementBase => {
          const mutations = group.flatMap((execution) =>
            "queueIndex" in execution ? [] : [execution.mutation],
          );
          let groupBatch: RuntimeBatch | undefined;
          if (mutations.length > 0) {
            groupBatch = { status: "accepted", id: nextBatchId++, mutations };
            events.push(emitBatch(groupBatch));
          }
          return {
            nonce: nextNonce++,
            timestamp: block.timestamp,
            fromExecutionHash: group[0]!.fromExecutionHash,
            fromExecutionIndex: group[0]!.mutation.executionIndex,
            toExecutionHash:
              executionGroups[i + 1]?.[0]?.fromExecutionHash ?? toExecutionHash,
            batch: groupBatch,
            queueIndexes: group.flatMap((execution) =>
              "queueIndex" in execution ? [execution.queueIndex] : [],
            ),
            journalIds: group.map(
              ({ executeResult }) => executeResult.journal_id,
            ),
            gasLimit: gasLimit(app.hardfork, group, !schedulerRelays),
            accessList: accessList(app.hardfork, group),
          };
        });
        // Signed under the evm lock, so in nonce order.
        const sent: { settlement: SentSettlement; calldata: Hex.Hex }[] = [];
        for (const group of groups) {
          const { raw, calldata } = yield* sign(group);
          const settlement: SentSettlement = {
            ...group,
            status: "sent",
            raw,
            hash: Hash.keccak256(raw),
            committed: false,
            sentAt: latest.number,
          };
          settlements.push(settlement);
          sent.push({ settlement, calldata });
        }
        return {
          statements: [
            ...insertMutations(
              app.mutationSchema,
              accepted.map(({ mutation }) => mutation),
            ),
            ...insertStorageSlots(app.typewriterSchema, executions),
            ...insertKeccakPreimages(app.typewriterSchema, newPreimages),
            ...insertSettlements(
              app.typewriterSchema,
              sent.map(({ settlement, calldata }) => ({
                from_execution_index: settlement.fromExecutionIndex,
                batch_id: settlement.batch?.id ?? null,
                calldata,
              })),
            ),
          ],
          // Events before replies: a process that stops between them loses
          // the reply, so the call is made again, rather than the event.
          rejections,
          after: [
            ...sent.map(({ settlement }) => send(settlement)),
            ...events,
            ...replies,
          ],
        };
      });

    // -------------------------------------------------------------------------
    // The accept worker: executes everything queued since its last round as
    // one group.

    const accept = Effect.gen(function* () {
      const work =
        app.sequencing.order === "batch"
          ? yield* Queue.clear(inbox)
          : yield* Queue.takeAll(inbox);
      const received = work.filter((item) => "mutation" in item);
      const queueIndexes = work.flatMap((item) =>
        "queueIndex" in item ? [item.queueIndex] : [],
      );
      if (received.length === 0 && queueIndexes.length === 0) return;
      received.sort(
        (a, b) =>
          (batchOrderByName.get(a.mutation.name) ?? batchOrderByName.size) -
          (batchOrderByName.get(b.mutation.name) ?? batchOrderByName.size),
      );
      queueIndexes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      yield* withEvm(
        executeGroup(received, queueIndexes).pipe(
          Effect.flatMap(({ statements, rejections, after }) =>
            commit(statements, [...rejections, ...after]),
          ),
        ),
      );
    });

    const acceptProgram =
      app.sequencing.order === "batch"
        ? Effect.sleep(Duration.millis(app.sequencing.batchIntervalMs)).pipe(
            Effect.andThen(
              Effect.repeat(
                accept,
                Schedule.fixed(Duration.millis(app.sequencing.batchIntervalMs)),
              ),
            ),
          )
        : Effect.forever(accept);

    // -------------------------------------------------------------------------
    // Replays of what landed onchain without the runtime, once final

    /** Replays an enqueue in revm, which writes its queue entry. */
    const replayEnqueue = (
      block: { number: bigint; timestamp: bigint },
      log: LocalLog,
    ) =>
      Effect.gen(function* () {
        const enqueued = decodeForceInclusionQueued(log);
        const executeResult = yield* evm.execute({
          from: "0x0000000000000000000000000000000000000000",
          to: app.address,
          data: encodeEnqueueCalldata(enqueued),
          // An enqueue records its block's timestamp.
          block: toBlockParams(block),
        });
        if (executeResult.status === "revert") {
          return yield* new EnqueueRevertedError(
            decodeRevert(app.abi, executeResult.data),
          );
        }
        if (executeResult.status === "halt") {
          return yield* new EnqueueHaltedError({
            reason: executeResult.reason,
          });
        }
        yield* evm.pruneJournals({ journal_ids: [executeResult.journal_id] });
        invalidateStorageCache(
          executeResult.slot_writes.map((write) => write.slot),
        );
        return {
          statements: upsertEnqueuedSlots(
            app.typewriterSchema,
            executeResult.slot_writes,
          ),
          queueIndex: enqueued.index,
        };
      });

    /** Replays someone else's `forceExecute` in revm, at its block. */
    const replayForceExecution = (
      block: { number: bigint; timestamp: bigint },
      queueIndex: bigint,
      newPreimages: Hex.Hex[],
    ) =>
      Effect.gen(function* () {
        const executeResult = yield* evm.execute({
          from: "0x0000000000000000000000000000000000000000",
          to: app.address,
          data: AbiFunction.encodeData(FORCE_EXECUTE_FUNCTION, [queueIndex]),
          block: toBlockParams(block),
        });
        if (executeResult.status !== "success") {
          return yield* new ForceExecuteMismatchError({
            queueIndex,
            blockNumber: block.number,
          });
        }
        yield* evm.pruneJournals({ journal_ids: [executeResult.journal_id] });
        recordExecution(executeResult, newPreimages);
        yield* Effect.logWarning(
          "Replayed a force-execution sent by another account",
        ).pipe(
          Effect.annotateLogs({
            queue_index: queueIndex,
            block_number: block.number,
          }),
        );
        return insertStorageSlots(app.typewriterSchema, [
          { mutation: { executionIndex: nextExecutionIndex++ }, executeResult },
        ]);
      });

    // -------------------------------------------------------------------------
    // The watch worker: indexes the chain and handles each block in order.

    // Like the watch's poll, a request on its path retries until it succeeds.
    const untilSuccess = <value, error>(effect: Effect.Effect<value, error>) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Failed to request for a block", error),
        ),
        Effect.retry({
          schedule: Schedule.spaced(
            Duration.millis(app.blockPollingIntervalMs),
          ),
        }),
        Effect.orDie,
      );

    /** The receipt of `hash` in `block`, or `undefined` if a reorg removed the block. */
    const requestReceipt = (hash: Hex.Hex, block: FetchedBlock) =>
      Effect.gen(function* () {
        for (let attempt = 1; ; attempt++) {
          const receipt = yield* untilSuccess(
            rpc.request({
              method: "eth_getTransactionReceipt",
              params: [hash],
            }),
          );
          if (receipt?.blockHash === block.hash) {
            return formatTransactionReceipt(receipt);
          }
          // A provider behind the watch's, or on another fork, has another
          // answer, unless a reorg removed the block.
          if (attempt % 10 === 0) {
            const canonical = yield* untilSuccess(
              requestBlock(block.number).pipe(Effect.provideService(Rpc, rpc)),
            );
            if (canonical.hash !== block.hash) return undefined;
            yield* Effect.logWarning("Waiting for a settlement receipt").pipe(
              Effect.annotateLogs({ transaction_hash: hash, attempt }),
            );
          }
          yield* Effect.sleep(Duration.millis(app.blockPollingIntervalMs));
        }
      });

    const sentIn = (block: FetchedBlock) => {
      const transactions = new Set(block.transactions);
      return settlements.filter(
        (settlement): settlement is SentSettlement =>
          settlement.status === "sent" && transactions.has(settlement.hash),
      );
    };

    /**
     * Reads the relayer's balance at the final block `finalized`, and checks
     * it against what the runtime's settlements left: a higher balance is a
     * top-up, a lower one a spend by another sender.
     */
    const checkRelayer = (finalized: {
      number: bigint;
      hash: Hex.Hex;
      timestamp: bigint;
    }) =>
      Effect.gen(function* () {
        const [balance, latestBlock] = yield* untilSuccess(
          Effect.all(
            [
              rpc
                .request({
                  method: "eth_getBalance",
                  params: [app.relayer.address, { blockHash: finalized.hash }],
                })
                .pipe(Effect.map(Hex.toBigInt)),
              requestBlock("latest").pipe(Effect.provideService(Rpc, rpc)),
            ],
            { concurrency: "unbounded" },
          ),
        );
        const { spent, difference } = relayerLedger.reconcile(
          balance,
          finalized.number,
        );
        // A transaction this process didn't send, as an earlier process's
        // that landed late, took a nonce too: a new process reads both again.
        if (difference < 0n) {
          return yield* new RestartRequiredError({
            reason: `relayer ${app.relayer.address} has ${formatEther(-difference)} MON less at block ${finalized.number} than this process's settlements left it`,
          });
        }
        if (difference > 0n) {
          yield* Effect.logInfo("Relayer was topped up").pipe(
            Effect.annotateLogs({
              relayer: app.relayer.address,
              amount_mon: formatEther(difference),
              amount_wei: difference,
              block_number: finalized.number,
            }),
          );
        }
        yield* logRelayerBalance(app.relayer.address, balance, finalized, {
          spent,
          averageFee: relayerLedger.averageFee(),
        });
        yield* checkRelayerBalance(
          app.relayer.address,
          balance,
          finalized.number,
          latestBlock.baseFeePerGas ?? 0n,
        );
      });

    const watchProgram = watchChain({
      // From the block recovery replayed to.
      fromBlock: { number: reconciled.number, hash: reconciled.hash },
      pollIntervalMs: app.blockPollingIntervalMs,
      bufferSize: WATCH_BUFFER_SIZE,
      logFilter: {
        address: app.address,
        selectors: [FORCE_INCLUSION_QUEUED, FORCE_EXECUTED, SETTLED],
      },
    }).pipe(
      Stream.runForEach((message) =>
        Effect.gen(function* () {
          switch (message._tag) {
            case "Fetched": {
              const { block } = message;
              if (block.number > latest.number) {
                latest = { number: block.number, timestamp: block.timestamp };
              }
              for (const settlement of sentIn(block)) {
                const key = block.hash + settlement.hash;
                if (prefetchedReceipts.has(key)) continue;
                prefetchedReceipts.set(key, {
                  number: block.number,
                  receipt: yield* requestReceipt(settlement.hash, block).pipe(
                    Effect.forkIn(scope),
                  ),
                });
              }
              return;
            }

            case "Added": {
              const { block } = message;
              // A settlement this process didn't send: an earlier process's
              // that landed late, or another's. A new process replays it.
              for (const log of block.logs) {
                if (
                  log.topics[0] === SETTLED &&
                  !settlements.some(({ hash }) => hash === log.transactionHash)
                ) {
                  return yield* new RestartRequiredError({
                    reason: `transaction ${log.transactionHash} settled in block ${block.number}, which this process didn't send`,
                  });
                }
              }

              if (block.logs.length > 0) unfinalizedLogBlocks.push(block);

              // Record where our settlements landed, in order.
              const landed = sentIn(block);
              const receipts = yield* Effect.forEach(
                landed,
                (settlement) => {
                  const key = block.hash + settlement.hash;
                  const prefetched = prefetchedReceipts.get(key);
                  prefetchedReceipts.delete(key);
                  return prefetched === undefined
                    ? requestReceipt(settlement.hash, block)
                    : Fiber.join(prefetched.receipt);
                },
                { concurrency: "unbounded" },
              );
              // Unless a reorg removed the block, which the watch removes next.
              if (landed.length > 0 && !receipts.includes(undefined)) {
                const runtimeBlock: RuntimeBlock = {
                  status: "included",
                  number: block.number,
                  hash: block.hash,
                  timestamp: block.timestamp,
                  batches: [],
                };
                const included: IncludedMutation[] = [];
                for (const [i, settlement] of landed.entries()) {
                  const receipt = receipts[i]!;
                  // Reverted or not, it paid for its gas.
                  const fee = receipt.gasUsed * receipt.effectiveGasPrice;
                  relayerLedger.landed(block, fee);
                  yield* Effect.logDebug("Landed settlement transaction").pipe(
                    Effect.annotateLogs({
                      transaction_hash: receipt.transactionHash,
                      status: receipt.status,
                      gas_limit: settlement.gasLimit,
                      gas_used: receipt.gasUsed,
                      effective_gas_price: receipt.effectiveGasPrice,
                      fee_mon: formatEther(fee),
                    }),
                  );
                  // Every settlement after it starts from its result, so none
                  // can land: a new process drops their mutations.
                  if (receipt.status === "reverted") {
                    return yield* new RestartRequiredError({
                      reason: `settlement ${receipt.transactionHash} reverted in block ${block.number}`,
                    });
                  }
                  updateStatus<SentSettlement, LandedSettlement>(settlement, {
                    status: "included",
                    block: runtimeBlock,
                  });
                  const { batch } = settlement;
                  if (batch === undefined) continue;
                  batch.status = "included";
                  for (const mutation of batch.mutations) {
                    included.push(
                      updateMutationToIncluded(mutation as AcceptedMutation, {
                        blockNumber: block.number,
                        blockHash: block.hash,
                        blockTimestamp: block.timestamp,
                        transactionHash: settlement.hash,
                        transactionIndex: receipt.transactionIndex,
                      }),
                    );
                  }
                  runtimeBlock.batches.push(batch);
                }
                yield* Deferred.await(
                  write(
                    includeBlockMutations(
                      app.mutationSchema,
                      runtimeBlock,
                      included,
                    ),
                  ),
                );
                if (receipts.some((receipt) => receipt!.status === "success")) {
                  yield* Queue.offer(emits, emitBlock(runtimeBlock));
                }
              }

              // Send again what has waited a few blocks to land.
              for (const settlement of settlements) {
                if (
                  settlement.status !== "sent" ||
                  !settlement.committed ||
                  block.number < settlement.sentAt + REBROADCAST_BLOCKS
                ) {
                  continue;
                }
                settlement.sentAt = block.number;
                yield* broadcast(settlement);
              }
              return;
            }

            // A reorg replaced `block`. Its settlements are sent again as
            // signed, and land with the same result, since each pins its
            // timestamp.
            case "Removed": {
              const { block } = message;
              relayerLedger.removed(block.hash);
              unfinalizedLogBlocks = unfinalizedLogBlocks.filter(
                ({ hash }) => hash !== block.hash,
              );
              const removed = settlements.filter(
                (settlement): settlement is LandedSettlement =>
                  settlement.status === "included" &&
                  settlement.block.hash === block.hash,
              );
              yield* Effect.logInfo("Removed reorged block").pipe(
                Effect.annotateLogs({
                  block_number: block.number,
                  block_hash: block.hash,
                  settlement_count: removed.length,
                }),
              );
              if (removed.length === 0) return;
              const runtimeBlock = removed[0]!.block;
              for (const settlement of removed) {
                delete (settlement as Partial<LandedSettlement>).block;
                const sent = updateStatus<LandedSettlement, SentSettlement>(
                  settlement,
                  { status: "sent" },
                );
                sent.sentAt = 0n;
              }
              const mutations = runtimeBlock.batches.flatMap((batch) => {
                batch.status = "accepted";
                return batch.mutations.map((mutation) =>
                  updateMutationToUnincluded(mutation as IncludedMutation),
                );
              });
              const { number, hash, timestamp } = runtimeBlock;
              yield* Deferred.await(
                write(clearMutationInclusion(app.mutationSchema, mutations)),
              );
              yield* Queue.offer(emits, [
                emit("block", blockListeners, {
                  status: "removed",
                  number,
                  hash,
                  timestamp,
                } as BlockEvent<"fifo" | "batch">),
              ]);
              return;
            }

            case "Finalized": {
              const finalized = message.block;
              for (const [key, { number }] of prefetchedReceipts) {
                if (number <= finalized.number) prefetchedReceipts.delete(key);
              }
              const now = yield* Clock.currentTimeMillis;
              if (now - relayerCheckedAt >= BALANCE_CHECK_INTERVAL_MS) {
                relayerCheckedAt = now;
                yield* checkRelayer(finalized);
              }
              const finalBlocks = unfinalizedLogBlocks.filter(
                ({ number }) => number <= finalized.number,
              );
              unfinalizedLogBlocks = unfinalizedLogBlocks.filter(
                ({ number }) => number > finalized.number,
              );

              yield* withEvm(
                Effect.gen(function* () {
                  const final = settlements.filter(
                    (settlement): settlement is LandedSettlement =>
                      settlement.status === "included" &&
                      settlement.block.number <= finalized.number,
                  );
                  yield* evm.pruneJournals({
                    journal_ids: final.flatMap(({ journalIds }) => journalIds),
                  });
                  const isFinal = new Set<RuntimeSettlement>(final);
                  settlements = settlements.filter(
                    (settlement) => !isFinal.has(settlement),
                  );
                  for (const block of new Set(
                    final.map(({ block }) => block),
                  )) {
                    block.status = "finalized";
                    for (const batch of block.batches) {
                      batch.status = "finalized";
                      for (const mutation of batch.mutations) {
                        (mutation as IncludedMutation).status = "finalized";
                      }
                    }
                    yield* Queue.offer(emits, emitBlock(block));
                  }

                  // A settlement past its window can only revert now.
                  const expired = settlements.find(
                    (settlement) =>
                      settlement.status === "sent" &&
                      finalized.timestamp >
                        settlement.timestamp + BigInt(EXPIRATION_MARGIN),
                  );
                  if (expired !== undefined) {
                    return yield* new RestartRequiredError({
                      reason: `settlement ${expired.hash} passed its window without landing`,
                    });
                  }

                  // Each enqueue and force-execution, in its order onchain,
                  // once its block is final, where no reorg undoes it.
                  const statements: DbStatement<unknown>[] = [];
                  const newPreimages: Hex.Hex[] = [];
                  const queued: bigint[] = [];
                  for (const block of finalBlocks) {
                    for (const log of block.logs) {
                      if (log.topics[0] === FORCE_INCLUSION_QUEUED) {
                        const enqueue = yield* replayEnqueue(block, log);
                        statements.push(...enqueue.statements);
                        queued.push(enqueue.queueIndex);
                      } else if (log.topics[0] === FORCE_EXECUTED) {
                        // Settlements in flight started before it, so none of
                        // them can land.
                        if (settlements.length > 0) {
                          return yield* new RestartRequiredError({
                            reason: `queue index ${decodeForceExecuted(log)} was force-executed in block ${block.number}`,
                          });
                        }
                        statements.push(
                          ...(yield* replayForceExecution(
                            block,
                            decodeForceExecuted(log),
                            newPreimages,
                          )),
                        );
                      }
                    }
                  }
                  statements.push(
                    ...insertKeccakPreimages(
                      app.typewriterSchema,
                      newPreimages,
                    ),
                  );

                  // A new process starts from the checkpoint and emits events
                  // only for the blocks after it, so the events queued so far,
                  // this block's finalizations among them, are delivered
                  // before it moves.
                  const delivered = yield* Deferred.make<void>();
                  yield* Queue.offer(emits, [
                    Deferred.succeed(delivered, undefined).pipe(Effect.asVoid),
                  ]);
                  yield* Deferred.await(delivered);
                  // The chain at `finalized` is revm before the first
                  // settlement left, so a new process starts there.
                  statements.push(
                    ...moveCheckpoint(app.typewriterSchema, {
                      block_number: finalized.number,
                      block_hash: finalized.hash,
                      execution_index:
                        settlements[0]?.fromExecutionIndex ??
                        nextExecutionIndex,
                      next_batch_id: nextBatchId,
                    }),
                  );
                  yield* commit(statements, []);
                  for (const queueIndex of queued) {
                    Queue.offerUnsafe(inbox, { queueIndex });
                  }
                }),
              );
              return;
            }
          }
        }),
      ),
      Effect.provideService(Rpc, rpc),
    );

    // -------------------------------------------------------------------------
    // Recovery

    // The signature covers the mutation, its data and its authorization, so
    // it tells apart even an account's creation and its first mutation, which
    // share a nonce. A privileged mutation has no signature, so two with the
    // same params share a key, and `onchain` counts each key's executions.
    const mutationKey = (mutation: ReceivedMutation) => {
      const { name, authorization } = mutation;
      return authorization === undefined
        ? `${name}:${encodeMutationCalldata(mutation)}`
        : `${name}:${authorization.accountID.toLowerCase()}:${authorization.nonce}:${authorization.signature.toLowerCase()}`;
    };
    const batchIds = new Map(
      stored.map(({ calldata, batch_id }) => [calldata, batch_id]),
    );

    // The chain from the checkpoint to that block, as the chain has it: each
    // settlement, whoever sent it, from its calldata, each force-execution
    // and each enqueue. The rows and slots past the checkpoint are replaced.
    const reconcile: DbStatement<unknown>[] = [
      ...deleteExecutionsFrom(
        app.mutationSchema,
        app.typewriterSchema,
        checkpoint.execution_index,
      ),
    ];
    const replayedPreimages: Hex.Hex[] = [];
    const replayedBlocks = new Map<Hex.Hex, RuntimeBlock>();
    const onchain = new Map<string, number>();
    const onchainQueueIndexes = new Set<bigint>();
    for (const chainLog of yield* readChainLogs(
      app,
      checkpoint.block_number,
      reconciled.number,
    )) {
      const { block, log } = chainLog;
      if (log.topics[0] === FORCE_INCLUSION_QUEUED) {
        reconcile.push(...(yield* replayEnqueue(block, log)).statements);
        continue;
      }
      if (log.topics[0] === FORCE_EXECUTED) {
        const queueIndex = decodeForceExecuted(log);
        onchainQueueIndexes.add(queueIndex);
        reconcile.push(
          ...(yield* replayForceExecution(
            block,
            queueIndex,
            replayedPreimages,
          )),
        );
        continue;
      }
      const settlement = decodeSettlement(app, chainLog.calldata!);
      const fail = (reason: string) =>
        new RecoveryError({
          reason: `settlement ${log.transactionHash} in block ${block.number} ${reason}`,
        });
      if (settlement.fromExecutionHash !== (yield* readExecutionHash)) {
        return yield* fail("starts at another executionHash than revm");
      }
      const at = { number: block.number, timestamp: settlement.timestamp };
      const executions: Execution[] = [];
      const included: IncludedMutation[] = [];
      for (const mutation of settlement.mutations) {
        const key = mutationKey(mutation);
        onchain.set(key, (onchain.get(key) ?? 0) + 1);
        const result = yield* Effect.result(
          executeMutation(mutation, replayedPreimages, at, "onchain"),
        );
        if (Result.isFailure(result)) {
          return yield* fail(`fails in revm with ${result.failure._tag}`);
        }
        executions.push(result.success);
        included.push(
          updateMutationToIncluded(result.success.mutation, {
            blockNumber: block.number,
            blockHash: block.hash,
            blockTimestamp: block.timestamp,
            transactionHash: log.transactionHash,
            transactionIndex: chainLog.transactionIndex,
          }),
        );
      }
      for (const queueIndex of settlement.queueIndexes) {
        onchainQueueIndexes.add(queueIndex);
        const execution = yield* executeEnqueue(
          queueIndex,
          replayedPreimages,
          at,
        );
        if (execution === undefined) {
          return yield* fail(`fails enqueue ${queueIndex} in revm`);
        }
        executions.push(execution);
      }
      // The log has the execution hash the settlement left onchain.
      const left = yield* readExecutionHash;
      if (left !== Hex.padLeft(log.data, 32)) {
        return yield* fail(
          `leaves executionHash ${log.data} onchain, but ${left} in revm`,
        );
      }
      yield* evm.pruneJournals({
        journal_ids: executions.map(
          ({ executeResult }) => executeResult.journal_id,
        ),
      });
      reconcile.push(
        // Its rows are as accepted, and then as included in its block.
        ...insertMutations(
          app.mutationSchema,
          included as unknown as AcceptedMutation[],
        ),
        ...insertStorageSlots(app.typewriterSchema, executions),
        ...includeBlockMutations(app.mutationSchema, block, included),
      );
      const runtimeBlock = replayedBlocks.get(block.hash) ?? {
        status: "included",
        ...block,
        batches: [],
      };
      replayedBlocks.set(block.hash, runtimeBlock);
      if (included.length > 0) {
        runtimeBlock.batches.push({
          status: "included",
          id: batchIds.get(chainLog.calldata!) ?? nextBatchId++,
          mutations: included,
        });
      }
    }
    reconcile.push(
      ...insertKeccakPreimages(app.typewriterSchema, replayedPreimages),
    );
    // Each replayed block is included and final: listeners see both, at
    // least once, before the checkpoint moves past it.
    const replayed = [...replayedBlocks.values()].flatMap((block) => {
      const included = emitBlock(block);
      block.status = "finalized";
      for (const batch of block.batches) {
        batch.status = "finalized";
        for (const mutation of batch.mutations) {
          (mutation as IncludedMutation).status = "finalized";
        }
      }
      return [...included, ...emitBlock(structuredClone(block))];
    });

    // Each mutation and enqueue accepted since the checkpoint that isn't
    // onchain executes again, in order, each settlement's as one group,
    // before new work. A mutation now rejected is dropped.
    const pending = stored
      .map(({ calldata }) => {
        const { timestamp, mutations, queueIndexes } = decodeSettlement(
          app,
          calldata,
        );
        return {
          timestamp,
          // In order, so of two privileged mutations with the same params,
          // the first is the one that landed.
          mutations: mutations.filter((mutation) => {
            const key = mutationKey(mutation);
            const landed = onchain.get(key) ?? 0;
            if (landed === 0) return true;
            onchain.set(key, landed - 1);
            return false;
          }),
          queueIndexes: queueIndexes.filter(
            (queueIndex) => !onchainQueueIndexes.has(queueIndex),
          ),
        };
      })
      .filter(
        ({ mutations, queueIndexes }) =>
          mutations.length > 0 || queueIndexes.length > 0,
      );
    const head = yield* requestBlock("latest");
    latest = { number: head.number, timestamp: head.timestamp };
    nextNonce = yield* requestNonce(app.relayer.address);
    const reexecuted = {
      statements: [] as DbStatement<unknown>[],
      rejections: [] as Effect.Effect<void>[],
      after: [] as Effect.Effect<void>[],
    };
    // Every settlement of a mutation is pinned at least `EXPIRATION_MARGIN`
    // before it expires, so none can land after a restart drops it as
    // expired. While a stored settlement can still land after the reconciled
    // block, its mutations execute again at its timestamp, as they would if
    // it landed. Once it can't, they execute now, and must outlast the margin
    // from now, or are dropped.
    for (const { timestamp, mutations, queueIndexes } of pending) {
      const open =
        reconciled.timestamp <= timestamp + BigInt(EXPIRATION_MARGIN);
      const group = yield* executeGroup(
        mutations.map((mutation) => ({ mutation })),
        queueIndexes,
        open ? "accepted" : undefined,
        open ? { number: latest.number, timestamp } : undefined,
      );
      reexecuted.statements.push(...group.statements);
      reexecuted.rejections.push(...group.rejections);
      reexecuted.after.push(...group.after);
    }

    // Enqueues that are final and live, which no settlement executed yet:
    // the next groups force-execute them.
    const queueAt = queueLocations(app.storageLayout);
    const queueLength = Hex.toBigInt(
      Object.values(
        yield* evm.readStorage({
          address: app.address,
          slots: [queueAt.length],
        }),
      )[0] ?? "0x0",
    );
    const entries = Array.from({ length: Number(queueLength) }, (_, i) => ({
      queueIndex: BigInt(i),
      ...queueAt.timestamp(BigInt(i)),
    }));
    const entryWords =
      entries.length === 0
        ? {}
        : yield* evm.readStorage({
            address: app.address,
            slots: entries.map(({ slot }) => slot),
          });
    for (const { queueIndex, slot, shift } of entries) {
      const word = Hex.toBigInt(
        (entryWords as Record<Hex.Hex, Hex.Hex>)[slot] ?? "0x0",
      );
      if (((word >> shift) & 0xffffffffffn) !== 0n) {
        Queue.offerUnsafe(inbox, { queueIndex });
      }
    }

    /**
     * Before the workers start: the replayed blocks' events and the
     * rejections of mutations executed again are delivered, then the replay,
     * the mutations executed again and the checkpoint commit in one
     * transaction, then those are sent. A crash before the commit replays
     * again.
     */
    const recover = Effect.gen(function* () {
      const delivered = yield* Deferred.make<void>();
      yield* Queue.offer(emits, [
        ...replayed,
        ...reexecuted.rejections,
        Deferred.succeed(delivered, undefined).pipe(Effect.asVoid),
      ]);
      yield* Deferred.await(delivered);
      yield* db.run([
        ...reconcile,
        ...reexecuted.statements,
        ...restoreAcceptedAt(
          app.mutationSchema,
          checkpoint.execution_index,
          acceptedAt,
        ),
        ...moveCheckpoint(app.typewriterSchema, {
          block_number: reconciled.number,
          block_hash: reconciled.hash,
          execution_index:
            settlements[0]?.fromExecutionIndex ?? nextExecutionIndex,
          next_batch_id: nextBatchId,
        }),
      ]);
      yield* Queue.offer(emits, reexecuted.after);
      yield* Effect.logInfo("Recovered from the chain").pipe(
        Effect.annotateLogs({
          from_block: checkpoint.block_number,
          to_block: reconciled.number,
          replayed_block_count: replayedBlocks.size,
          executed_again_count: pending.flatMap(({ mutations }) => mutations)
            .length,
        }),
      );
    });

    // -------------------------------------------------------------------------
    // Programs

    const program = Effect.all(
      [
        emitterProgram,
        recover.pipe(
          Effect.andThen(
            Effect.all([acceptProgram, writerProgram, watchProgram], {
              concurrency: "unbounded",
            }),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.andThen(Effect.fail(new ProgramStoppedError())),
      Effect.raceFirst(lockLost),
      // Mutations waiting for the program would otherwise wait forever.
      Effect.onError((cause) =>
        Deferred.fail(stopped, new TypewriterStoppedError({ cause })),
      ),
    );

    function execute(
      input: RuntimeExecuteInput,
    ): Effect.Effect<void, ExecuteError> {
      const receive = Effect.gen(function* () {
        const submitted = structuredClone(input);
        const name: unknown = submitted?.mutation?.name;
        if (!isMutationName(name)) {
          return yield* new UnknownMutationError({ mutation: name as string });
        }

        const { mutation, signature } = yield* Schema.decodeUnknownEffect(
          executeInputSchemas.get(name)!,
        )(submitted).pipe(
          Effect.mapError(
            (cause) => new InvalidMutationError({ mutation: name, cause }),
          ),
        );

        const runtimeMutation = {
          name,
          params: mutation.params,
          authorization: {
            accountID: mutation.accountID,
            credentialID: mutation.credentialID,
            nonce: mutation.nonce,
            expiration: mutation.expiration,
            signature,
          },
          status: "received",
          config: app.mutations[name]!,
        } as const satisfies ReceivedMutation;

        return yield* receiveMutation(runtimeMutation);
      });
      return awaitAcceptance(receive);
    }

    /**
     * Executes a privileged mutation as the scheduler: one with no account or
     * signature, which the settlement's scheduler authorization authorizes.
     */
    function executePrivileged(
      name: string,
      params: unknown,
    ): Effect.Effect<void, ExecuteError> {
      const receive = Effect.gen(function* () {
        if (!isPrivilegedMutationName(name)) {
          return yield* new UnknownMutationError({ mutation: name });
        }
        // A function of state computes the params just before the mutation
        // executes, so it has no params, and no `received` event, until then.
        if (typeof params === "function") {
          const runtimeMutation: ReceivedMutation = {
            name,
            params: undefined,
            authorization: undefined,
            resolveParams: params as (state: unknown) => unknown,
            status: "received",
            config: app.mutations[name]!,
          };
          return yield* receiveMutation(runtimeMutation, false);
        }
        const decodedParams = yield* Schema.decodeUnknownEffect(
          privilegedParamsSchemas.get(name)!,
        )(structuredClone(params)).pipe(
          Effect.mapError(
            (cause) => new InvalidMutationError({ mutation: name, cause }),
          ),
        );
        const runtimeMutation = {
          name,
          params: decodedParams,
          authorization: undefined,
          status: "received",
          config: app.mutations[name]!,
        } as const satisfies ReceivedMutation;

        return yield* receiveMutation(runtimeMutation);
      });
      return awaitAcceptance(receive);
    }

    /** Queues a received mutation for the accept worker. */
    function receiveMutation(
      runtimeMutation: ReceivedMutation,
      emitReceived = true,
    ) {
      return Effect.gen(function* () {
        yield* Effect.logDebug("Received mutation").pipe(
          Effect.annotateLogs({
            mutation: runtimeMutation.name,
            params: runtimeMutation.params,
          }),
        );

        if (emitReceived) yield* emitMutation(runtimeMutation);
        const reply = yield* Deferred.make<
          AcceptedMutation,
          ExecuteMutationError
        >();
        const acceptStartedAt = yield* startTimer;
        Queue.offerUnsafe(inbox, { mutation: runtimeMutation, reply });
        return { runtimeMutation, reply, acceptStartedAt };
      });
    }

    /** Receives a mutation, then waits until it is accepted or rejected. */
    function awaitAcceptance(
      receive: Effect.Effect<
        {
          runtimeMutation: ReceivedMutation;
          reply: Deferred.Deferred<AcceptedMutation, ExecuteMutationError>;
          acceptStartedAt: bigint;
        },
        ExecuteError
      >,
    ): Effect.Effect<void, ExecuteError> {
      return Effect.gen(function* () {
        const { runtimeMutation, reply, acceptStartedAt } = yield* receive.pipe(
          // Mutations queue in the order they are submitted. Otherwise the
          // fiber could yield to another call once it runs past its op
          // budget, for example while decoding a large mutation.
          Effect.provideService(Scheduler.PreventSchedulerYield, true),
        );

        const acceptedMutation = yield* Deferred.await(reply).pipe(
          // The caller gets the error, and a failure that stops the runtime is
          // logged when it stops, so a rejection is only a debug log.
          Effect.tapError((error) =>
            Effect.logDebug("Rejected mutation", error).pipe(
              Effect.annotateLogs({
                mutation: runtimeMutation.name,
                params: runtimeMutation.params,
              }),
            ),
          ),
          Effect.raceFirst(Deferred.await(stopped)),
        );

        yield* Effect.logDebug("Accepted mutation").pipe(
          Effect.annotateLogs({
            mutation: runtimeMutation.name,
            execution_index: acceptedMutation.executionIndex,
            duration: yield* durationMs(acceptStartedAt),
          }),
        );
      });
    }

    function on(
      event: "mutation",
      cb: MutationListener,
    ): Effect.Effect<() => void>;
    function on(event: "batch", cb: BatchListener): Effect.Effect<() => void>;
    function on(
      event: "block",
      cb: BlockListener<"fifo" | "batch">,
    ): Effect.Effect<() => void>;
    function on(
      event: "mutation" | "batch" | "block",
      cb: MutationListener | BatchListener | BlockListener<"fifo" | "batch">,
    ): Effect.Effect<() => void> {
      return Effect.sync(() => {
        if (event === "mutation") {
          const listener = cb as MutationListener;
          mutationListeners.add(listener);
          return () => mutationListeners.delete(listener);
        }
        if (event === "batch") {
          const listener = cb as BatchListener;
          batchListeners.add(listener);
          return () => batchListeners.delete(listener);
        }

        const listener = cb as BlockListener<"fifo" | "batch">;
        blockListeners.add(listener);
        return () => blockListeners.delete(listener);
      });
    }

    return {
      accounts,
      state,
      schema: app.mutationSchema,
      manifest: app.manifest,
      address: app.address,
      isNewDeployment: deployment.isNewDeployment,
      execute,
      executePrivileged,
      on,
      program,
    } as TypewriterEffect<storageConfig, mutationsConfig, sequencingConfig>;
  });
}
