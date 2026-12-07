import type { AbiParameter } from "abitype";
import type { Hex } from "ox";
import type { AccessList } from "typewriter-evm";
import type {
  AbiParametersToValue,
  MutationConfig,
  MutationsConfig,
  PrivilegedMutationName,
  ResolvedTypewriterMutationConfig,
  SequencingConfig,
  SignedMutationName,
  StorageConfig,
} from "./config";
import type { StorageRootProperty } from "./typewriter";
import type { KeyType, SchedulerRole } from "./typewriter-constants";
import type { ExecuteMutationError } from "./typewriter-errors";

export type { KeyType, SchedulerRole };

export type Credential = {
  expiration: number;
  keyType: KeyType;
  permissions: bigint;
  publicKey: Hex.Hex;
};

/** `struct SchedulerCredential`. */
export type SchedulerCredential = {
  expiration: number;
  keyType: KeyType;
  role: SchedulerRole;
  publicKey: Hex.Hex;
};

export type Authorization = {
  accountID: Hex.Hex;
  credentialID: bigint;
  nonce: bigint;
  expiration: number;
  signature: Hex.Hex;
};

export type Account = {
  nonces: Readonly<Record<`${bigint}`, bigint>>;
  credentials: Credential[];
  rootCredentials: bigint;
};

export type CreateAccountParams = {
  keyType: KeyType;
  publicKey: Hex.Hex;
};

export type AddCredentialParams = {
  expiration: number;
  keyType: KeyType;
  permissions: bigint;
  publicKey: Hex.Hex;
};

export type RemoveCredentialParams = {
  credentialID: bigint;
};

/** `value` as `execute` takes it: each bigint can also be a decimal string. */
export type ExecuteInput<value> = value extends bigint
  ? bigint | string
  : value extends object
    ? { [key in keyof value]: ExecuteInput<value[key]> }
    : value;

type MutationParams<mutationConfig extends MutationConfig> =
  readonly AbiParameter[] extends mutationConfig["params"]
    ? unknown
    : AbiParametersToValue<mutationConfig["params"]>;

export type MutationParamsForName<
  name extends string,
  mutationConfig extends MutationConfig,
> = name extends "CreateAccount"
  ? CreateAccountParams
  : name extends "AddCredential"
    ? AddCredentialParams
    : name extends "RemoveCredential"
      ? RemoveCredentialParams
      : MutationParams<mutationConfig>;

export type TypewriterMutation<
  name extends string = string,
  mutationConfig extends MutationConfig = MutationConfig,
> = {
  name: name;
  params: MutationParamsForName<name, mutationConfig>;
  authorization: Authorization;
};

export type TypewriterMutationInput<
  mutationsConfig extends Record<string, MutationConfig>,
  name extends
    SignedMutationName<mutationsConfig> = SignedMutationName<mutationsConfig>,
> = {
  [name in SignedMutationName<mutationsConfig>]: {
    /** The mutation as it was signed. */
    mutation: {
      name: name;
      params: ExecuteInput<MutationParamsForName<name, mutationsConfig[name]>>;
    } & ExecuteInput<Omit<Authorization, "signature">>;
    /** The signature over `mutation`, encoded for the credential's key type. */
    signature: Hex.Hex;
  };
}[name];

/** The params `executePrivileged` takes for the privileged mutation `name`. */
export type PrivilegedMutationParams<
  mutationsConfig extends Record<string, MutationConfig>,
  name extends PrivilegedMutationName<mutationsConfig>,
> = ExecuteInput<MutationParamsForName<name, mutationsConfig[name]>>;

export type MutationStatus =
  | "received"
  | "accepted"
  | "rejected"
  | "included"
  | "finalized";

export type BatchStatus = "accepted" | "included" | "finalized";
export type BlockStatus = "included" | "finalized" | "removed";

type MutationBase = {
  name: string;
  params: unknown;
  /** `undefined` for a privileged mutation, which has no account or signature. */
  authorization: Authorization | undefined;
  /**
   * For a privileged mutation submitted with a function of state: computes
   * `params` from the state it executes against, just before it executes.
   */
  resolveParams?: (state: unknown) => unknown;
  config: ResolvedTypewriterMutationConfig;
};

/** Set when the mutation executes against the speculative state. */
type Execution = {
  /** The `execution_index` primary key of the mutation's row. */
  executionIndex: bigint;
};

/** Mirrors the `block_*` and `transaction_*` columns of a mutation row. */
export type Inclusion = {
  blockNumber: bigint;
  blockHash: Hex.Hex;
  blockTimestamp: bigint;
  transactionHash: Hex.Hex;
  transactionIndex: number;
};

/**
 * A mutation from `execute`. An `enqueue` is not one: revm force-executes it
 * from its bytes, and it has no events or mutation row.
 */
export type ReceivedMutation = MutationBase & { status: "received" };
export type AcceptedMutation = MutationBase &
  Execution & { status: "accepted" };
export type IncludedMutation = MutationBase &
  Execution &
  Inclusion & { status: "included" | "finalized" };
export type RejectedMutation = MutationBase & {
  status: "rejected";
  error: ExecuteMutationError;
};

