import { sql } from "drizzle-orm";
import { Duration, Effect, Schedule, Semaphore } from "effect";
import {
  builder,
  type CompiledStatement,
  compile,
  type DbTransport,
} from "../src/db-transport";
import type { Plan } from "./plan";
import { Rng } from "./random";
import type { SimScheduler } from "./scheduler";

/** Postgres fails it as a serialization failure, so its transaction rolls back. */
const ROLLBACK = compile(
  builder.execute(
    sql.raw(
      "DO $$ BEGIN RAISE EXCEPTION 'simulated rollback' USING ERRCODE = 'serialization_failure'; END $$",
    ),
  ),
);

/** A timestamp as Postgres writes one, such as `2026-12-02 03:07:25.853+00`. */
const TIMESTAMP =
  /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:?\d{2})?|Z)?/g;

/**
 * The statements and their parameters, as a key for draws. Postgres stamps
 * `accepted_at` with its own clock, and recovery writes those stamps back, so
 * timestamps are left out: a draw keyed by one would differ between runs.
 */
function statementsKey(statements: CompiledStatement[]): string {
  return JSON.stringify(
    statements.map(({ sql, params }) => [sql, params]),
    (_, value) => (typeof value === "bigint" ? value.toString() : value),
  ).replace(TIMESTAMP, "<timestamp>");
}

/**
 * A `DbTransport` that adds latency and errors to `transport`. Postgres runs
 * outside the simulation, so each transaction goes through `io`. The caller
 * then sleeps for a latency drawn from its own generator, keyed by the
 * statements that ran, their parameters, and how many times the transport saw
 * them.
 *
 * A transaction rolls back at a drawn statement at `errorRate`, so the client
 * runs it again. Only its first two attempts can, so the client never runs
 * out of retries.
 */
export function makeSimDbTransport({
  plan,
  transport,
  io,
  onApplied,
}: {
  plan: Plan;
  transport: DbTransport;
  io: SimScheduler["io"];
  /** Called when Postgres has run a transaction, before the runtime has its answer. */
  onApplied?: () => void;
}): DbTransport {
  const {
    latencyMs: [latencyMin, latencyMax],
    errorRate,
  } = plan.db;

  const occurrences = new Map<string, number>();
  const attempts = new Map<string, number>();

  /**
   * Runs `effect` outside the simulation, then sleeps for the latency of
   * `key`. Postgres applies the statements before the sleep, so the caller
   * learns of a write some time after it lands.
   */
  const gate = <a, e>(effect: Effect.Effect<a, e>, key: string) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(io(effect));
      onApplied?.();
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      const random = new Rng(plan.seed, `db:latency:${key}:${occurrence}`);
      yield* Effect.sleep(
        Duration.millis(latencyMin + random.next() * (latencyMax - latencyMin)),
      );
      return yield* exit;
    });

  // A flake of the database retries outside the simulation, as one of Anvil
  // does, so only drawn errors reach the runtime.
  const runOnce = (statements: CompiledStatement[], key: string) =>
    gate(
      transport.run(statements).pipe(
        Effect.retry({
          schedule: Schedule.exponential("10 millis"),
          times: 5,
          while: (error) =>
            error.notApplied === true && error.sql !== ROLLBACK.sql,
        }),
        Effect.catchIf((error) => error.sql !== ROLLBACK.sql, Effect.die),
      ),
      key,
    );

  const rollback = (statements: CompiledStatement[], key: string) =>
    runOnce([...statements, ROLLBACK], key).pipe(
      Effect.andThen(Effect.die(new Error("simulated rollback committed"))),
    );

  const run: DbTransport["run"] = (statements) => {
    const key = statementsKey(statements);
    let attempt = 0;
    return Effect.suspend(() => {
      const current = attempt++;
      return Effect.gen(function* () {
        const seen = attempts.get(key) ?? 0;
        attempts.set(key, seen + 1);
        const random = new Rng(plan.seed, `db:error:${key}:${seen}`);
        const draw = random.next();
        const at = Math.floor(random.next() * (statements.length + 1));
        if (current < 2 && draw < errorRate) {
          return yield* rollback(statements.slice(0, at), key);
        }
        return yield* runOnce(statements, key);
      });
    });
  };

  // Runtimes of one simulation share the transport, so a lock in memory makes
  // one that starts wait for the last to stop, as the advisory lock does. The
  // session is the whole transport: a runtime stops before another starts.
  const held = Semaphore.makeUnsafe(1);
  const lock: DbTransport["lock"] = () =>
    Semaphore.takeScoped(held, 1).pipe(Effect.as({ run, lost: Effect.never }));

  return { run, lock };
}
