import { abiParametersToValues } from "abipg";
import { asc } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { Effect, Exit } from "effect";
import { Hex } from "ox";
import { createStorageView, type StorageView } from "storage-layout";
import { encodeFunctionData } from "viem";
import type { DeployedTypewriterApp } from "../src/config";
import type { Db } from "../src/db";
import {
  accountStorage,
  selectKeccakPreimages,
  selectStorageSlots,
} from "../src/db-query";
import { TYPEWRITER_SCHEMA_VERSION } from "../src/db-schema";
import { builder } from "../src/db-transport";
import { creationCodeHash } from "../src/deploy";
import { EMPTY_BATCH, encodeExecuteCalldata } from "../src/encoding";
import type { RpcRequest } from "../src/rpc-transport";
import { EXPIRATION_MARGIN, TYPEWRITER_ABI } from "../src/typewriter-constants";
import type { BlockEvent, MutationEvent } from "../src/typewriter-types";
import type { AppMutationName, Mutation } from "./assessment";
import type {
  AssessmentMutations,
  AssessmentStorage,
} from "./assessment-constants";
import type { Chain, StateDiff } from "./chain";
import { type Executed, type Onchain, readOnchain } from "./onchain";
import type { Plan } from "./plan";
import {
  errorName,
  type Lifecycle,
  lifecycles,
  mutationKey,
  type Result,
  type Run,
  type Submission,
} from "./run";

type Params = {
  app: DeployedTypewriterApp;
  chain: Chain;
  db: Db;
  run: Run;
  /** The runtime, still alive after the drain, to read its views. */
  typewriter: Pick<StorageView<AssessmentStorage, false>, "state" | "accounts">;
  ordering: Plan["typewriter"]["ordering"];
};

/**
 * Checks the run against the chain. First the harness's own rules: what
 * executed, and in what order. Then the chain is the source of truth for the
 * runtime's events, its database, and its state. Dies with one line per
 * mismatch. Returns the gas used and the gas limits of the settlements that
 * succeeded.
 */
export function validate(params: Params): Effect.Effect<{
  gasUsed: bigint;
  gasLimit: bigint;
  forceExecutions: number;
}> {
  return Effect.gen(function* () {
    const { app, chain, run } = params;
    const onchain = yield* readOnchain({
      app,
      chain,
      submissions: run.submissions,
    });
    const check = makeCheck(run);

    checkSettlements(check, onchain);
    checkOutcomes(check, run, onchain);
    checkOrder(check, run, onchain, params.ordering);
    checkFinality(check, run, onchain);
    yield* checkQueue(check, run, onchain, params);

    checkMutationEvents(check, run, onchain);
    checkBatchEvents(check, run, onchain, params.ordering);
    checkBlockEvents(check, run, onchain);
    yield* checkDatabase(check, onchain, params);
    yield* checkRuntimeState(check, onchain, params);

    if (check.errors.length > 0) {
      return yield* Effect.die(check.errors.join("\n"));
    }

    const succeeded = onchain.settlements.filter(({ reverted }) => !reverted);
    return {
      gasUsed: succeeded.reduce((sum, { gasUsed }) => sum + gasUsed, 0n),
      gasLimit: succeeded.reduce((sum, { gasLimit }) => sum + gasLimit, 0n),
      forceExecutions: onchain.forceExecutions.length,
    };
  });
}

type Check = {
  errors: string[];
  fail: (message: string) => void;
  equal: (actual: unknown, want: unknown, what: string) => void;
  /** The submission of each key. */
  submissions: Map<string, Submission>;
  label: (key: string) => string;
};

function makeCheck(run: Run): Check {
  const errors: string[] = [];
  const submissions = new Map(
    run.submissions.map((submission) => [submission.key, submission]),
  );
  return {
    errors,
    fail: (message) => errors.push(message),
    equal: (actual, want, what) => {
      if (toJson(actual) !== toJson(want)) {
        errors.push(`${what}: got ${toJson(actual)}, want ${toJson(want)}`);
      }
    },
    submissions,
    label: (key) => submissions.get(key)?.label ?? key,
  };
}

/**
 * Every settlement succeeded, reverted because it landed after the delay its
 * pinned timestamp allows, or reverted right after one that reverted or a
 * force-execution someone else sent. Settlements executed only submitted
 * mutations, each once.
 */
function checkSettlements(check: Check, onchain: Onchain) {
  onchain.settlements.forEach((settlement) => {
    // One that started from another execution hash, after a revert, a
    // force-execution, or an earlier runtime's settlement that landed after a
    // restart, reverts; any other revert is a late landing.
    if (!settlement.mismatched && settlement.reverted && !settlement.late) {
      check.fail(
        `settlement ${settlement.transactionHash} reverted, but it landed in block ${settlement.blockNumber} within the delay its pinned timestamp allows`,
      );
    }
  });
  const seen = new Set<string>();
  for (const { key, executionIndex } of onchain.executed) {
    const submission = check.submissions.get(key);
    if (submission === undefined) {
      check.fail(`execution index ${executionIndex}: no one submitted ${key}`);
      continue;
    }
    if (seen.has(key)) {
      check.fail(`${submission.label}: executed again at ${executionIndex}`);
    }
    seen.add(key);
  }
}

/**
 * Each submission ended as expected: it executed onchain, or it was rejected
 * with an error its submission explains. An expiry is checked against the
 * chain at the time of the rejection, and an executed mutation's expirations
 * against the timestamp it executed at.
 */
