import {
  Clock,
  Context,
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
import { type Address, Hash, Hex } from "ox";
import {
  createStorageView,
  type StorageLayout,
  type StorageView,
} from "storage-layout";
import {
  createEVM,
  type EVM,
  EvmCallError,
  type EvmError,
  type ExecuteGroupParams,
  type ExecuteGroupTxResult,
  type ExecuteResult,
} from "typewriter-evm";
import {
  decodeEventLog,
  formatEther,
  formatTransactionReceipt,
  getAbiItem,
  type TransactionReceipt,
  toEventSelector,
} from "viem";
import {
  type DeployedTypewriterApp,
  deployedApp,
  type MutationsConfig,
  type SequencingConfig,
  type StorageConfig,
  type TypewriterApp,
  type TypewriterManifest,
} from "./config";
import { Database, type Db } from "./db";
import { deploymentLockKey, dropSchema, migrate } from "./db-migrate";
import {
  accountStorage,
  clearMutationInclusion,
  deleteExecutionsFrom,
  includeBlockMutations,
  insertKeccakPreimages,
  insertMutations,
  insertStorageSlots,
  selectKeccakPreimages,
  selectStorageSlots,
} from "./db-query";
import type { TypewriterMutationSchema } from "./db-schema";
import {
  type CompiledStatement,
  compile,
  type DbError,
  type DbStatement,
} from "./db-transport";
import { creationCodeHash, resolveDeployment } from "./deploy";
import {
  EMPTY_BATCH,
  encodeBatchArg,
  encodeEnqueueCalldata,
  encodeExecuteCalldata,
  type SchedulerAuthorization,
} from "./encoding";
import { accessList, gasLimit, groupByGas, settlementGas } from "./gas";
import { durationMs, startTimer } from "./logger";
import { executeInputSchema, mutationNameGuard } from "./mutation-schema";
import { makeRelayerLedger, maxSettlementCost } from "./relayer-balance";
import { Rpc, type RpcError } from "./rpc";
import {
  requestBlock,
  requestExecutionHash,
  requestExecutionIndex,
  requestNonce,
} from "./rpc-request";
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
  InvalidMutationError,
  MutationExpiresTooSoonError,
  MutationHaltedError,
  MutationRevertedError,
  MutationTooLargeError,
  type ProgramError,
  ProgramStoppedError,
  RelayerBalanceError,
  ResyncMismatchError,
  type Revert,
  revertMessage,
  SchedulerCredentialError,
  SettlementAfterRevertError,
  SettlementRevertedError,
  SettlementStuckError,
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
  execute: <const name extends keyof mutationsConfig & string>(
    submitted: TypewriterMutationInput<mutationsConfig, name>,
  ) => Effect.Effect<void, ExecuteError>;
  on: On<sequencingConfig, mutationsConfig, Effect.Effect<() => void>>;
  /**
   * Accepts, submits and watches for blocks. It fails when the typewriter
   * can't continue, for example when it loses the deployment lock. Run it for
   * as long as the typewriter is in use.
   */
  program: Effect.Effect<never, ProgramError>;
};

// TODO(kyle) choose a timeout. It bounds how long startup waits for another
// process to release the deployment.
const DEPLOYMENT_LOCK_TIMEOUT_MS = 10_000;

const WATCH_BUFFER_SIZE = 16;

const SLOT_CACHE_MAX_ENTRIES = 200_000;

/** How many blocks a sent settlement waits before it is sent again. */
const REBROADCAST_BLOCKS = 3n;

/**
 * How often the runtime reads the relayer's balance at a final block, to
 * check it against its settlements' fees.
 */
const BALANCE_CHECK_INTERVAL_MS = 60_000;

/** How many blocks a settlement can go without landing after it is first sent. */
const STUCK_BLOCKS = 300n;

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

/** `mutation` as it was before it executed, to execute it again. */
function toUnexecuted(mutation: AcceptedMutation): ReceivedMutation {
  const { name, params, authorization, config } = mutation;
  return { name, params, authorization, config, status: "received" };
}

