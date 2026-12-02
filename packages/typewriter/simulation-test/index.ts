import { dlopen, FFIType, ptr } from "bun:ffi";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { SQL } from "bun";
import { eq, getTableColumns, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Logger,
  Option,
  Queue,
  Random,
  Scope,
} from "effect";
import { AbiFunction, Hash, Hex } from "ox";
import { decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KeyType } from "../src/client";
import {
  createTypewriterApp,
  deployedApp,
  type TypewriterManifest,
} from "../src/config";
import { Database, makeDbClient } from "../src/db";
import { builder, makePostgresTransport } from "../src/db-transport";
import { logger, loggerLayer } from "../src/logger";
import { layerRpc } from "../src/rpc";
import type { RpcRequest } from "../src/rpc-transport";
import { loadSolidityApp } from "../src/sol-build";
import { createTypewriterEffect } from "../src/typewriter";
import { EXPIRATION_MARGIN, TYPEWRITER_ABI } from "../src/typewriter-constants";
import type {
  CreateTypewriterError,
  ExecuteError,
  ProgramError,
} from "../src/typewriter-errors";
import {
  createAccount,
  deploy,
  enqueueCalldata,
  executeInput,
  expect,
  type Mutation,
  makeSigner,
  makeSteps,
  sign,
  stepLabel,
  withExpiration,
} from "./assessment";
import {
  ASSESSMENT_ENTRYPOINT,
  type AssessmentMutations,
  type AssessmentStorage,
  STORAGE_LAYOUT,
} from "./assessment-constants";
import { type Chain, makeChain } from "./chain";
import { makeSimClock } from "./clock";
import { FORCE_INCLUSION_DELAY_S, makePlan, type Plan } from "./plan";
import { Rng } from "./random";
import {
  deepFreeze,
  errorName,
  lifecycles,
  makeLifecycles,
  makeRun,
  mutationKey,
  type Run,
  type Submission,
} from "./run";
import { makeSimScheduler } from "./scheduler";
import { makeSimDbTransport } from "./sim-db";
import { makeSimTransport } from "./sim-rpc";
import { validate } from "./validate";

/**
 * Usage: `SEED=<seed> bun simulation-test/index.ts [--plan <file>] [--print-plan]`
 *
 * Without `--plan`, the plan is generated from the seed. With `--plan`, the
 * seed, if set, replaces the plan's.
 */
const args = process.argv.slice(2);
const planFile = args.includes("--plan")
  ? args[args.indexOf("--plan") + 1]
  : undefined;
const { SEED } = process.env;

// `SEED` with a plan file reseeds the run's draws, such as each request's
// latency and when crashes come, so one scenario runs many ways.
const plan: Plan =
  planFile === undefined
    ? makePlan(SEED || Hex.random(32))
    : {
        ...((await Bun.file(planFile).json()) as Plan),
        ...(SEED ? { seed: SEED } : {}),
      };

if (args.includes("--print-plan")) console.log(JSON.stringify(plan, null, 2));

// biome-ignore lint/complexity/useLiteralKeys: `process.env` has an index signature.
const DATABASE_URL = process.env["DATABASE_URL"];
if (DATABASE_URL === undefined || DATABASE_URL === "") {
  console.error(
    "usage: DATABASE_URL=<postgres url> bun simulation-test/index.ts",
  );
  process.exit(1);
}

/**
 * The bytes allocated with glibc's `malloc` and not yet freed, on Linux.
 * Elsewhere the run doesn't measure the native heap.
 */
const nativeInUse = (() => {
  if (process.platform !== "linux") return undefined;
  const { symbols } = dlopen("libc.so.6", {
    mallinfo2: { args: [FFIType.ptr], returns: FFIType.void },
  });
  return () => {
    const info = new BigUint64Array(10);
    symbols.mallinfo2(ptr(info));
    // `hblkhd` and `uordblks`: mmapped and allocated chunks.
    return Number(info[4]! + info[7]!);
  };
})();

/**
 * The bytes in use after a full GC: on the JS heap, and on the native heap,
 * where revm keeps its state and journals (0 off Linux). Nothing else in the
 * process allocates on the native heap.
 */
function memoryInUse() {
  Bun.gc(true);
  return {
    heap: process.memoryUsage().heapUsed,
    native: nativeInUse?.() ?? 0,
  };
}

/** The first Anvil account. */
const SCHEDULER = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

/** Sends `enqueue` transactions. The second Anvil account, so its nonces never meet the runtime's. */
const CLIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

/**
 * The gas limit of an `enqueue` transaction, about three times what one uses.
 * Monad's storage gas depends on state that can change between the estimate
 * and the block, so an estimated limit can run out.
 */
const ENQUEUE_GAS = Hex.fromNumber(1_000_000);
const FORCE_EXECUTE = AbiFunction.fromAbi(TYPEWRITER_ABI, "forceExecute");

/**
 * A database of its own for the run. It is dropped when the run passes, and
 * kept for inspection when it fails or is interrupted.
 */