function checkOutcomes(check: Check, run: Run, onchain: Onchain) {
  const executed = executedByKey(onchain);
  const events = eventsByKey(run);
  const dropped = droppedKeys(run);

  for (const submission of run.submissions) {
    const { label, key, via, expected } = submission;
    const onChain = executed.get(key);
    const rejections = (events.get(key) ?? []).flatMap((event) =>
      event.status === "rejected" ? [errorName(event.error)] : [],
    );
    // A call after a crash interrupted one is a resubmission, if the
    // interrupted call was accepted.
    const again =
      submission.resubmitted ||
      submission.results.some((result) => result.calls > 1);
    const allowed = [
      ...expected.errors,
      ...(again ? [...expected.resubmissionErrors, ...LATE_ERRORS] : []),
    ];
    const want =
      allowed.length === 0
        ? "no rejection"
        : `rejected with ${allowed.join(" or ")}`;

    if (onChain !== undefined && !expected.executes) {
      check.fail(
        `${label}: executed at ${onChain.executionIndex}, want ${want}`,
      );
    }
    for (const error of rejections) {
      if (!allowed.includes(error)) {
        check.fail(`${label}: rejected with ${error}, want ${want}`);
      }
    }
    // A call's margin check refuses an expired authorization or credential
    // before it executes, so only a runtime executing the mutation again
    // rejects it as expired, and that drop is final: the mutation must never
    // execute onchain after it.
    const expiredDrop = rejections.find(
      (error) =>
        error === "AuthorizationExpired" || error === "CredentialExpired",
    );
    if (onChain !== undefined && expiredDrop !== undefined) {
      check.fail(
        `${label}: dropped with ${expiredDrop}, but executed onchain at ${onChain.executionIndex}. ${trail(run, key)}`,
      );
    }
    if (via === "enqueue" && events.has(key)) {
      check.fail(`${label}: has mutation events, want none`);
    }
    const [first, resubmission] = submission.results;
    if (
      onChain === undefined &&
      (via === "enqueue"
        ? expected.executes &&
          // An enqueue has no events, so no one sees a rejection it allows.
          // `checkQueue` checks that no one can force-execute it either.
          expected.errors.length === 0
        : submission.held && !dropped.has(key))
    ) {
      check.fail(`${label}: never executed`);
    }
    if (first !== undefined) {
      checkResult(check, `${label} execute`, first, [
        ...expected.errors,
        ...(first.calls > 1
          ? [...expected.resubmissionErrors, ...LATE_ERRORS]
          : []),
      ]);
    }
    if (resubmission !== undefined) {
      checkResult(
        check,
        `${label} resubmission`,
        resubmission,
        expected.resubmissionErrors,
      );
    }
  }

  // Each account's credentials execute in submission order, after its first.
  const credentialExpirations = new Map<string, number>();
  const added = new Map<string, number>();
  for (const { mutation } of run.submissions) {
    if (mutation.name !== "AddCredential") continue;
    const accountID = mutation.authorization.accountID.toLowerCase();
    const credentialID = (added.get(accountID) ?? 0) + 1;
    added.set(accountID, credentialID);
    credentialExpirations.set(
      `${accountID}:${credentialID}`,
      (mutation as Mutation<"AddCredential">).params.expiration,
    );
  }
  for (const { key, queueIndex, timestamp } of onchain.executed) {
    const submission = check.submissions.get(key);
    // Only the contract checks an enqueue's expiration.
    if (queueIndex !== undefined || submission === undefined) continue;
    const { accountID, credentialID, expiration } =
      submission.mutation.authorization;
    const expirations = {
      authorization: expiration,
      credential:
        credentialExpirations.get(
          `${accountID.toLowerCase()}:${credentialID}`,
        ) ?? 0,
    };
    // A runtime executes again, without the margin, a mutation an earlier
    // one accepted: one that expired would already be rejected.
    const margin = run.crashes.length > 0 ? 0 : EXPIRATION_MARGIN;
    for (const [what, at] of Object.entries(expirations)) {
      if (at !== 0 && at < Number(timestamp) + margin) {
        check.fail(
          `${submission.label}: executed at ${timestamp}, but its ${what} expires at ${at}, within the margin`,
        );
      }
    }
  }

  for (const { key, expiration, margin, latestTimestamp } of run.expiryChecks) {
    // The contract expires an authorization once `block.timestamp` passes it.
    if (expiration === 0 || expiration >= latestTimestamp + margin) {
      check.fail(
        `${check.label(key)}: rejected as expired at ${expiration}, but the latest block is at ${latestTimestamp} (margin ${margin}s)`,
      );
    }
  }
}

/** `execute` succeeded, or failed with an allowed error. */
function checkResult(
  check: Check,
  what: string,
  result: Result,
  allowed: string[],
) {
  if (result.error !== undefined && !allowed.includes(result.error)) {
    check.fail(
      `${what}: got ${result.error}, want ${allowed.join(" or ") || "success"}`,
    );
  }
}

/**
 * The client calls `execute` in submission order. FIFO executes in call
 * order. Batch sequencing takes runs of calls as batches, each in
 * `batchOrder` and then call order. Enqueued mutations execute in queue order.
 */