export type RuntimeMutation =
  | ReceivedMutation
  | AcceptedMutation
  | IncludedMutation
  | RejectedMutation;

export type RuntimeBatch = {
  status: BatchStatus;
  id: number;
  mutations: (AcceptedMutation | IncludedMutation)[];
};

export type RuntimeBlock = {
  status: "included" | "finalized";
  number: bigint;
  hash: Hex.Hex;
  timestamp: bigint;
  batches: RuntimeBatch[];
};

/** One settlement transaction: a batch, then the enqueues it force-executes. */
export type SettlementBase = {
  /** The timestamp it executes at, onchain as in revm. */
  timestamp: bigint;
  /** The `executionHash` and `executionIndex` it starts from. */
  fromExecutionHash: Hex.Hex;
  fromExecutionIndex: bigint;
  /** The `executionHash` once it executes, which the scheduler signs. */
  toExecutionHash: Hex.Hex;
  batch: RuntimeBatch | undefined;
  queueIndexes: bigint[];
  /** The revm journals of its executions. */
  journalIds: number[];
  gasLimit: number;
  /** Warms the storage pages its executions touch. */
  accessList: AccessList;
  nonce: number;
};

type Transmission = {
  raw: Hex.Hex;
  hash: Hex.Hex;
  /** Whether its row has committed, so it can be broadcast. */
  committed: boolean;
  /** The block number when it was last broadcast. */
  sentAt: bigint;
};

export type SentSettlement = SettlementBase & Transmission & { status: "sent" };
export type LandedSettlement = SettlementBase &
  Transmission & { status: "included" | "reverted"; block: RuntimeBlock };

export type RuntimeSettlement = SentSettlement | LandedSettlement;

/** Fields of a runtime mutation that listeners never see. */
type RuntimeOnlyField = "config" | "resolveParams";

type ToMutationEvent<
  mutation,
  name extends string,
  params,
  privileged extends boolean,
> = mutation extends unknown
  ? privileged extends true
    ? Omit<mutation, RuntimeOnlyField | "name" | "params" | "authorization"> & {
        name: name;
        /**
         * `undefined` on a rejection of a mutation whose params were a
         * function of state that failed before returning them.
         */
        params: mutation extends { status: "rejected" }
          ? params | undefined
          : params;
        authorization: undefined;
      }
    : Omit<mutation, RuntimeOnlyField | "name" | "params" | "authorization"> & {
        name: name;
        params: params;
        authorization: Authorization;
      }
  : never;

export type MutationEvent<
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = {
  [name in keyof mutationsConfig & string]: ToMutationEvent<
    RuntimeMutation,
    name,
    MutationParamsForName<name, mutationsConfig[name]>,
    mutationsConfig[name] extends { readonly privileged: true } ? true : false
  >;
}[keyof mutationsConfig & string];

type AcceptedMutationEvent<mutationsConfig extends MutationsConfig> = Extract<
  MutationEvent<mutationsConfig>,
  { status: "accepted" }
>;
type IncludedMutationEvent<mutationsConfig extends MutationsConfig> = Extract<
  MutationEvent<mutationsConfig>,
  { status: "included" | "finalized" }
>;

export type BatchEvent<
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = { id: number } & (
  | { status: "accepted"; mutations: AcceptedMutationEvent<mutationsConfig>[] }
  | {
      status: "included" | "finalized";
      mutations: IncludedMutationEvent<mutationsConfig>[];
    }
);

export type BlockEvent<
  sequence extends SequencingConfig = SequencingConfig,
  mutationsConfig extends MutationsConfig = MutationsConfig,
> =
  | ({
      status: "included" | "finalized";
      number: bigint;
      hash: Hex.Hex;
      timestamp: bigint;
    } & (sequence extends "fifo"
      ? { mutations: IncludedMutationEvent<mutationsConfig>[] }
      : {
          batches: Extract<
            BatchEvent<mutationsConfig>,
            { status: "included" | "finalized" }
          >[];
        }))
  | {
      /** A reorg replaced a block that was `included`. */
      status: "removed";
      number: bigint;
      hash: Hex.Hex;
      timestamp: bigint;
    };

export type MutationListener<
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = (event: MutationEvent<mutationsConfig>) => void;
export type BatchListener<
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = (event: BatchEvent<mutationsConfig>) => void;
export type BlockListener<
  sequence extends SequencingConfig = SequencingConfig,
  mutationsConfig extends MutationsConfig = MutationsConfig,
> = (event: BlockEvent<sequence, mutationsConfig>) => void;

/**
 * The `on` overloads. Each returns `unsubscribe`, wrapped as the caller needs.
 * `"batch"` events exist only with batch sequencing, so a FIFO app can't
 * listen for them.
 */
export type On<
  sequence extends SequencingConfig,
  mutationsConfig extends MutationsConfig,
  unsubscribe,
> = {
  (event: "mutation", cb: MutationListener<mutationsConfig>): unsubscribe;
  (event: "block", cb: BlockListener<sequence, mutationsConfig>): unsubscribe;
} & ([sequence] extends ["fifo"]
  ? unknown
  : (event: "batch", cb: BatchListener<mutationsConfig>) => unsubscribe);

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