const makeDatabase = (seed: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const name = `typewriter_sim_${process.pid}_${Date.now()}`;
      const admin = new SQL({ url: DATABASE_URL, max: 1 });
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      // The run never survives a Postgres crash, so commits need not wait for
      // the WAL flush.
      await admin.unsafe(
        `ALTER DATABASE "${name}" SET synchronous_commit = off`,
      );
      await admin.close();
      const url = new URL(DATABASE_URL);
      url.pathname = `/${name}`;
      return { name, url: url.toString() };
    }),
    ({ name, url }, exit) =>
      Exit.isSuccess(exit)
        ? Effect.promise(async () => {
            const start = performance.now();
            const admin = new SQL({ url: DATABASE_URL, max: 1 });
            await admin.unsafe(
              `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
            );
            await admin.close();
            return Math.round(performance.now() - start);
          }).pipe(
            Effect.flatMap((duration) =>
              Effect.logInfo("Dropped simulation database").pipe(
                Effect.annotateLogs({ database: name, duration }),
              ),
            ),
          )
        : Effect.logInfo("Kept simulation database").pipe(
            Effect.annotateLogs({
              database: name,
              seed,
              psql: `psql ${url}`,
              drop: `DROP DATABASE "${name}" WITH (FORCE)`,
            }),
          ),
  );

const simulate = Effect.fnUntraced(function* (plan: Plan) {
  const simStart = performance.now();
  yield* Effect.logInfo("Started simulation").pipe(
    Effect.annotateLogs({
      seed: plan.seed,
      config: plan,
      duration: Math.round(performance.now() - simStart),
    }),
  );
  const deployStart = performance.now();
  const chain = yield* makeChain(plan, new Rng(plan.seed, "reorgs"));
  const address = yield* deploy({ plan, chain, deployer: SCHEDULER.address });
  const chainId = Number(yield* chain.request({ method: "eth_chainId" }));
  yield* Effect.logInfo("Deployed simulation contract").pipe(
    Effect.annotateLogs({
      address,
      chain_id: chainId,
      duration: Math.round(performance.now() - deployStart),
    }),
  );
  const databaseStart = performance.now();
  const database = yield* makeDatabase(plan.seed);
  yield* Effect.logInfo("Created simulation database").pipe(
    Effect.annotateLogs({
      database: database.name,
      duration: Math.round(performance.now() - databaseStart),
    }),
  );
  const worldStart = performance.now();
  const solidityApp = yield* Effect.promise(() =>
    loadSolidityApp(ASSESSMENT_ENTRYPOINT),
  );
  // The simulation deploys to its own chain, which mines only once the world
  // runs, so `createTypewriterEffect` resumes that deployment through its
  // internal parameter rather than deploying on the run's empty database.
  const app = deployedApp(
    createTypewriterApp({
      ...solidityApp,
      config: {
        root: SCHEDULER.address,
        scheduler: SCHEDULER,
        chainId,
        // Anvil's chain has no Monad hardfork schedule.
        hardfork: "MonadTen",
        rpcUrl: plan.transports.map((_, index) => `sim-${index}`) as [
          string,
          ...string[],
        ],
        deployment: "typewriter_simulation",
        database: { url: database.url },
        blockPollingIntervalMs: plan.typewriter.blockPollingIntervalMs,
        sequencing: plan.typewriter.ordering,
      },
    }),
    address,
  );
  const manifest = app.manifest as TypewriterManifest<AssessmentMutations>;
  // One connection runs the statements in the order `io` starts them, so
  // Postgres sees no race that depends on wall-clock time.
  const transport = yield* makePostgresTransport({
    url: database.url,
    maxConnections: 1,
  });
  const db = makeDbClient(transport);

  const signers = plan.generator.accounts.map((keyType, i) =>
    makeSigner(plan, `account:${i}`, KeyType[keyType]),
  );
  const steps = makeSteps(plan, signers, new Rng(plan.seed, "generator"));

  // The simulation: a seeded scheduler, and a clock that moves when no fiber
  // can run, or when the scheduler jumps it. Anvil and Postgres run outside
  // it, through `io`.
  const startMs = plan.chain.genesisTimestamp * 1000;
  const jumpRandom = new Rng(plan.seed, "jumps");
  // A pause is rare, so at most one per `PAUSE_SPACING_MS` of virtual time.
  const PAUSE_SPACING_MS = 600_000;
  let pausedAt = -Infinity;
  const scheduler = makeSimScheduler(
    new Rng(plan.seed, "scheduler"),
    plan.scheduler.jumpRate,
    () => {
      const now = clock.currentTimeMillisUnsafe();
      const jumpMs = jumpRandom.weighted(plan.scheduler.jumpsMs);
      if (jumpMs > 0 && now - pausedAt < PAUSE_SPACING_MS) return;
      const at = Math.max(clock.nextWakeup() ?? now, now + jumpMs);
      if (at <= now) return;
      // A jump is a pause, not time the runtime had to make progress in.
      if (jumpMs > 0) {
        pausedAt = now;
        progressedAt += at - now;
      }
      clock.advanceTo(at);
    },
    plan.scheduler.ioRate,
    plan.scheduler.maxOpsBeforeYield,
  );
  const clock = makeSimClock(startMs, scheduler.schedule);
  const simChain: Chain = {
    request: (request) => scheduler.io(chain.request(request)),
    read: (request, asOfMs, node) =>
      scheduler.io(chain.read(request, asOfMs, node)),
    stateDiff: chain.stateDiff,
    clearedAt: (address, slot) => scheduler.io(chain.clearedAt(address, slot)),
    mine: (atMs) => scheduler.io(chain.mine(atMs)),
    reorg: (depth, added, atMs) =>
      scheduler.io(chain.reorg(depth, added, atMs)),
  };
  const chainRandom = new Rng(plan.seed, "chain");
  const feeRandom = new Rng(plan.seed, "fees");
  /** Blocks left in the current base fee surge. */
  let surgeBlocks = 0;
  // What a crash waits for, so that it comes while the runtime has yet to
  // learn that a transaction it sent, or wrote, is there, or before it can
  // settle an enqueue, which a long downtime leaves for the client to
  // force-execute.
  const crashPoints: Record<
    "sent" | "applied" | "enqueued",
    (() => void) | undefined
  > = {
    sent: undefined,
    applied: undefined,
    enqueued: undefined,
  };
  const transports = plan.transports.map((_, index) =>
    makeSimTransport({
      plan,
      chain: simChain,
      index,
      onSent: () => crashPoints.sent?.(),
      // In the world's scope, which outlives each runtime.
      relay: (pass) => Effect.asVoid(Effect.forkIn(pass, scope)),
    }),
  ) as [
    ReturnType<typeof makeSimTransport>,
    ...ReturnType<typeof makeSimTransport>[],
  ];

  // What the run recorded, for `validate`.
  const run = makeRun();
  const lifecycle = makeLifecycles();
  // Of each mutation: whether it is final, and the events at which the
  // runtime last accepted and last dropped it.
  const progress = new Map<
    string,
    { finalized: boolean; acceptedAt: number; droppedAt: number }
  >();
  const submissionByKey = new Map<string, Submission>();
  // The submissions through `execute` that have not ended. One ends when
  // each `execute` returned, and, if the runtime accepted it, it is final or
  // dropped. The run drains when the client has submitted every step and
  // none is left.
  const open = new Set<Submission>();
  let submitted = false;
  const ended = (submission: Submission) => {
    const { key, results, resubmitted } = submission;
    if (results[0] === undefined) return false;
    if (resubmitted && results[1] === undefined) return false;
    if (!submission.held) return true;
    const { finalized, acceptedAt, droppedAt } = progress.get(key)!;
    return finalized || droppedAt > acceptedAt;
  };
  // The enqueues the run still waits on to land, or to execute.
  const pendingEnqueues = new Set<string>();
  // The virtual time of the last mutation event, or force-executed enqueue.
  let progressedAt = startMs;
  // Memory in use before the runtime is created, and right after.
  let beforeRuntime = { heap: 0, native: 0 };
  let startedRuntime = beforeRuntime;

  // The world's scope outlives its fiber, so `validate` can read the runtime's
  // views after the run. The runtime's fibers run on the simulated scheduler,
  // so it runs their interruption.
  const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Effect.promise(() => {
      Effect.runFork(Scope.close(scope, Exit.void), { scheduler });
      return scheduler.runUntilIdle();
    }),
  );
  const world = Effect.gen(function* () {
    // A failure of any fiber in the set fails the run.
    const fibers = yield* FiberSet.make<
      void,
      ProgramError | CreateTypewriterError
    >();
    // Reads started by event listeners, which the drain waits for.
    const listenerChecks = yield* FiberSet.make<void, never>();
    const runListenerCheck = yield* FiberSet.runtime(listenerChecks)<never>();
    yield* FiberSet.run(fibers, FiberSet.join(listenerChecks));

    const worldScope = yield* Scope.Scope;
    const createTypewriter = createTypewriterEffect<
      AssessmentStorage,
      AssessmentMutations,
      "fifo" | "batch"
    >(app, app.address);
    /** The runtime. A crash replaces it. */
    let typewriter: Effect.Success<typeof createTypewriter>;
    /** Crashes the runtime: its fibers stop where they are, and nothing it holds in memory survives. */
    let stop: Effect.Effect<void> = Effect.void;

    /**
     * Records the chain's latest block right after the runtime rejected a
     * mutation as expired. The authorization must have expired by then, or
     * expire within `margin` seconds of it.
     */
    const checkExpiry = (key: string, expiration: number, margin: number) =>
      Effect.gen(function* () {
        const latest = yield* simChain.request({
          method: "eth_getBlockByNumber",
          params: ["latest", false],
        });
        run.expiryChecks.push({
          key,
          expiration,
          margin,
          latestTimestamp: Number(latest!.timestamp),
        });
      });

    const drained = yield* Deferred.make<void>();
    /** Records that `submission` ended, or has yet to. */
    const settle = (submission: Submission | undefined) => {
      if (submission === undefined || submission.via !== "execute") return;
      if (ended(submission)) open.delete(submission);
      else open.add(submission);
      if (submitted && open.size === 0) {
        Deferred.doneUnsafe(drained, Effect.void);
      }
    };
    const onMutation = (event: Run["mutationEvents"][number]) => {
      // A listener can look up the signup as soon as it sees acceptance.
      if (event.status === "accepted" && event.name === "CreateAccount") {
        const table = typewriter.schema.createaccount_mutations;
        runListenerCheck(
          Effect.gen(function* () {
            const [row] = yield* scheduler
              .io(
                db.run(
                  builder
                    .select({ account: table.authorization_account_id })
                    .from(table)
                    .where(eq(table.execution_index, event.executionIndex)),
                ),
              )
              .pipe(Effect.orDie);
            if (row?.account !== event.authorization.accountID) {
              return yield* Effect.die(
                `CreateAccount ${event.executionIndex} emitted before its row was visible`,
              );
            }
          }),
        );
      }
      const at = run.mutationEvents.push(event) - 1;
      progressedAt = Math.max(progressedAt, clock.currentTimeMillisUnsafe());
      const key = mutationKey(event);
      const kind = lifecycle.of(event);
      const state = progress.get(key) ?? {
        finalized: false,
        acceptedAt: -1,
        droppedAt: -1,
      };
      progress.set(key, state);
      if (kind === "accepted") state.acceptedAt = at;
      if (kind === "dropped") state.droppedAt = at;
      if (kind === "finalized") state.finalized = true;
      const margin =
        event.status !== "rejected"
          ? undefined
          : errorName(event.error) === "AuthorizationExpired"
            ? 0
            : errorName(event.error) === "MutationExpiresTooSoonError"
              ? EXPIRATION_MARGIN
              : undefined;
      if (margin !== undefined) {
        runListenerCheck(
          checkExpiry(
            mutationKey(event),
            // The authorization's, or the credential's.
            event.status === "rejected" &&
              event.error._tag === "MutationExpiresTooSoonError"
              ? event.error.expiration
              : event.authorization.expiration,
            margin,
          ),
        );
      }
      settle(submissionByKey.get(key));
    };

    /** Starts a runtime on the database and the chain as they are. */
    const start = Effect.gen(function* () {
      const scope = yield* Scope.fork(worldScope);
      const started = yield* createTypewriter.pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      yield* started.on("mutation", onMutation);
      yield* started.on("batch", (event) => {
        run.batchEvents.push(event);
      });
      yield* started.on("block", (event) => {
        run.blockEvents.push(event);
      });
      // A listener may change its event, so each must get its own copy.
      yield* started.on("mutation", scribble);
      yield* started.on("batch", scribble);
      yield* started.on("block", scribble);
      // The runtime stops when the chain went another way than revm, for a
      // new one to start from the chain, as a supervisor would start it.
      const program = yield* FiberSet.run(
        fibers,
        started.program.pipe(
          Effect.catchTag("RestartRequiredError", (error) =>
            Effect.logInfo("Restarting simulation runtime", error).pipe(
              Effect.andThen(
                Queue.offer(driver, {
                  crash: true,
                  restart: true,
                  done: Deferred.makeUnsafe<void>(),
                }),
              ),
            ),
          ),
        ),
      );
      typewriter = started;
      stop = Fiber.interrupt(program).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
      );
    });
    beforeRuntime = memoryInUse();
    yield* start;
    startedRuntime = memoryInUse();
    yield* FiberSet.run(
      fibers,
      Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(plan.chain.blockTimeMs));
        const atMs = yield* Clock.currentTimeMillis;
        const timestamp = Math.floor(atMs / 1000);
        if (!chainRandom.bool(plan.chain.reorgRate)) {
          if (surgeBlocks === 0 && feeRandom.bool(plan.chain.feeSurgeRate)) {
            surgeBlocks = feeRandom.weighted(plan.chain.feeSurges);
          }
          if (surgeBlocks > 0) {
            surgeBlocks--;
            const latest = yield* simChain.request({
              method: "eth_getBlockByNumber",
              params: ["latest", false],
            });
            // EIP-1559's largest rise in one block, as if each block were full.
            const baseFee = BigInt(latest!.baseFeePerGas!);
            yield* simChain.request({
              method: "anvil_setNextBlockBaseFeePerGas",
              params: [Hex.fromNumber(baseFee + baseFee / 8n + 1n)],
            } as unknown as RpcRequest);
          }
          yield* simChain.mine(atMs);
          return;
        }
        // A reorg of at most `finalizedBlockDepth` replaces no finalized block.
        // The new chain can be shorter or longer than the one it replaces.
        const depth = chainRandom.int(1, plan.chain.finalizedBlockDepth);
        const added = chainRandom.int(1, plan.chain.finalizedBlockDepth + 1);
        const { replaced, dropped } = yield* simChain.reorg(depth, added, atMs);
        if (replaced.length === 0) return;
        run.reorgs.push({ replaced, timestamp });
        yield* Effect.logInfo("Reorged simulation chain").pipe(
          Effect.annotateLogs({
            depth: replaced.length,
            added,
            dropped,
            timestamp,
          }),
        );
      }).pipe(Effect.forever),
    );

    /** One `execute` of the client, which it calls again when a crash interrupts it. */
    type Call = {
      mutation: Mutation;
      calls: number;
      /** What the latest call returned, and the call after it if a crash interrupted it. */
      placed: Deferred.Deferred<Placed>;
    };
    type Placed = {
      fiber: Fiber.Fiber<Exit.Exit<void, ExecuteError>>;
      next: Deferred.Deferred<Placed>;
    };
    // One fiber makes every call and every crash, in the order of this queue,
    // so the runtime sees calls in submission order, and after a crash the
    // interrupted calls again before any new one.
    const driver = yield* Queue.unbounded<
      | Call
      | { crash: boolean; restart?: boolean; done: Deferred.Deferred<void> }
    >();
    /** The calls that have not returned, in call order. */
    const calling = new Set<Call>();

    /**
     * Calls `execute` on the runtime. It runs here, not on the scheduler,
     * until it first waits.
     */
    const place = (call: Call, placed: Deferred.Deferred<Placed>) =>
      Effect.gen(function* () {
        // The client may reuse what it sent, so the runtime must copy it.
        const input = executeInput(structuredClone(call.mutation));
        const fiber = yield* Effect.forkIn(
          Effect.exit(typewriter.execute(input as never)),
          worldScope,
          { startImmediately: true },
        );
        scribble(input);
        call.calls++;
        const next = yield* Deferred.make<Placed>();
        call.placed = next;
        yield* Deferred.succeed(placed, { fiber, next });
      });

    const crashRandom = new Rng(plan.seed, "crashes");
    /** Stops the runtime and starts another, after a drawn downtime unless it asked to restart. */
    const crash = (restart: boolean) =>
      Effect.gen(function* () {
        const downMs = restart
          ? 0
          : crashRandom.weighted(plan.typewriter.downtimesMs);
        yield* stop;
        lifecycle.crash();
        run.crashes.push({
          mutationEvents: run.mutationEvents.length,
          batchEvents: run.batchEvents.length,
          blockEvents: run.blockEvents.length,
        });
        yield* Effect.logInfo(
          restart
            ? "Restarted simulation runtime"
            : "Crashed simulation runtime",
        ).pipe(Effect.annotateLogs({ down_ms: downMs, calls: calling.size }));
        // Down is not time the runtime had to make progress in.
        progressedAt += downMs;
        yield* Effect.sleep(Duration.millis(downMs));
        yield* start;
        for (const call of [...calling]) yield* place(call, call.placed);
      });

    yield* FiberSet.run(
      fibers,
      Effect.gen(function* () {
        const next = yield* Queue.take(driver);
        if ("mutation" in next) {
          calling.add(next);
          yield* place(next, next.placed);
        } else {
          if (next.crash) yield* crash(next.restart === true);
          yield* Deferred.succeed(next.done, undefined);
        }
      }).pipe(Effect.forever),
    );
    /** Waits for the driver to reach this point of its queue, after crashing the runtime if `crash`. */
    const drive = (crash: boolean) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Queue.offer(driver, { crash, done });
        yield* Deferred.await(done);
      });
    yield* FiberSet.run(
      fibers,
      Effect.gen(function* () {
        for (let i = 0; i < plan.typewriter.crashes; i++) {
          // From when the runtime is up again.
          yield* Effect.sleep(
            Duration.millis(
              -Math.log(1 - crashRandom.next()) *
                plan.typewriter.crashIntervalMs,
            ),
          );
          // Then at once, or when the chain next has a settlement the
          // runtime sent, the database a transaction it wrote, or the chain
          // an enqueue the client sent.
          const point = crashRandom.pick([
            undefined,
            "sent",
            "applied",
            "enqueued",
          ] as const);
          if (point !== undefined) {
            const reached = yield* Deferred.make<void>();
            crashPoints[point] = () => {
              crashPoints[point] = undefined;
              Deferred.doneUnsafe(reached, Effect.void);
            };
            yield* Deferred.await(reached);
          }
          // Once the run drains, the last runtime stays up for validation.
          if (yield* Deferred.isDone(drained)) return;
          yield* drive(true);
        }
      }),
    );

    /** Calls `execute` of `mutation`. Returns what it returned once no crash interrupted it. */
    const call = (mutation: Mutation) =>
      Effect.gen(function* () {
        const call: Call = {
          mutation,
          calls: 0,
          placed: yield* Deferred.make<Placed>(),
        };
        let { placed } = call;
        yield* Queue.offer(driver, call);
        return Effect.gen(function* () {
          while (true) {
            const { fiber, next } = yield* Deferred.await(placed);
            const result = resultOf(yield* Fiber.join(fiber));
            if (result.error !== "TypewriterStoppedError") {
              calling.delete(call);
              return { ...result, calls: call.calls };
            }
            placed = next;
          }
        });
      });

    /** Whether the mutation of `submission` has a row in its table. */
    const hasRow = ({ mutation }: Submission) => {
      const table = app.mutationSchema[
        `${mutation.name.toLowerCase()}_mutations`
      ] as PgTable;
      const { authorization_account_id, authorization_nonce } =
        getTableColumns(table);
      const { accountID, nonce } = mutation.authorization;
      return scheduler
        .io(
          db.run(
            builder.execute<{ found: number }>(
              sql`SELECT 1 AS found FROM ${table} WHERE ${authorization_account_id} = ${accountID} AND ${authorization_nonce} = ${nonce.toString()}`,
            ),
          ),
        )
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows.length > 0),
        );
    };

    /**
     * Executes `submission`, and again at once if it is resubmitted, and
     * records what each returned.
     */
    const execute = (submission: Submission) =>
      Effect.gen(function* () {
        const first = yield* call(submission.mutation);
        const second = submission.resubmitted
          ? yield* call(submission.mutation)
          : undefined;
        const result = yield* first;
        // A crash loses what `execute` would have returned, so the client
        // looks for the mutation's row, as an app's client would.
        submission.held =
          result.error === undefined ||
          (result.calls > 1 && (yield* hasRow(submission)));
        submission.results[0] = result;
        if (second !== undefined) submission.results[1] = yield* second;
        settle(submission);
      });

    /** Sends `calldata` to `enqueue` from the client. Returns the transaction. */
    const enqueue = (calldata: Hex.Hex) =>
      simChain
        .request({
          method: "eth_sendTransaction",
          params: [
            { from: CLIENT, to: app.address, data: calldata, gas: ENQUEUE_GAS },
          ],
        })
        .pipe(Effect.tap(() => Effect.sync(() => crashPoints.enqueued?.())));

    /** Sends `forceExecute` of `queueIndex` from the client. Returns the transaction. */
    const forceExecute = (queueIndex: bigint) =>
      simChain.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: CLIENT,
            to: app.address,
            data: AbiFunction.encodeData(FORCE_EXECUTE, [queueIndex]),
            gas: ENQUEUE_GAS,
          },
        ],
      });

    /**
     * Waits for the `enqueue` of `submission` to land, which it always does,
     * and sends it again when a reorg drops it. Then, if it should execute,
     * waits for a settlement to force-execute it, or for its authorization to
     * expire first: the runtime gives an enqueue no events.
     */
    const awaitEnqueue = (submission: Submission, calldata: Hex.Hex) =>
      Effect.gen(function* () {
        const { label, expected, mutation } = submission;
        const { expiration } = mutation.authorization;
        let settledAt: bigint | undefined;
        /** The client's `forceExecute` of it, once the delay passed. */
        let forcedBy: Hex.Hex | undefined;
        // A reorg can drop or move the enqueue and its settlement, so each
        // poll reads both again.
        while (true) {
          yield* Effect.sleep(Duration.millis(plan.chain.blockTimeMs));
          // Read before the receipt, so a reorg between them cannot make an orphaned receipt look final.
          const latest = (yield* simChain.request({
            method: "eth_getBlockByNumber",
            params: ["latest", false],
          }))!;
          const receipt = yield* simChain.request({
            method: "eth_getTransactionReceipt",
            params: [submission.transactionHash!],
          });
          if (receipt === null) {
            const pending = yield* simChain.request({
              method: "eth_getTransactionByHash",
              params: [submission.transactionHash!],
            });
            if (pending === null) {
              submission.transactionHash = yield* enqueue(calldata);
            }
            continue;
          }
          if (receipt.status !== "0x1") {
            return yield* Effect.die(
              `${label}: enqueue ${receipt.transactionHash} reverted`,
            );
          }
          const head = BigInt(latest.number!);
          // No reorg replaces a block `finalizedBlockDepth` deep, so an
          // enqueue there is never dropped.
          const final =
            head - BigInt(receipt.blockNumber) >=
            BigInt(plan.chain.finalizedBlockDepth);
          if (!expected.executes) {
            if (final) break;
            continue;
          }

          const { args } = decodeEventLog({
            abi: TYPEWRITER_ABI,
            eventName: "ForceInclusionQueued",
            topics: receipt.logs[0]!.topics as [Hex.Hex, ...Hex.Hex[]],
            data: receipt.logs[0]!.data,
            strict: true,
          });
          const settled = yield* simChain.clearedAt(
            app.address,
            queueEntrySlot(args.index),
          );
          if (settled === undefined) {
            // Past the delay, anyone may force-execute it, as the client does
            // when no settlement has: while the runtime is down.
            if (
              Number(latest.timestamp) >=
              Number(args.enqueuedTimestamp) + FORCE_INCLUSION_DELAY_S
            ) {
              const sent =
                forcedBy === undefined
                  ? null
                  : yield* simChain.request({
                      method: "eth_getTransactionByHash",
                      params: [forcedBy],
                    });
              if (sent === null) forcedBy = yield* forceExecute(args.index);
            }
            // The contract rejects it in every block past its expiration.
            if (
              final &&
              expiration !== 0 &&
              Number(latest.timestamp) > expiration
            ) {
              break;
            }
            continue;
          }
          // A reorg since `latest` moved the settlement past it.
          if (settled > head) continue;
          if (settled !== settledAt) {
            settledAt = settled;
            progressedAt = Math.max(
              progressedAt,
              clock.currentTimeMillisUnsafe(),
            );
          }
          // A force-execution has no events. Once the runtime's checkpoint
          // passes its block, the runtime has replayed it.
          if (forcedBy !== undefined) {
            const receipt = yield* simChain.request({
              method: "eth_getTransactionReceipt",
              params: [forcedBy],
            });
            if (
              receipt?.status === "0x1" &&
              BigInt(receipt.blockNumber) === settled
            ) {
              const [checkpoint] = yield* scheduler
                .io(
                  db.run(
                    builder.select().from(app.typewriterSchema.checkpoint),
                  ),
                )
                .pipe(Effect.orDie);
              if (
                checkpoint !== undefined &&
                checkpoint.block_number >= settled
              ) {
                break;
              }
              continue;
            }
          }
          // The settlement has no mutation events, so wait for its block's.
          if (
            run.blockEvents.some(
              (event) =>
                event.number === settled && event.status === "finalized",
            )
          ) {
            break;
          }
        }
        pendingEnqueues.delete(label);
      });

    const client = Effect.gen(function* () {
      for (const [index, signer] of signers.entries()) {
        const mutation = deepFreeze(createAccount(manifest, signer));
        const submission: Submission = {
          label: `CreateAccount ${index}`,
          key: mutationKey(mutation),
          via: "execute",
          mutation,
          expected: {
            executes: true,
            errors: [],
            resubmissionErrors: ["AccountAlreadyExists"],
          },
          resubmitted: false,
          results: [],
          held: false,
          transactionHash: undefined,
        };
        run.submissions.push(submission);
        submissionByKey.set(submission.key, submission);
        open.add(submission);
        yield* execute(submission);
        if (!submission.held) {
          return yield* Effect.die(
            `${submission.label}: got ${submission.results[0]?.error}`,
          );
        }
      }

      // Each step comes from its own client, so a step does not wait for the
      // one before it to settle.
      const executing: Fiber.Fiber<
        void,
        ProgramError | CreateTypewriterError
      >[] = [];
      for (const step of steps) {
        yield* Effect.sleep(Duration.millis(step.delayMs));
        const mutation = deepFreeze(
          sign(
            manifest,
            step.signer,
            withExpiration(plan, step, yield* Clock.currentTimeMillis),
          ),
        );
        const submission: Submission = {
          label: stepLabel(step),
          key: mutationKey(mutation),
          via: step.via,
          mutation,
          expected: expect(step),
          resubmitted: step.resubmit,
          results: [],
          held: false,
          transactionHash: undefined,
        };
        run.submissions.push(submission);
        submissionByKey.set(submission.key, submission);
        if (step.via === "execute") open.add(submission);
        if (
          step.mutation.name === "AddCredential" ||
          step.mutation.name === "RemoveCredential"
        ) {
          // Batch sequencing runs built-in mutations first, before steps
          // submitted earlier that may sign with the credential.
          yield* Fiber.joinAll(executing.splice(0));
          yield* execute(submission);
        } else if (step.via === "execute") {
          executing.push(yield* FiberSet.run(fibers, execute(submission)));
        } else {
          const calldata = enqueueCalldata(manifest, step, mutation);
          submission.transactionHash = yield* enqueue(calldata);
          pendingEnqueues.add(submission.label);
          yield* FiberSet.run(fibers, awaitEnqueue(submission, calldata));
        }
      }

      submitted = true;
      settle(run.submissions[0]);
      yield* Deferred.await(drained);
      // Every submitted execute has returned: a submission ends only then.
      while (pendingEnqueues.size > 0) {
        yield* Effect.sleep(Duration.millis(plan.chain.blockTimeMs));
      }
      yield* FiberSet.awaitEmpty(listenerChecks);
      // A settlement can still land, or fail to, after every submission
      // ended: one sent before a crash can arrive late, and take the nonce of
      // one sent after. The runtime restarts if it must, and the run ends
      // once every settlement it stored is final.
      while (
        (yield* scheduler
          .io(db.run(builder.select().from(app.typewriterSchema.settlements)))
          .pipe(Effect.orDie)).length > 0
      ) {
        yield* Effect.sleep(Duration.millis(plan.chain.blockTimeMs));
      }
      // A crash in progress ends with a runtime up.
      yield* drive(false);
      return typewriter;
    });

    return yield* Effect.raceFirst(
      client,
      FiberSet.join(fibers).pipe(Effect.andThen(Effect.never)),
    );
  }).pipe(
    Scope.provide(scope),
    Effect.provideService(
      Database,
      makeDbClient(
        makeSimDbTransport({
          plan,
          transport,
          io: scheduler.io,
          onApplied: () => crashPoints.applied?.(),
        }),
      ),
    ),
    Effect.provide(layerRpc(transports)),
    Effect.provideService(Clock.Clock, clock),
    Effect.provide(
      Layer.succeed(Random.Random, new Rng(plan.seed, "runtime").toRandom()),
    ),
    // `TYPEWRITER_LOG_LEVEL` applies to the runtime only. The run's own logs
    // print at every level.
    Effect.provide(loggerLayer),
  );

  yield* Effect.logInfo("Started simulation world").pipe(
    Effect.annotateLogs({
      accounts: signers.length,
      steps: steps.length,
      transports: transports.length,
      duration: Math.round(performance.now() - worldStart),
    }),
  );
  const runStart = performance.now();

  // The step loop: run every fiber that can run, then move the clock to the
  // next sleep.
  let exit:
    | Exit.Exit<Effect.Success<typeof world>, Effect.Error<typeof world>>
    | undefined;
  const fiber = Effect.runFork(world, { scheduler });
  fiber.addObserver((result) => {
    exit = result;
  });
  while (exit === undefined) {
    yield* Effect.promise(() => scheduler.runUntilIdle());
    if (exit !== undefined) break;
    const next = clock.nextWakeup();
    if (next === undefined) {
      return yield* Effect.die(
        "deadlock: no fiber can run and no sleep is pending",
      );
    }
    if (next - progressedAt > plan.stallTimeoutMs) {
      return yield* Effect.die(
        `stalled for ${plan.stallTimeoutMs}ms of virtual time, waiting on: ${[...[...open].map(({ label }) => label), ...pendingEnqueues].join(", ")}\n${[
          ...open,
        ]
          .slice(0, 3)
          .map(
            ({ label, key, results }) =>
              `${label} (${key}): returned ${results.map(({ error }) => error ?? "ok").join(", ")}; events ${run.mutationEvents
                .filter((event) => mutationKey(event) === key)
                .map(({ status }) => status)
                .join(", ")}; in block events ${run.blockEvents
                .filter((event) =>
                  ("mutations" in event
                    ? event.mutations
                    : "batches" in event
                      ? event.batches.flatMap((batch) => batch.mutations)
                      : []
                  ).some((mutation) => mutationKey(mutation) === key),
                )
                .map(({ number, status }) => `${number} ${status}`)
                .join(", ")}`,
          )
          .join("\n")}`,
      );
    }
    clock.advanceTo(next);
  }
  const typewriter = yield* exit;
  yield* Effect.logInfo("Settled simulation mutations").pipe(
    Effect.annotateLogs({
      submissions: run.submissions.length,
      virtual_ms: Math.round(clock.currentTimeMillisUnsafe() - startMs),
      duration: Math.round(performance.now() - runStart),
    }),
  );
  const validateStart = performance.now();

  const gas = yield* validate({
    app,
    chain,
    db,
    run,
    typewriter,
    ordering: plan.typewriter.ordering,
  });

  // Accepted mutations that a later execution rejected.
  const dropped = lifecycles(run).filter((kind) => kind === "dropped").length;

  const finalized = run.mutationEvents.filter(
    ({ status }) => status === "finalized",
  ).length;
  // Measured past `beforeRuntime`. The JS heap includes the harness's records,
  // which grow with the run; the native heap is revm's alone.
  const memoryAtEnd = memoryInUse();
  const kb = (bytes: number) => Math.round(bytes / 1024);
  const since = (key: "heap" | "native") =>
    [startedRuntime[key], memoryAtEnd[key]]
      .map((bytes) => kb(bytes - beforeRuntime[key]))
      .join("->");
  yield* Effect.logInfo("Validated simulation run").pipe(
    Effect.annotateLogs({
      submissions: run.submissions.length,
      finalized,
      dropped,
      blocks: run.blockEvents.length,
      batches: run.batchEvents.length,
      reorgs: run.reorgs.length,
      crashes: run.crashes.length,
      force_executions: gas.forceExecutions,
      gas_used: gas.gasUsed,
      gas_limit: gas.gasLimit,
      duration: Math.round(performance.now() - validateStart),
      heap_kb: since("heap"),
      ...(nativeInUse && {
        runtime_native_kb: since("native"),
        runtime_native_per_finalized_b: Math.round(
          (memoryAtEnd.native - startedRuntime.native) / Math.max(finalized, 1),
        ),
      }),
    }),
  );
});

/** What `execute` returned, as the run records it. */
function resultOf(exit: Exit.Exit<void, ExecuteError>): { error?: string } {
  if (Exit.isSuccess(exit)) return {};
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return {
    error: error === undefined ? Cause.pretty(exit.cause) : errorName(error),
  };
}

/** Changes every bigint, number, boolean, and hex string that `value` holds. */
function scribble(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const entries = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(entries)) {
    if (typeof entry === "bigint") entries[key] = entry + 1n;
    else if (typeof entry === "number") entries[key] = entry + 1;
    else if (typeof entry === "boolean") entries[key] = !entry;
    else if (typeof entry === "string" && entry.startsWith("0x")) {
      entries[key] = `${entry.slice(0, -1)}${entry.endsWith("0") ? "1" : "0"}`;
    } else scribble(entry);
  }
}

/** The first storage slot of `queue[index]`, which `delete` zeroes once the entry executes. */
function queueEntrySlot(index: bigint): Hex.Hex {
  const queue = STORAGE_LAYOUT.storage.find(({ label }) => label === "queue")!;
  const entry =
    STORAGE_LAYOUT.types["t_struct(QueuedMutation)803_storage"].numberOfBytes;
  // A dynamic array's entries start at the keccak256 of its slot.
  const start = BigInt(
    Hash.keccak256(Hex.fromNumber(BigInt(queue.slot), { size: 32 })),
  );
  return Hex.fromNumber(start + (index * BigInt(entry)) / 32n, { size: 32 });
}

BunRuntime.runMain(
  simulate(plan).pipe(
    Effect.tapCause((cause) =>
      Effect.logError("Failed simulation", cause).pipe(
        Effect.annotateLogs({
          reproduce:
            planFile === undefined
              ? `SEED=${plan.seed} bun simulation-test/index.ts`
              : `bun simulation-test/index.ts --plan ${planFile}`,
        }),
      ),
    ),
    Effect.scoped,
    Effect.provide(Logger.layer([logger])),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
);