function checkOrder(
  check: Check,
  run: Run,
  onchain: Onchain,
  ordering: Plan["typewriter"]["ordering"],
) {
  const executed = executedByKey(onchain);
  const { batches } = onchain;
  const called = run.submissions.flatMap(({ key, via }) =>
    via === "execute" && executed.has(key) ? [key] : [],
  );
  const position = new Map(called.map((key, i) => [key, i]));
  const byCall = (a: string, b: string) =>
    (position.get(a) ?? Infinity) - (position.get(b) ?? Infinity);
  const labels = (keys: readonly string[]) => keys.map(check.label);

  if (ordering.order === "fifo") {
    const order = batches.flat();
    const first = order.findIndex((key, i) => key !== called[i]);
    check.equal(
      labels(order),
      labels(called),
      `FIFO execution order${first < 0 ? "" : ` (first out of order: ${trail(run, called[first]!)}; executed in its place: ${trail(run, order[first]!)})`}`,
    );
  } else {
    const rank = (key: string) => {
      const name = check.submissions.get(key)?.mutation.name ?? "";
      const builtin = BUILTIN_ORDER.indexOf(name);
      return builtin >= 0
        ? builtin
        : BUILTIN_ORDER.length +
            ordering.batchOrder.indexOf(name as AppMutationName);
    };
    // A batch too large for one settlement continues in the next batches, so
    // a run of calls can span adjacent batches.
    const runs: string[][] = [];
    let run: string[] = [];
    for (const batch of batches) {
      run.push(...batch);
      const start = runs.flat().length;
      const calls = called.slice(start, start + run.length);
      if (toJson([...run].sort(byCall)) === toJson(calls)) {
        runs.push(run);
        run = [];
      }
    }
    check.equal(
      labels([...runs, run].flatMap((run) => [...run].sort(byCall))),
      labels(called),
      "batches are runs of calls",
    );
    for (const [i, run] of runs.entries()) {
      check.equal(
        labels(run),
        labels([...run].sort((a, b) => rank(a) - rank(b) || byCall(a, b))),
        `run ${i} order`,
      );
    }
  }

  // Settlements force-execute enqueues in queue order. Someone else's
  // `forceExecute` comes in whatever order they send it.
  const forcedByOthers = new Set(onchain.forceExecutions);
  const forced = onchain.executed.flatMap(({ queueIndex, inclusion }) =>
    queueIndex === undefined || forcedByOthers.has(inclusion.transactionHash)
      ? []
      : [queueIndex],
  );
  check.equal(forced, [...forced].sort(compareBigInt), "force-execution order");
}

/** The runtime sorts built-in mutations first in a batch. */
const BUILTIN_ORDER = ["CreateAccount", "AddCredential", "RemoveCredential"];

/** The hashes of the blocks reorgs replaced, in lowercase. */
function replacedHashes(run: Run): Set<string> {
  return new Set(
    run.reorgs.flatMap(({ replaced }) =>
      replaced.map((hash) => hash.toLowerCase()),
    ),
  );
}

/** A finalized block is on the canonical chain, and no reorg replaced it. */
function checkFinality(check: Check, run: Run, onchain: Onchain) {
  const replaced = replacedHashes(run);
  for (const { status, number, hash } of run.blockEvents) {
    if (status !== "finalized") continue;
    if (replaced.has(hash.toLowerCase())) {
      check.fail(`block ${number} ${hash}: finalized, but a reorg replaced it`);
    } else if (
      onchain.blockHashes.get(number)?.toLowerCase() !== hash.toLowerCase()
    ) {
      check.fail(`block ${number} ${hash}: finalized, but not canonical`);
    }
  }
}

/**
 * Every enqueue that never executed stays in the queue, where anyone can
 * force-execute it. It must revert, or it would change state outside the
 * runtime.
 */
function checkQueue(
  check: Check,
  run: Run,
  onchain: Onchain,
  { app, chain }: Params,
) {
  return Effect.gen(function* () {
    const executionHash = yield* chain.request({
      method: "eth_call",
      params: [
        {
          to: app.address,
          data: encodeFunctionData({
            abi: TYPEWRITER_ABI,
            functionName: "executionHash",
          }),
        },
        "latest",
      ],
    });
    check.equal(
      executionHash,
      onchain.executionHash,
      "executionHash, folded from the settlements",
    );
    const executed = executedByKey(onchain);
    for (const { label, key, via, transactionHash } of run.submissions) {
      if (via !== "enqueue" || executed.has(key)) continue;
      const queueIndex = onchain.queueIndexes.get(transactionHash!);
      if (queueIndex === undefined) {
        check.fail(`${label}: enqueue is not on the canonical chain`);
        continue;
      }
      const latest = yield* chain.request({
        method: "eth_getBlockByNumber",
        params: ["latest", false],
      });
      // Anvil answers a reverting call with an error.
      const call = yield* Effect.exit(
        chain.request({
          method: "eth_call",
          params: [
            {
              // Sent from the scheduler, whose credential 0 authorizes it
              // without a signature, so only the enqueue can revert.
              from: app.scheduler.address,
              to: app.address,
              data: encodeExecuteCalldata(
                onchain.executionHash,
                BigInt(latest!.timestamp),
                EMPTY_BATCH,
                [queueIndex],
                { credentialID: 0n, signature: "0x" },
              ),
            },
            "latest",
          ],
        }),
      );
      if (Exit.isSuccess(call)) {
        check.fail(
          `${label}: queue index ${queueIndex} never executed, but it can be force-executed`,
        );
      }
    }
  });
}

/**
 * Each submission's events follow from how it ended, and an executed one's
 * report its execution index, inclusion, and queue index as onchain.
 */