function mutationToEvent(mutation: RuntimeMutation): MutationEvent {
  const { config: _config, ...event } = mutation;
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

const ZERO_WORD = Hex.padLeft("0x0", 32);

/**
 * Waits for a group the evm runs on its own thread. The simulation replaces
 * it, so the result reaches the runtime at a point its scheduler picks.
 */
export const EvmIo = Context.Reference<
  <a, e>(effect: Effect.Effect<a, e>) => Effect.Effect<a, e>
>("typewriter/EvmIo", { defaultValue: () => (effect) => effect });

/**
 * Where `accounts[accountID].credentials[index].expiration` is stored: the
 * slot from a storage view that records the slot it reads, and the byte
 * offset and width from the layout.
 */
function credentialExpirationLocator(layout: StorageLayout) {
  const type = (label: string) => layout.types[label]!;
  const member = (struct: string, label: string) =>
    type(struct).members!.find((item) => item.label === label)!;
  const account = type(
    layout.storage.find(({ label }) => label === "accounts")!.type,
  ).value!;
  const credential = type(type(member(account, "credentials").type).base!);
  const expiration = credential.members!.find(
    ({ label }) => label === "expiration",
  )!;
  const offset = expiration.offset;
  const bytes = Number(type(expiration.type).numberOfBytes);

  let read: Hex.Hex | undefined;
  const view = createStorageView(layout, (slots) => {
    read = slots[0];
    return slots.map(() => ZERO_WORD);
  }) as unknown as {
    accounts: Record<
      Hex.Hex,
      { credentials: { [index: number]: { expiration: number } } }
    >;
  };
  return (accountID: Hex.Hex, index: number) => {
    void view.accounts[accountID]!.credentials[index]!.expiration;
    return { slot: read!, offset, bytes };
  };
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
): Effect.Effect<
  {
    evm: EVM;
    accounts: StorageView<StorageLayout, false>[string];
    state: StorageView<StorageLayout, false>[string];
    scheduler: ReturnType<typeof schedulerOf>;
    /** The keccak256 preimages the storage view enumerates mapping keys from. */
    preimages: Set<Hex.Hex>;
    invalidateStorageCache: (slots?: readonly Hex.Hex[]) => void;
    /** Marks whether a group runs, whose writes the cache does not know yet. */
    setGroupRunning: (running: boolean) => void;
  },
  DbError | EvmError | RpcError
> {
  return Effect.gen(function* () {
    const [preimageRows, storageRows] = yield* db.run([
      selectKeccakPreimages(app.typewriterSchema),
      selectStorageSlots(app.typewriterSchema),
    ]);
    const preimages = new Set(preimageRows.map((row) => row.preimage));
    const initialAccountStorage = accountStorage(storageRows);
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
    /**
     * A group runs on the evm's thread while the JS thread runs on. A read
     * meanwhile waits for it in the evm, so the view shows the state after
     * every group started, as if each executed when it started. The cache
     * can't tell which slots it wrote until its results arrive, so the read
     * drops all of it.
     */
    let groupRunning = false;
    const setGroupRunning = (running: boolean) => {
      groupRunning = running;
    };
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
        if (groupRunning) {
          slotCache.clear();
          groupRunning = false;
        }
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
      setGroupRunning,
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

    const db = yield* Database;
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

    const lockLost = yield* db.lock(
      deploymentLockKey(config.deployment),
      DEPLOYMENT_LOCK_TIMEOUT_MS,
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

    // The runtime starts from this block, and watches the blocks after it.
    // Read it by hash, so each read sees the same block on any provider. It
    // is at or after the deployment, even on a provider that lags.
    const startBlock = yield* requestBlock("latest").pipe(
      Effect.repeat({
        until: (block) =>
          deployment.deployedIn === undefined ||
          block.number >= deployment.deployedIn,
        schedule: Schedule.spaced(Duration.millis(app.blockPollingIntervalMs)),
      }),
    );
    const [code, startExecutionIndex, startNonce, startBalance] =
      yield* Effect.all(
        [
          rpc.request({
            method: "eth_getCode",
            params: [app.address, { blockHash: startBlock.hash }],
          }),
          requestExecutionIndex(app.address, startBlock.hash),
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
    yield* logRelayerBalance(app.relayer.address, startBalance, startBlock);
    yield* checkRelayerBalance(
      app.relayer.address,
      startBalance,
      startBlock.number,
      startBlock.baseFeePerGas ?? 0n,
    );
    yield* migrate(
      db,
      app.deployment,
      app.typewriterSchema,
      app.mutationSchema,
      {
        chainId: app.chainId,
        address: app.address,
        codeHash: Hash.keccak256(code),
        creationCodeHash: creationCodeHash(app.bytecode),
      },
      startExecutionIndex,
    );

    const {
      evm,
      accounts,
      state,
      scheduler,
      preimages,
      invalidateStorageCache,
      setGroupRunning,
    } = yield* createRuntimeState(app, db, code, (slots) =>
      Effect.forEach(
        slots,
        (slot) =>
          rpc.request({
            method: "eth_getStorageAt",
            params: [app.address, slot, { blockHash: startBlock.hash }],
          }),
        { concurrency: "unbounded" },
      ),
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
     * The error for `revert` if it is `execute` rejecting the scheduler's
     * credential. revm calls it from the scheduler without a signature, so
     * these errors mean only that the credential expired or is gone, never
     * that the mutation is at fault.
     */
    const schedulerCredentialError = (revert: Revert) =>
      revert.errorName === "SchedulerCredentialExpired" ||
      revert.errorName === "SchedulerCredentialNotFound"
        ? new SchedulerCredentialError({
            scheduler: app.scheduler.address,
            address: app.address,
            credentialID: schedulerCredentialID,
            reason: revertMessage(
              `credential ${schedulerCredentialID} fails \`execute\` in revm`,
              revert,
            ),
          })
        : undefined;
    /** Fails if `revert` is `execute` rejecting the scheduler's credential. */
    const checkSchedulerCredential = (revert: Revert) => {
      const error = schedulerCredentialError(revert);
      return error === undefined ? Effect.void : Effect.fail(error);
    };
    /** Whether the scheduler sends what it authorizes, so no signature is needed. */
    const schedulerRelays =
      app.scheduler.address.toLowerCase() === app.relayer.address.toLowerCase();
    /** The relayer's balance as the runtime's settlements change it. */
    const relayerLedger = makeRelayerLedger({
      balance: startBalance,
      number: startBlock.number,
    });
    let relayerCheckedAt = yield* Clock.currentTimeMillis;

    // -------------------------------------------------------------------------
    // State

    /** The chain's newest block, not the watch's, so a lagging watch can't make settlements land late. */
    let latest = {
      number: startBlock.number,
      timestamp: startBlock.timestamp,
    };
    /** The newest block the watch has added, which rebroadcasts count from. */
    let watched = startBlock.number;
    let nextExecutionIndex = startExecutionIndex;
    let nextNonce = startNonce;
    let nextBatchId = 0;
    /** Every settlement not yet final, in nonce order. */
    let settlements: RuntimeSettlement[] = [];
    /** Blocks with enqueues, which the evm replays once they are final. */
    let unfinalizedEnqueues: LocalBlock[] = [];
    /** Enqueues that failed in the evm, to force-execute again after a resync. */
    const discardedQueueIndexes: bigint[] = [];
    /** Receipts of sent settlements, requested as soon as the watch fetches their block. */
    const prefetchedReceipts = new Map<
      string,
      { number: bigint; receipt: Fiber.Fiber<TransactionReceipt | undefined> }
    >();

    /**
     * From an onchain revert until the settlements from it on are final and
     * execute again. Nothing is accepted meanwhile.
     */
    const resyncing = () =>
      settlements.some(({ status }) => status === "reverted");
    /** Guards the evm. Whoever executes a group holds it for the whole group. */
    const withEvm = Semaphore.withPermits(yield* Semaphore.make(1), 1);

    const inbox = yield* Queue.unbounded<Work>();
    yield* Scope.addFinalizer(scope, Queue.shutdown(inbox));
    const stopped = yield* Deferred.make<never, TypewriterStoppedError>();

    const mutationListeners = new Set<MutationListener>();
    const batchListeners = new Set<BatchListener>();
    const blockListeners = new Set<BlockListener<"fifo" | "batch">>();

    const isMutationName = mutationNameGuard(Object.keys(app.mutations));
    const executeInputSchemas = new Map(
      Object.entries(app.mutations).map(([name, config]) => [
        name,
        executeInputSchema(name, config.params),
      ]),
    );
    const batchOrderByName = new Map(
      (app.sequencing.order === "batch" ? app.sequencing.batchOrder : []).map(
        (name, position) => [name, position],
      ),
    );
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
    const broadcast = (settlement: SentSettlement) =>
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
        try: async () => {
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
          return (await app.relayer.signTransaction({
            type: "eip1559",
            chainId: app.chainId,
            nonce: settlement.nonce,
            to: app.address,
            data: settlementCalldata(settlement, {
              credentialID: schedulerCredentialID,
              signature,
            }),
            gas: BigInt(settlement.gasLimit),
            accessList: settlement.accessList,
            maxFeePerGas: MAX_FEE_PER_GAS,
            maxPriorityFeePerGas: MAX_PRIORITY_FEE_PER_GAS,
          })) as Hex.Hex;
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

    const credentialExpiration = credentialExpirationLocator(app.storageLayout);

    type MutationOutcome = Result.Result<
      Execution & { mutation: AcceptedMutation },
      ExecuteMutationError | SchedulerCredentialError
    >;

    /**
     * Executes `mutations` in order in one evm call. Each is checked against
     * the state the ones before it left: its credential's expiration, and the
     * execution hash its calldata starts from.
     */
    const executeMutations = (
      mutations: ReceivedMutation[],
      newPreimages: Hex.Hex[],
      block: { number: bigint; timestamp: bigint },
    ) =>
      Effect.gen(function* () {
        const { timestamp } = block;
        const minExpiration = Number(timestamp) + EXPIRATION_MARGIN;
        const outcomes: (MutationOutcome | undefined)[] = [];
        const txs: ExecuteGroupParams["txs"] = [];
        const executed: { index: number; calldata: Hex.Hex }[] = [];
        for (const [index, mutation] of mutations.entries()) {
          // The execution hash is written in by the evm.
          const encoded = yield* Effect.result(
            encodeMutation(
              mutation,
              ZERO_WORD,
              timestamp,
              schedulerCredentialID,
            ),
          );
          if (Result.isFailure(encoded)) {
            outcomes.push(Result.fail(encoded.failure));
            continue;
          }
          const { authorization } = mutation;
          if (
            authorization.expiration !== 0 &&
            authorization.expiration < minExpiration
          ) {
            outcomes.push(
              Result.fail(
                new MutationExpiresTooSoonError({
                  expiration: authorization.expiration,
                  minExpiration,
                }),
              ),
            );
            continue;
          }
          outcomes.push(undefined);
          executed.push({ index, calldata: encoded.success });
          txs.push({
            data: encoded.success,
            expiration:
              mutation.name === "CreateAccount"
                ? undefined
                : {
                    ...credentialExpiration(
                      authorization.accountID,
                      Number(authorization.credentialID),
                    ),
                    min: minExpiration,
                  },
          });
        }
        if (txs.length === 0) return outcomes as MutationOutcome[];

        const pending = yield* evm.startExecuteGroup({
          from: app.scheduler.address,
          to: app.address,
          block: toBlockParams(block),
          execution_hash_slot: executionHashSlot,
          max_gas: settlementGas(app.hardfork),
          txs,
        });
        setGroupRunning(true);
        // The JS thread runs on meanwhile; the evm lock is still held.
        const results = yield* (yield* EvmIo)(pending);
        // The results below update the cache before anything reads it.
        setGroupRunning(false);
        for (const [i, result] of results.entries()) {
          const { index, calldata } = executed[i]!;
          outcomes[index] = executionOutcome(
            mutations[index]!,
            calldata,
            result,
            minExpiration,
            newPreimages,
          );
        }
        return outcomes as MutationOutcome[];
      });

    const executionOutcome = (
      mutation: ReceivedMutation,
      calldata: Hex.Hex,
      result: ExecuteGroupTxResult,
      minExpiration: number,
      newPreimages: Hex.Hex[],
    ): MutationOutcome => {
      if (result.outcome === "expired") {
        return Result.fail(
          new MutationExpiresTooSoonError({
            expiration: result.expiration,
            minExpiration,
          }),
        );
      }
      if (result.outcome === "error") {
        return Result.fail(
          new EvmCallError({
            method: "execute",
            message: `execute failed: ${result.error}`,
            cause: result.error,
          }),
        );
      }
      if (result.outcome === "too_large") {
        invalidateStorageCache();
        return Result.fail(new MutationTooLargeError({ gas: result.gas_used }));
      }
      const { outcome: _, from_execution_hash, ...executeResult } = result;
      if (executeResult.status === "revert") {
        const revert = decodeRevert(app.abi, executeResult.data);
        return Result.fail(
          schedulerCredentialError(revert) ?? new MutationRevertedError(revert),
        );
      }
      if (executeResult.status === "halt") {
        return Result.fail(
          new MutationHaltedError({ reason: executeResult.reason }),
        );
      }
      recordExecution(executeResult, newPreimages);
      const fromExecutionHash = Hex.padLeft(from_execution_hash, 32);
      return Result.succeed({
        mutation: updateMutationToAccepted(mutation, nextExecutionIndex++),
        fromExecutionHash,
        executeResult,
        // The calldata as it executed, from its execution hash.
        calldata: Hex.concat(
          Hex.slice(calldata, 0, 4),
          fromExecutionHash,
          Hex.slice(calldata, 36),
        ),
      });
    };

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
     * split into settlements, each signed with the next nonce and broadcast.
     * Its rows are queued to commit, and once they do each `reply` resolves
     * and its events are emitted.
     * `batch` is the group's batch when it executes again after a resync.
     */
    const executeGroup = (
      received: {
        mutation: ReceivedMutation;
        reply?: Deferred.Deferred<AcceptedMutation, ExecuteMutationError>;
      }[],
      queueIndexes: bigint[],
      batch?: RuntimeBatch,
    ) =>
      Effect.gen(function* () {
        const block = latest;
        // Preimages are loaded from Postgres at startup and survive rewinds.
        const newPreimages: Hex.Hex[] = [];
        const accepted: (Execution & { mutation: AcceptedMutation })[] = [];
        const outcomes: (AcceptedMutation | RejectedMutation)[] = [];
        const replies: {
          reply: Deferred.Deferred<AcceptedMutation, ExecuteMutationError>;
          mutation: AcceptedMutation;
        }[] = [];
        const results = yield* executeMutations(
          received.map(({ mutation }) => mutation),
          newPreimages,
          block,
        );
        for (const [index, { mutation, reply }] of received.entries()) {
          const result = results[index]!;
          if (Result.isFailure(result)) {
            if (result.failure._tag === "SchedulerCredentialError") {
              return yield* result.failure;
            }
            outcomes.push(updateMutationToRejected(mutation, result.failure));
            if (reply) yield* Deferred.fail(reply, result.failure);
            continue;
          }
          accepted.push(result.success);
          outcomes.push(result.success.mutation);
          if (reply) replies.push({ reply, mutation: result.success.mutation });
        }
        const forced: (Execution & { queueIndex: bigint })[] = [];
        for (const queueIndex of queueIndexes) {
          const execution = yield* executeEnqueue(
            queueIndex,
            newPreimages,
            block,
          );
          if (execution === undefined) discardedQueueIndexes.push(queueIndex);
          else forced.push(execution);
        }
        const toExecutionHash = yield* readExecutionHash;

        const events = outcomes.map(emitMutation);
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
          if (mutations.length > 0 && batch !== undefined) {
            groupBatch = Object.assign(batch, { mutations });
            batch = undefined;
          } else if (mutations.length > 0) {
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
        const committed = write([
          ...insertMutations(
            app.mutationSchema,
            accepted.map(({ mutation }) => mutation),
          ),
          ...insertStorageSlots(app.typewriterSchema, executions),
          ...insertKeccakPreimages(app.typewriterSchema, newPreimages),
        ]);
        // Reply and emit once the rows commit, without holding up the next group.
        // Completing a Deferred resumes its waiters synchronously, so this
        // queues before the writer resolves the next write. The replies are
        // queued too, so nothing here can run past the op budget and yield.
        yield* Deferred.await(committed).pipe(
          Effect.andThen(
            Queue.offer(emits, [
              ...replies.map(({ reply, mutation }) =>
                Deferred.succeed(reply, mutation).pipe(Effect.asVoid),
              ),
              ...events,
            ]),
          ),
          Effect.forkIn(scope),
        );

        // Signed under the evm lock, so in nonce order.
        for (const group of groups) {
          const raw = yield* sign(group);
          const settlement: SentSettlement = {
            ...group,
            status: "sent",
            raw,
            hash: Hash.keccak256(raw),
            sentAt: watched,
            firstSentAt: watched,
          };
          settlements.push(settlement);
          yield* Effect.logDebug("Sending settlement transaction").pipe(
            Effect.annotateLogs({
              nonce: settlement.nonce,
              transaction_hash: settlement.hash,
              gas_limit: settlement.gasLimit,
              mutation_count: settlement.batch?.mutations.length ?? 0,
              enqueue_count: settlement.queueIndexes.length,
            }),
          );
          yield* broadcast(settlement);
        }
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
      // Mutations wait out a resync rather than execute on state it rewinds.
      while (
        !(yield* withEvm(
          resyncing()
            ? Effect.succeed(false)
            : executeGroup(received, queueIndexes).pipe(Effect.as(true)),
        ))
      ) {
        yield* Effect.sleep(Duration.millis(app.blockPollingIntervalMs));
      }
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
    const checkRelayer = (finalized: { number: bigint; hash: Hex.Hex }) =>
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
        const { expected, spent, difference } = relayerLedger.reconcile(
          balance,
          finalized.number,
        );
        if (difference < 0n) {
          return yield* new RelayerBalanceError({
            reason: "spentElsewhere",
            relayer: app.relayer.address,
            blockNumber: finalized.number,
            balance,
            required: expected,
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
      fromBlock: startBlock,
      pollIntervalMs: app.blockPollingIntervalMs,
      bufferSize: WATCH_BUFFER_SIZE,
      logFilter: {
        address: app.address,
        selector: toEventSelector(
          getAbiItem({ abi: TYPEWRITER_ABI, name: "ForceInclusionQueued" }),
        ),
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
              watched = block.number;
              if (block.logs.length > 0) unfinalizedEnqueues.push(block);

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
                  if (receipt.status === "reverted") {
                    if (!resyncing()) {
                      yield* Effect.logWarning(
                        "Settlement transaction reverted onchain",
                      ).pipe(
                        Effect.annotateLogs({
                          transaction_hash: receipt.transactionHash,
                        }),
                      );
                    }
                    updateStatus<SentSettlement, LandedSettlement>(settlement, {
                      status: "reverted",
                      block: runtimeBlock,
                    });
                    continue;
                  }
                  if (resyncing()) {
                    return yield* new SettlementAfterRevertError({
                      transactionHash: receipt.transactionHash,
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
                  block.number < settlement.sentAt + REBROADCAST_BLOCKS
                ) {
                  continue;
                }
                settlement.sentAt = block.number;
                if (block.number - settlement.firstSentAt <= STUCK_BLOCKS) {
                  yield* broadcast(settlement);
                  continue;
                }
                // The watch can be behind the chain, where it already landed.
                const receipt = yield* untilSuccess(
                  rpc.request({
                    method: "eth_getTransactionReceipt",
                    params: [settlement.hash],
                  }),
                );
                if (receipt === null) {
                  return yield* new SettlementStuckError({
                    nonce: settlement.nonce,
                    transactionHash: settlement.hash,
                    blocks: STUCK_BLOCKS,
                  });
                }
                settlement.firstSentAt = block.number;
              }
              return;
            }

            // A reorg replaced `block`. Its settlements are sent again as
            // signed, and land with the same result, since each pins its
            // timestamp.
            case "Removed": {
              const { block } = message;
              relayerLedger.removed(block.hash);
              unfinalizedEnqueues = unfinalizedEnqueues.filter(
                ({ hash }) => hash !== block.hash,
              );
              const removed = settlements.filter(
                (settlement): settlement is LandedSettlement =>
                  (settlement.status === "included" ||
                    settlement.status === "reverted") &&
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
              const included = removed.some(
                ({ status }) => status === "included",
              );
              for (const settlement of removed) {
                delete (settlement as Partial<LandedSettlement>).block;
                const sent = updateStatus<LandedSettlement, SentSettlement>(
                  settlement,
                  { status: "sent" },
                );
                sent.sentAt = 0n;
                sent.firstSentAt = watched;
              }
              if (!included) return;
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
              // Requested before taking the evm, which the accept worker waits on.
              const onchain = resyncing()
                ? yield* untilSuccess(
                    requestExecutionHash(app.address, finalized.hash).pipe(
                      Effect.provideService(Rpc, rpc),
                    ),
                  )
                : undefined;

              yield* withEvm(
                Effect.gen(function* () {
                  // Every enqueue takes a queue index onchain, so the evm
                  // replays each one with its bytes once its block is final,
                  // where no reorg undoes it. The next group force-executes it.
                  for (const enqueued of unfinalizedEnqueues) {
                    if (enqueued.number > finalized.number) continue;
                    for (const log of enqueued.logs) {
                      const queued = decodeForceInclusionQueued(log);
                      const executeResult = yield* evm.execute({
                        from: "0x0000000000000000000000000000000000000000",
                        to: app.address,
                        data: encodeEnqueueCalldata(queued),
                        // An enqueue records its block's timestamp.
                        block: toBlockParams(enqueued),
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
                      yield* evm.pruneJournals({
                        journal_ids: [executeResult.journal_id],
                      });
                      invalidateStorageCache(
                        executeResult.slot_writes.map((write) => write.slot),
                      );
                      Queue.offerUnsafe(inbox, { queueIndex: queued.index });
                    }
                  }
                  unfinalizedEnqueues = unfinalizedEnqueues.filter(
                    ({ number }) => number > finalized.number,
                  );

                  // A final settlement's journals can't be rewound.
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

                  // Once every settlement from the first revert on is final,
                  // the chain is where the first started, and they all
                  // execute again. A reorg can't undo a final revert.
                  if (
                    settlements.length === 0 ||
                    !settlements.every(
                      (settlement) =>
                        settlement.status === "reverted" &&
                        settlement.block.number <= finalized.number,
                    )
                  ) {
                    return;
                  }
                  const rewound = settlements as LandedSettlement[];
                  const first = rewound[0]!;
                  // Only a late landing is fixed by executing again at a newer timestamp.
                  if (
                    first.timestamp <= first.block.timestamp &&
                    first.block.timestamp - first.timestamp <=
                      BigInt(EXPIRATION_MARGIN)
                  ) {
                    return yield* new SettlementRevertedError({
                      transactionHash: first.hash,
                    });
                  }
                  if (onchain !== first.fromExecutionHash) {
                    return yield* new ResyncMismatchError({
                      blockNumber: finalized.number,
                      expected: first.fromExecutionHash,
                      actual: onchain!,
                    });
                  }
                  settlements = [];
                  yield* evm.revertJournals({
                    journal_ids: rewound.flatMap(
                      ({ journalIds }) => journalIds,
                    ),
                  });
                  invalidateStorageCache();
                  nextExecutionIndex = first.fromExecutionIndex;
                  const retried = discardedQueueIndexes.splice(0);
                  write(
                    deleteExecutionsFrom(
                      app.mutationSchema,
                      app.typewriterSchema,
                      nextExecutionIndex,
                    ),
                  );
                  for (const { batch, queueIndexes } of rewound) {
                    const received = (batch?.mutations ?? []).map(
                      (mutation) => ({
                        mutation: toUnexecuted(mutation as AcceptedMutation),
                      }),
                    );
                    yield* executeGroup(received, queueIndexes, batch);
                  }
                  for (const queueIndex of retried) {
                    Queue.offerUnsafe(inbox, { queueIndex });
                  }
                  yield* Effect.logWarning("Executed settlements again").pipe(
                    Effect.annotateLogs({
                      from_execution_index: first.fromExecutionIndex,
                      rewound_count: rewound.length,
                      settlement_count: settlements.length,
                    }),
                  );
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
    // Programs

    const program = Effect.all(
      [acceptProgram, writerProgram, emitterProgram, watchProgram],
      {
        concurrency: "unbounded",
      },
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

        yield* Effect.logDebug("Received mutation").pipe(
          Effect.annotateLogs({
            mutation: runtimeMutation.name,
            params: runtimeMutation.params,
          }),
        );

        yield* emitMutation(runtimeMutation);
        const reply = yield* Deferred.make<
          AcceptedMutation,
          ExecuteMutationError
        >();
        const acceptStartedAt = yield* startTimer;
        Queue.offerUnsafe(inbox, { mutation: runtimeMutation, reply });
        return { runtimeMutation, reply, acceptStartedAt };
      }).pipe(
        // Mutations queue in the order `execute` is called. Otherwise the
        // fiber could yield to another `execute` call once it runs past its op
        // budget, for example while decoding a large mutation.
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
      );

      return Effect.gen(function* () {
        const { runtimeMutation, reply, acceptStartedAt } = yield* receive;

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
      on,
      program,
    } as TypewriterEffect<storageConfig, mutationsConfig, sequencingConfig>;
  });
}
