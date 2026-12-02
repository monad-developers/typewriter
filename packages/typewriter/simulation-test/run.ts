import type { Hex } from "ox";
import type {
  BatchEvent,
  BlockEvent,
  MutationEvent,
} from "../src/typewriter-types";
import type { Mutation } from "./assessment";
import type { AssessmentMutations } from "./assessment-constants";

/**
 * The key of a mutation in the events: its account and nonce, and whether it
 * creates the account. Every mutation of a run has its own: an account's
 * creation and its first mutation share nonce 0.
 */
export function mutationKey({
  name,
  authorization,
}: {
  name: string;
  authorization: { accountID: unknown; nonce: unknown };
}): string {
  return `${name === "CreateAccount" ? "create:" : ""}${String(authorization.accountID).toLowerCase()}:${String(authorization.nonce)}`;
}

/** The name of a rejection: a revert's error name, or the error's tag. */
export function errorName(error: { _tag: string; errorName?: string }): string {
  return error._tag === "MutationRevertedError"
    ? (error.errorName ?? error._tag)
    : error._tag;
}

/** How a submission must end. Validation checks the run and the chain against it. */
export type Expected = {
  /** It executes, unless it is rejected with one of `errors`. */
  executes: boolean;
  /** The errors it may be rejected with. */
  errors: string[];
  /** The errors its resubmission may be rejected with. */
  resubmissionErrors: string[];
};

/**
 * What `execute` returned: nothing, or the name of its error, such as
 * `InvalidNonce`. `calls` is how many times the client called it: once, and
 * again after each crash of the runtime that interrupted it.
 */
export type Result = { error?: string; calls: number };

/** One mutation the client submitted. */
export type Submission = {
  label: string;
  key: string;
  via: "execute" | "enqueue";
  mutation: Mutation;
  expected: Expected;
  resubmitted: boolean;
  /** What `execute` returned: for the submission, then for its resubmission. */
  results: Result[];
  /**
   * Whether the runtime holds the mutation, so it must execute unless it is
   * dropped: its `execute` succeeded, or a crash interrupted it and its row
   * is in the database.
   */
  held: boolean;
  /** The `enqueue` transaction. */
  transactionHash: Hex.Hex | undefined;
};

/** A reorg the harness made. */
export type Reorg = {
  /** The hashes of the blocks it replaced. */
  replaced: Hex.Hex[];
  timestamp: number;
};

/** A crash of the runtime, as how many events the run had recorded by then. */
export type Crash = {
  mutationEvents: number;
  batchEvents: number;
  blockEvents: number;
};

/**
 * What a mutation event is to its mutation. A call of `execute` is `received`,
 * then `refused` or `accepted`. A mutation the runtime accepted and then
 * rejected, when it executed again after a settlement reverted, is `dropped`.
 */
export type Lifecycle =
  | "received"
  | "refused"
  | "accepted"
  | "dropped"
  | "included"
  | "finalized";

const EXPIRED = [
  "AuthorizationExpired",
  "CredentialExpired",
  "MutationExpiresTooSoonError",
];

/** Tells each mutation event's {@link Lifecycle}, from the events before it. */
export function makeLifecycles() {
  // The calls of each key that the runtime has received and not answered.
  const waiting = new Map<string, number>();
  return {
    /** A crash answers no call. */
    crash: () => waiting.clear(),
    of: (event: MutationEvent): Lifecycle => {
      if (event.status === "included" || event.status === "finalized") {
        return event.status;
      }
      const key = mutationKey(event);
      const calls = waiting.get(key) ?? 0;
      if (event.status === "received") {
        waiting.set(key, calls + 1);
        return "received";
      }
      // Only an expiry drops a mutation, and only when no call is waiting.
      if (
        event.status === "rejected" &&
        calls === 0 &&
        EXPIRED.includes(errorName(event.error))
      ) {
        return "dropped";
      }
      // A mutation that executes again is accepted again, with no call.
      if (calls > 0) waiting.set(key, calls - 1);
      return event.status === "rejected" ? "refused" : "accepted";
    },
  };
}

/** The {@link Lifecycle} of each of the run's mutation events. */
export function lifecycles(run: Run): Lifecycle[] {
  const lifecycle = makeLifecycles();
  const crashes = new Set(run.crashes.map((crash) => crash.mutationEvents));
  return run.mutationEvents.map((event, i) => {
    if (crashes.has(i)) lifecycle.crash();
    return lifecycle.of(event);
  });
}

/** The chain's latest block right after the runtime rejected a mutation as expired. */
export type ExpiryCheck = {
  key: string;
  expiration: number;
  /**
   * The seconds before the latest block that the authorization must expire
   * by: `0` for `AuthorizationExpired`, and `EXPIRATION_MARGIN` for
   * `MutationExpiresTooSoonError`.
   */
  margin: number;
  latestTimestamp: number;
};

/** Everything the run recorded, for validation against the chain. */
export type Run = {
  /** In submission order. */
  submissions: Submission[];
  mutationEvents: MutationEvent<AssessmentMutations>[];
  /** Emitted only with batch sequencing. */
  batchEvents: BatchEvent<AssessmentMutations>[];
  blockEvents: BlockEvent<"fifo" | "batch", AssessmentMutations>[];
  reorgs: Reorg[];
  expiryChecks: ExpiryCheck[];
  crashes: Crash[];
};

export function makeRun(): Run {
  return {
    submissions: [],
    mutationEvents: [],
    batchEvents: [],
    blockEvents: [],
    reorgs: [],
    expiryChecks: [],
    crashes: [],
  };
}

/** Freezes `value` and everything it holds, so the runtime cannot change what the client sent. */
export function deepFreeze<value>(value: value): value {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}