function checkMutationEvents(check: Check, run: Run, onchain: Onchain) {
  const executed = executedByKey(onchain);
  const events = eventsByKey(run);
  const replaced = replacedHashes(run);
  for (const key of events.keys()) {
    if (!check.submissions.has(key)) {
      check.fail(`mutation events for a mutation no one submitted: ${key}`);
    }
  }

  const kinds = lifecycles(run);
  const incarnation = incarnationOf(
    run.crashes.map((crash) => crash.mutationEvents),
  );
  const indexes = new Map<string, number[]>();
  for (const [i, event] of run.mutationEvents.entries()) {
    const key = mutationKey(event);
    indexes.set(key, [...(indexes.get(key) ?? []), i]);
  }

  for (const submission of run.submissions) {
    const { label, key, via } = submission;
    const seen = events.get(key) ?? [];
    const at = indexes.get(key) ?? [];
    const onChain = executed.get(key);

    // Each call of `execute` is received, then refused or accepted. A crash
    // can interrupt a call before either.
    const { results } = submission;
    const calls = results.reduce((sum, { calls }) => sum + calls, 0);
    const refusals = results.filter(({ error }) => error !== undefined).length;
    const interrupted = calls - results.length;
    const count = (kind: Lifecycle) =>
      at.filter((i) => kinds[i] === kind).length;
    // An enqueue has no events, whether or not it executes.
    check.equal(
      count("received"),
      via === "enqueue" ? 0 : calls,
      `${label} received events`,
    );
    // A runtime executes again what an earlier one accepted, and that
    // acceptance can take the place of a call's answer, which then counts as
    // a drop.
    if (
      count("refused") + count("dropped") < refusals ||
      count("refused") > refusals + interrupted
    ) {
      check.fail(
        `${label}: ${count("refused")} calls refused, want ${refusals}${interrupted > 0 ? ` to ${refusals + interrupted}` : ""}`,
      );
    }

    // In each runtime, a call is received before it is refused or accepted.
    // A mutation is accepted with no call only when it executes again, and
    // rejected with no call only when that drops it.
    let waiting = 0;
    let accepted = false;
    // A runtime executes again what an earlier one accepted, with no call,
    // and that acceptance can come after a call made again was received: the
    // call's own answer then follows it.
    let executedAgain = false;
    for (const [n, i] of at.entries()) {
      if (n > 0 && incarnation(at[n - 1]!) < incarnation(i)) {
        waiting = 0;
        executedAgain = false;
      }
      const kind = kinds[i]!;
      if (kind === "received") waiting++;
      else if (kind === "accepted" || kind === "refused") {
        if (waiting > 0) {
          waiting--;
          executedAgain ||=
            kind === "accepted" && incarnation(i) > incarnation(at[0]!);
        } else if (executedAgain) {
          executedAgain = false;
        } else if (kind === "refused" || !accepted) {
          check.fail(`${label}: ${kind} before it was received`);
        }
        accepted ||= kind === "accepted";
      } else if (!accepted) {
        // A crash after its row committed loses an acceptance not yet
        // emitted, so the next runtime's inclusion or drop comes first.
        if (
          (submission.held || kind === "dropped") &&
          incarnation(i) > incarnation(at[0]!)
        ) {
          accepted = true;
          continue;
        }
        check.fail(`${label}: ${kind} before it was accepted`);
      }
    }

    // What the runtime did with the mutation once it accepted it. When a
    // settlement reverts in revm, its mutations execute again: each is
    // accepted again, maybe at another index, or dropped. A reorg undoes an
    // inclusion in a block it replaced.
    const life: { kind: Lifecycle; incarnation: number }[] = [];
    for (const i of at) {
      const kind = kinds[i]!;
      const event = run.mutationEvents[i]!;
      if (kind === "received" || kind === "refused") continue;
      if (
        event.status === "included" &&
        replaced.has(event.blockHash.toLowerCase())
      ) {
        continue;
      }
      const last = life.at(-1);
      const crashed = last !== undefined && last.incarnation < incarnation(i);
      // A runtime that reconciled to a final block before the one that
      // included the mutation executes it again, until it sees that block.
      // A final inclusion is always reconciled.
      if (kind === "accepted" && crashed && last.kind === "included") {
        while (life.at(-1)?.kind === "included") life.pop();
      }
      const before = life.at(-1);
      // A crash forgets a mutation whose row had not committed, and the call
      // after it is accepted again.
      if (kind === "accepted" && before?.kind === "accepted") {
        before.incarnation = incarnation(i);
        continue;
      }
      // A drop repeats after a crash. A call made again after a runtime
      // executed the mutation again, and refused, also counts as a drop.
      if (kind === "dropped" && before?.kind === "dropped") continue;
      // The next runtime starts over from the last block it had finalized.
      if (kind === "included" && crashed) {
        while (
          life.at(-1)?.kind === "included" ||
          life.at(-1)?.kind === "finalized"
        ) {
          life.pop();
        }
      }
      life.push({ kind, incarnation: incarnation(i) });
    }
    // A crash forgets an accepted mutation whose row had not committed.
    const lost = life.at(-1);
    if (
      lost?.kind === "accepted" &&
      lost.incarnation < run.crashes.length &&
      !submission.held
    ) {
      life.pop();
    }
    let statuses = life.map(({ kind }) => kind);
    // An acceptance that a crash lost, as above, before a drop or an
    // inclusion.
    const lostAcceptance = () =>
      run.crashes.length > 0 &&
      (statuses[0] === "included" || statuses[0] === "dropped");
    if (lostAcceptance()) statuses = ["accepted", ...statuses];
    // A mutation dropped stays dropped, unless a call after a crash finds it gone and is accepted.
    while (
      statuses[0] === "accepted" &&
      statuses[1] === "dropped" &&
      (statuses.length === 2 || run.crashes.length > 0)
    ) {
      statuses = statuses.slice(2);
    }
    if (lostAcceptance()) statuses = ["accepted", ...statuses];
    check.equal(
      statuses,
      onChain === undefined || via === "enqueue"
        ? []
        : ["accepted", "included", "finalized"],
      `${label} mutation event statuses (${at
        .map((i) => {
          const event = run.mutationEvents[i]!;
          return `${kinds[i]}${event.status === "rejected" ? ` with ${errorName(event.error)}` : ""} in runtime ${incarnation(i)}${"blockNumber" in event ? ` at block ${event.blockNumber}` : ""}`;
        })
        .join(", ")})`,
    );
    check.equal(
      seen.map(({ name, params, authorization }) => ({
        name,
        params,
        authorization,
      })),
      seen.map(() => {
        const { name, params, authorization } = submission.mutation;
        return { name, params, authorization };
      }),
      `${label} mutation events`,
    );
    if (onChain === undefined) continue;

    const lastAccepted = seen.findLast((event) => event.status === "accepted");
    for (const event of seen) {
      if (event.status === "received" || event.status === "rejected") continue;
      if (event.status === "accepted" && event !== lastAccepted) continue;
      // After a restart, a mutation executes again at the index that's free
      // then; its inclusion carries the index it has.
      if (
        event.status === "accepted" &&
        run.crashes.length > 0 &&
        seen.some(({ status }) => status === "finalized")
      ) {
        continue;
      }
      if (
        event.status === "included" &&
        replaced.has(event.blockHash.toLowerCase())
      ) {
        continue;
      }
      if ("executionIndex" in event) {
        check.equal(
          event.executionIndex,
          onChain.executionIndex,
          `${label} ${event.status} event executionIndex`,
        );
      }
      if (event.status === "included" || event.status === "finalized") {
        check.equal(
          {
            blockNumber: event.blockNumber,
            blockHash: event.blockHash,
            blockTimestamp: event.blockTimestamp,
            transactionHash: event.transactionHash,
            transactionIndex: event.transactionIndex,
          },
          onChain.inclusion,
          `${label} ${event.status} event inclusion`,
        );
      }
    }
  }
}

/** Each accepted batch is a batch onchain, and goes on to be included and finalized. */
function checkBatchEvents(
  check: Check,
  run: Run,
  onchain: Onchain,
  ordering: Plan["typewriter"]["ordering"],
) {
  if (ordering.order === "fifo") {
    check.equal(run.batchEvents.length, 0, "batch events with FIFO sequencing");
    return;
  }
  // A mutation dropped from a reverted settlement leaves its batch, and a
  // batch it empties is never included.
  const executed = executedByKey(onchain);
  const dropped = new Set(
    [...droppedKeys(run)].filter((key) => !executed.has(key)),
  );
  const replaced = replacedHashes(run);
  if (run.crashes.length > 0) {
    checkBatchEventsAcrossCrashes(check, run, onchain, dropped, replaced);
    return;
  }
  const accepted = run.batchEvents
    .filter((event) => event.status === "accepted")
    .map(({ id, mutations }) => ({
      id,
      keys: mutations
        .map((mutation) => mutationKey(mutation))
        .filter((key) => !dropped.has(key)),
    }))
    .filter(({ keys }) => keys.length > 0);
  check.equal(
    accepted.map(({ keys }) => keys.map(check.label)),
    onchain.batches.map((batch) => batch.map(check.label)),
    "accepted batches",
  );
  for (const { id } of accepted) {
    check.equal(
      run.batchEvents
        .filter(
          (event) =>
            event.id === id &&
            !(
              event.status === "included" &&
              replaced.has(event.mutations[0]!.blockHash!.toLowerCase())
            ),
        )
        .map((event) => event.status),
      ["accepted", "included", "finalized"],
      `batch ${id} event statuses`,
    );
  }
}

/**
 * A crash forgets the batches whose rows had not committed, and the next
 * runtime numbers its batches from 0 again. So each batch onchain is included
 * and finalized, as the batch of the same mutations, by the last runtime that
 * saw it, and every included batch is a batch onchain.
 */
function checkBatchEventsAcrossCrashes(
  check: Check,
  run: Run,
  onchain: Onchain,
  dropped: Set<string>,
  replaced: Set<string>,
) {
  const incarnation = incarnationOf(
    run.crashes.map((crash) => crash.batchEvents),
  );
  const statuses = new Map<string, { status: string; incarnation: number }[]>();
  for (const [i, event] of run.batchEvents.entries()) {
    if (
      event.status === "included" &&
      replaced.has(event.mutations[0]!.blockHash!.toLowerCase())
    ) {
      continue;
    }
    const keys = event.mutations
      .map((mutation) => mutationKey(mutation))
      .filter((key) => !dropped.has(key))
      .join();
    statuses.set(keys, [
      ...(statuses.get(keys) ?? []),
      { status: event.status, incarnation: incarnation(i) },
    ]);
  }
  const batches = new Set(onchain.batches.map((batch) => batch.join()));
  for (const [keys, seen] of statuses) {
    if (
      !batches.has(keys) &&
      seen.some(({ status }) => status !== "accepted")
    ) {
      check.fail(
        `batch of ${keys.split(",").map(check.label).join(", ")}: ${seen.map(({ status }) => status).join(", ")}, but it is not a batch onchain`,
      );
    }
  }
  for (const batch of onchain.batches) {
    const seen = statuses.get(batch.join()) ?? [];
    const last = seen.at(-1)?.incarnation;
    check.equal(
      seen
        .filter(
          ({ status, incarnation }) =>
            incarnation === last && status !== "accepted",
        )
        .map(({ status }) => status),
      ["included", "finalized"],
      `batch of ${batch.map(check.label).join(", ")} event statuses`,
    );
  }
}

/** Each settlement's block is included, then finalized, with the mutations it executed. */
function checkBlockEvents(check: Check, run: Run, onchain: Onchain) {
  const forced = forceExecuted(onchain);
  const byHash = new Map<string, typeof run.blockEvents>();
  for (const event of run.blockEvents) {
    const hash = event.hash.toLowerCase();
    byHash.set(hash, [...(byHash.get(hash) ?? []), event]);
  }

  // A block holds every settlement that succeeded in it, in transaction order.
  const settledBlocks = new Map<
    string,
    { number: bigint; timestamp: bigint; executionIndexes: bigint[] }
  >();
  for (const settlement of onchain.settlements) {
    if (settlement.reverted) continue;
    const hash = settlement.blockHash.toLowerCase();
    const block = settledBlocks.get(hash) ?? {
      number: settlement.blockNumber,
      timestamp: settlement.blockTimestamp,
      executionIndexes: [],
    };
    // Force-executed enqueues have no events.
    block.executionIndexes.push(
      ...settlement.executionIndexes.filter((index) => !forced.has(index)),
    );
    settledBlocks.set(hash, block);
  }

  const incarnation = incarnationOf(
    run.crashes.map((crash) => crash.blockEvents),
  );
  const indexOf = new Map(run.blockEvents.map((event, i) => [event, i]));
  /** The statuses of `seen` by each runtime that saw the block, in order. */
  // A provider behind a reorg can move the watch back onto the fork that the
  // reorg replaced, so a block can be included and removed more than once
  // before it settles, once a runtime sees the reorg again.
  const settledStatuses = (statuses: string[]) => {
    const settled = [...statuses];
    while (
      settled.length > 2 &&
      settled[0] === "included" &&
      settled[1] === "removed"
    ) {
      settled.splice(0, 2);
    }
    return settled;
  };
  const byIncarnation = (seen: typeof run.blockEvents) => {
    const statuses = new Map<number, string[]>();
    for (const event of seen) {
      const at = incarnation(indexOf.get(event)!);
      statuses.set(at, [...(statuses.get(at) ?? []), event.status]);
    }
    return [...statuses].map(
      ([at, statuses]) => [at, settledStatuses(statuses)] as const,
    );
  };

  for (const [hash, block] of settledBlocks) {
    const seen = byHash.get(hash) ?? [];
    const what = `block ${block.number}`;
    // A runtime that crashes may not finalize it. The next starts over from
    // the last block the one before it had finalized.
    const runtimes = byIncarnation(seen);
    check.equal(
      runtimes
        .flatMap(([at, statuses], i) =>
          i < runtimes.length - 1 &&
          at < run.crashes.length &&
          statuses.join() === "included"
            ? []
            : statuses,
        )
        .slice(-2),
      ["included", "finalized"],
      `${what} event statuses`,
    );
    for (const [, statuses] of runtimes) {
      if (!["included", "included,finalized"].includes(statuses.join())) {
        check.fail(`${what} event statuses: got ${statuses.join(", ")}`);
      }
    }
    for (const event of seen) {
      check.equal(
        {
          number: event.number,
          timestamp: event.timestamp,
          executionIndexes: executionIndexesOf(event),
        },
        block,
        `${what} ${event.status} event`,
      );
    }
  }
  // A block a reorg replaced is included, then removed.
  const replaced = replacedHashes(run);
  for (const [hash, seen] of byHash) {
    if (settledBlocks.has(hash)) continue;
    if (!replaced.has(hash)) {
      check.fail(
        `block ${seen[0]!.number} ${hash}: block events, but it settled nothing`,
      );
      continue;
    }
    // A runtime that crashes may not see the reorg.
    for (const [at, statuses] of byIncarnation(seen)) {
      check.equal(
        at < run.crashes.length && statuses.join() === "included"
          ? ["included", "removed"]
          : statuses,
        ["included", "removed"],
        `replaced block ${seen[0]!.number} event statuses`,
      );
    }
  }
}

/** A row of a mutation table: the shared columns, then one per parameter. */
type MutationRow = { execution_index: bigint; [column: string]: unknown };

/**
 * The mutation tables hold exactly the executed mutations, `storage_slots`
 * holds every slot a settlement wrote at its value onchain, and
 * `typewriter_metadata` describes the deployment.
 */
function checkDatabase(
  check: Check,
  onchain: Onchain,
  { app, chain, db }: Params,
) {
  return Effect.gen(function* () {
    const rows = new Map<bigint, { name: string; row: MutationRow }>();
    for (const name of Object.keys(app.mutations)) {
      const table = app.mutationSchema[
        `${name.toLowerCase()}_mutations`
      ] as PgTable & {
        execution_index: never;
      };
      const found = yield* db
        .run(builder.select().from(table).orderBy(asc(table.execution_index)))
        .pipe(Effect.orDie);
      for (const row of found as MutationRow[]) {
        rows.set(row.execution_index, { name, row });
      }
    }
    check.equal(
      [...rows.keys()].sort(compareBigInt),
      onchain.executed.flatMap(({ executionIndex, queueIndex }) =>
        queueIndex === undefined ? [executionIndex] : [],
      ),
      "mutation table execution indexes",
    );
    for (const { key, executionIndex, inclusion } of onchain.executed) {
      const submission = check.submissions.get(key);
      const entry = rows.get(executionIndex);
      if (submission === undefined || entry === undefined) continue;
      const { name, params, authorization } = submission.mutation;
      check.equal(entry.name, name, `${submission.label} table`);
      const want = {
        execution_index: executionIndex,
        authorization_account_id: authorization.accountID,
        authorization_credential_id: authorization.credentialID,
        authorization_nonce: authorization.nonce,
        authorization_expiration: authorization.expiration,
        authorization_signature: authorization.signature,
        ...abiParametersToValues(app.mutations[name]!.params, params as never),
        block_number: inclusion.blockNumber,
        block_hash: inclusion.blockHash,
        block_timestamp: inclusion.blockTimestamp,
        transaction_hash: inclusion.transactionHash,
        transaction_index: inclusion.transactionIndex,
      };
      check.equal(
        Object.fromEntries(
          Object.keys(want).map((column) => [column, entry.row[column]]),
        ),
        want,
        `${submission.label} row`,
      );
    }

    // Every execution's newest write, and the enqueues' writes.
    const storage = accountStorage(
      (yield* db
        .run(selectStorageSlots(app.typewriterSchema, 1n << 62n))
        .pipe(Effect.orDie)) as { slot: Hex.Hex; value: Hex.Hex }[],
    );
    const stored = new Set(
      Object.keys(storage).map((slot) => slot.toLowerCase()),
    );
    const entries = Object.entries(storage) as [Hex.Hex, Hex.Hex][];
    const onChain = yield* storageValues(
      chain,
      app,
      entries.map(([slot]) => slot),
    );
    for (const [i, [slot, value]] of entries.entries()) {
      check.equal(value, onChain[i], `storage_slots ${slot}`);
    }
    for (const settlement of onchain.settlements) {
      if (settlement.reverted) continue;
      const diff = chain.stateDiff(
        settlement.blockHash,
        settlement.transactionHash,
      );
      if (diff === undefined) {
        check.fail(
          `settlement ${settlement.transactionHash}: no state diff from when block ${settlement.blockNumber} was mined`,
        );
        continue;
      }
      for (const slot of slotsWritten(diff, app)) {
        if (!stored.has(slot)) {
          check.fail(
            `storage_slots: missing ${slot}, which settlement ${settlement.transactionHash} wrote`,
          );
        }
      }
    }

    const metadata = yield* db
      .run(builder.select().from(app.typewriterSchema.typewriterMetadata))
      .pipe(Effect.orDie);
    check.equal(
      metadata,
      [
        {
          schema_version: TYPEWRITER_SCHEMA_VERSION,
          address: app.address,
          chain_id: app.chainId,
          creation_code_hash: creationCodeHash(app.bytecode),
        },
      ],
      "typewriter_metadata",
    );
  });
}

/** Anvil reads at most this many slots in one `eth_getStorageValues`. */
const STORAGE_VALUES_LIMIT = 1024;

/** The values of `slots` of the app on Anvil, in as few requests as Anvil allows. */
function storageValues(
  chain: Chain,
  app: DeployedTypewriterApp,
  slots: readonly Hex.Hex[],
) {
  return Effect.gen(function* () {
    const address = app.address.toLowerCase();
    const values: Hex.Hex[] = [];
    for (let i = 0; i < slots.length; i += STORAGE_VALUES_LIMIT) {
      // `PublicRpcSchema` does not include `eth_getStorageValues`. Anvil takes
      // only full 32-byte slots, and answers by lowercase address.
      const chunk = (yield* chain.request({
        method: "eth_getStorageValues",
        params: [
          {
            [address]: slots
              .slice(i, i + STORAGE_VALUES_LIMIT)
              .map((slot) => Hex.padLeft(slot, 32)),
          },
          "latest",
        ],
      } as unknown as RpcRequest)) as unknown as Record<string, Hex.Hex[]>;
      values.push(...chunk[address]!);
    }
    return values;
  });
}

/** The slots of the app that a transaction with `diff` changed. */
function slotsWritten(diff: StateDiff, app: DeployedTypewriterApp) {
  const address = app.address.toLowerCase();
  return [
    ...new Set(
      [diff.pre, diff.post].flatMap((accounts) =>
        Object.keys(accounts[address]?.storage ?? {}).map((slot) =>
          slot.toLowerCase(),
        ),
      ),
    ),
  ];
}

/** `state` and `accounts` of the runtime match the same views over Anvil storage. */
function checkRuntimeState(
  check: Check,
  onchain: Onchain,
  { app, chain, db, typewriter }: Params,
) {
  return Effect.gen(function* () {
    const preimages = (yield* db
      .run(selectKeccakPreimages(app.typewriterSchema))
      .pipe(Effect.orDie)).map((row) => row.preimage);
    const chainStorage = createStorageView(
      app.storageLayout,
      (slots) => Effect.runPromise(storageValues(chain, app, slots)),
      new Set(preimages),
    );
    const [runtimeViews, chainViews] = yield* Effect.promise(() =>
      Promise.all([
        snapshot(typewriter.state, typewriter.accounts),
        // biome-ignore lint/complexity/useLiteralKeys: generic storage layouts expose root variables through an index signature.
        snapshot(chainStorage["state"], chainStorage["accounts"]),
      ]),
    );
    check.equal(runtimeViews.state, chainViews.state, "typewriter.state");
    check.equal(
      runtimeViews.accounts,
      chainViews.accounts,
      "typewriter.accounts",
    );
    check.equal(
      // biome-ignore lint/complexity/useLiteralKeys: generic storage layouts expose root variables through an index signature.
      yield* Effect.promise(async () => chainStorage["executionHash"]),
      onchain.executionHash,
      "executionHash on Anvil",
    );
  });
}

/**
 * What a call made again after a crash can get: the time the runtime was
 * down brought its expiration within the margin, or past it.
 */
const LATE_ERRORS = [
  "MutationExpiresTooSoonError",
  "AuthorizationExpired",
  "CredentialExpired",
];

/** The execution indexes of the force-executed enqueues. */
function forceExecuted(onchain: Onchain): Set<bigint> {
  return new Set(
    onchain.executed.flatMap(({ executionIndex, queueIndex }) =>
      queueIndex === undefined ? [] : [executionIndex],
    ),
  );
}

function executedByKey(onchain: Onchain): Map<string, Executed> {
  return new Map(onchain.executed.map((executed) => [executed.key, executed]));
}

/**
 * The keys of the mutations accepted, then rejected as expired when they
 * executed again after a settlement reverted.
 */
function droppedKeys(run: Run): Set<string> {
  const kinds = lifecycles(run);
  return new Set(
    run.mutationEvents.flatMap((event, i) =>
      kinds[i] === "dropped" ? [mutationKey(event)] : [],
    ),
  );
}

/** A submission's label and mutation events, each with its runtime, for failure messages. */
function trail(run: Run, key: string): string {
  const kinds = lifecycles(run);
  const incarnation = incarnationOf(
    run.crashes.map((crash) => crash.mutationEvents),
  );
  const events = run.mutationEvents.flatMap((event, i) =>
    mutationKey(event) === key
      ? [
          `${kinds[i]}${event.status === "rejected" ? ` with ${errorName(event.error)}` : ""} in runtime ${incarnation(i)}${"blockNumber" in event ? ` at block ${event.blockNumber}` : ""}`,
        ]
      : [],
  );
  const label =
    run.submissions.find((submission) => submission.key === key)?.label ?? key;
  return `${label}: ${events.join(", ")}`;
}

/** Which runtime emitted event `i`, given the count of events at each crash. */
function incarnationOf(crashes: number[]) {
  return (i: number) => crashes.filter((at) => at <= i).length;
}

function eventsByKey(
  run: Run,
): Map<string, MutationEvent<AssessmentMutations>[]> {
  const events = new Map<string, MutationEvent<AssessmentMutations>[]>();
  for (const event of run.mutationEvents) {
    const key = mutationKey(event);
    events.set(key, [...(events.get(key) ?? []), event]);
  }
  return events;
}

function executionIndexesOf(
  event: BlockEvent<"fifo" | "batch", AssessmentMutations>,
) {
  if (event.status === "removed") return [];
  const mutations =
    "mutations" in event
      ? event.mutations
      : event.batches.flatMap((batch) => batch.mutations);
  return mutations.map((mutation) => mutation.executionIndex);
}

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `state` and `accounts` of a storage view, as plain values. */
type Views = {
  state: { accumulator: Hex.Hex; slots: Record<string, Hex.Hex> };
  accounts: Record<
    string,
    {
      nonces: Record<string, bigint>;
      credentials: {
        expiration: number;
        keyType: number;
        permissions: bigint;
        publicKey: Hex.Hex;
      }[];
      rootCredentials: bigint;
    }
  >;
};

/**
 * Reads `state` and `accounts` of a storage view into plain values. Mapping
 * keys come from the view's preimages. Leaves may be promises.
 */
async function snapshot<isAsync extends boolean>(
  state: StorageView<AssessmentStorage, isAsync>["state"],
  accounts: StorageView<AssessmentStorage, isAsync>["accounts"],
): Promise<Views> {
  const slots: Record<string, Hex.Hex> = {};
  for (const [key, value] of Object.entries(state.slots)) {
    slots[key] = await value;
  }

  const result: Views["accounts"] = {};
  for (const [accountID, account] of Object.entries(accounts)) {
    const nonces: Record<string, bigint> = {};
    for (const [lane, nonce] of Object.entries(account.nonces)) {
      nonces[lane] = await nonce;
    }
    const credentials: Views["accounts"][string]["credentials"] = [];
    const length = await account.credentials.length;
    for (let i = 0; i < length; i++) {
      const credential = account.credentials[i]!;
      credentials.push({
        expiration: Number(await credential.expiration),
        keyType: Number(await credential.keyType),
        permissions: await credential.permissions,
        publicKey: await credential.publicKey,
      });
    }
    result[accountID] = {
      nonces,
      credentials,
      rootCredentials: await account.rootCredentials,
    };
  }

  return {
    state: { accumulator: await state.accumulator, slots },
    accounts: result,
  };
}

const isHex = (value: string) => /^0x[0-9a-fA-F]*$/.test(value);

/**
 * JSON with sorted keys and lowercase hex, so two reads of the same data
 * compare equal.
 */
const toJson = (value: unknown) =>
  JSON.stringify(value, (_, value) => {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "string" && isHex(value)) return value.toLowerCase();
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, entry]): [string, unknown] => [
          isHex(key) ? key.toLowerCase() : key,
          entry,
        ])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
