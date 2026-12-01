import { SQL } from "bun";
import * as drizzleOrm from "drizzle-orm";
import { DrizzleQueryError, type SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { PgDialect } from "drizzle-orm/pg-core";
import { Data, Deferred, Effect, Schedule, type Scope } from "effect";

export type PostgresOptions = {
  url: string;
  maxConnections?: number;
  /** Postgres's `statement_timeout`, and how long a whole `run` waits for an answer. */
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
};

/** Builds statements for `Db.run`. It cannot run them. */
export const builder = drizzle.mock();

export type DbStatement<result> = PromiseLike<result> & SQLWrapper;

/**
 * Runs statements on one database driver. A transport does not retry: it sets
 * `notApplied` on a failure that is safe to retry.
 */
export type DbTransport = {
  /** Runs `statements` in one transaction, in order, and returns their results. */
  run: (statements: CompiledStatement[]) => Effect.Effect<unknown[], DbError>;
  /**
   * Waits for the advisory lock `key`, however long another session holds it,
   * and holds it until the scope closes.
   */
  lock: (key: bigint) => Effect.Effect<LockedSession, DbError, Scope.Scope>;
};

/** The session that holds an advisory lock. */
export type LockedSession = {
  /**
   * Like `DbTransport.run`, on the session that holds the lock. A transaction
   * checks that the session still holds it before it commits, so no write
   * commits once the lock is lost, even on a new connection.
   */
  run: DbTransport["run"];
  /** Fails once the lock is lost. Run it in a race with the work that needs the lock. */
  lost: Effect.Effect<never, DbError>;
};

export class DbError extends Data.TaggedError("DbError")<{
  sql: string;
  cause: unknown;
  /** Set when the work is known to have not applied, so a retry is safe. */
  notApplied?: boolean;
}> {
  override get message() {
    const sql = this.sql.replaceAll(/\s+/g, " ").trim();
    return `Failed database query: ${sql.length > 120 ? `${sql.slice(0, 120)}...` : sql}`;
  }
}

const LOCK_SQL = "SELECT pg_advisory_lock($1::bigint)";
const LOCK_HELD_SQL = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 1 AND classid = $1::bigint::oid AND objid = $2::bigint::oid) AS held`;

/** The session no longer holds its advisory lock. */
class LockNotHeldError extends Error {
  constructor() {
    super("The session no longer holds the deployment's advisory lock");
  }
}

/** A statement that runs last in each transaction, and must return `true`. */
type Guard = { sql: string; params: unknown[] };

/** `LOCK_HELD_SQL` for `key`: an advisory lock on a bigint is its two halves. */
function lockHeldGuard(key: bigint): Guard {
  const unsigned = BigInt.asUintN(64, key);
  return {
    sql: LOCK_HELD_SQL,
    params: [(unsigned >> 32n).toString(), (unsigned & 0xffffffffn).toString()],
  };
}
const XID_SQL = "select pg_current_xact_id_if_assigned()::text as xid";
const COMMIT_STATUS_SQL = "select pg_xact_status($1::xid8) as status";

/** The transaction's `COMMIT` hasn't finished, so check its status again. */
class CommitInProgressError extends Data.TaggedError("CommitInProgressError") {}

/** A statement whose SQL and parameters are fixed. */
export type CompiledStatement = {
  sql: string;
  params: unknown[];
  /** Maps rows read as arrays to the values of their columns' modes. */
  decode?: (rows: unknown[][]) => unknown[];
};

const dialect = new PgDialect();

// drizzle's Bun driver decodes rows with these, but doesn't type them.
const { mapResultRow } = drizzleOrm as unknown as {
  mapResultRow: (
    fields: unknown,
    row: unknown[],
    joinsNotNullableMap: Record<string, boolean> | undefined,
  ) => unknown;
};
type Prepared = {
  fields?: unknown;
  joinsNotNullableMap?: Record<string, boolean>;
};

/**
 * Fixes the SQL and parameters of `statement` now, so later changes to the
 * values it was built from don't reach the database.
 */
export function compile(statement: SQLWrapper): CompiledStatement {
  const { sql, params } = dialect.sqlToQuery(statement.getSQL());
  // The fields that drizzle's own prepared query decodes rows with.
  const { fields, joinsNotNullableMap } =
    (statement as { _prepare?: () => Prepared })._prepare?.() ?? {};
  return {
    sql,
    params: structuredClone(params),
    ...(fields !== undefined && {
      decode: (rows) =>
        rows.map((row) => mapResultRow(fields, row, joinsNotNullableMap)),
    }),
  };
}

/** Codes after which a statement did not apply. */
const NOT_APPLIED = new Set([
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);

/** Codes for a lost connection. Postgres then rolls back an open transaction. */
const CONNECTION_LOST = new Set([
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_CONNECTION_FAILED",
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
  "ERR_POSTGRES_IDLE_TIMEOUT",
  "ERR_POSTGRES_LIFETIME_TIMEOUT",
  "ERR_POSTGRES_EXPECTED_REQUEST",
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/** The code for an error that Postgres sent. */
const SERVER_ERROR = new Set(["ERR_POSTGRES_SERVER_ERROR"]);

function hasCode(cause: unknown, codes: Set<string>): boolean {
  const error = (cause instanceof DrizzleQueryError ? cause.cause : cause) as
    | { code?: unknown; errno?: unknown }
    | undefined;
  return [error?.code, error?.errno].some(
    (code) => typeof code === "string" && codes.has(code),
  );
}

export function makePostgresTransport(
  options: PostgresOptions,
): Effect.Effect<DbTransport, never, Scope.Scope> {
  return Effect.gen(function* () {
    const timeoutMs = options.statementTimeoutMs ?? 30_000;
    const idleInTransactionTimeoutMs =
      options.idleInTransactionTimeoutMs ?? 30_000;
    const client = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new SQL({
            url: options.url,
            max: options.maxConnections,
            bigint: true,
            connection: {
              statement_timeout: String(timeoutMs),
              idle_in_transaction_session_timeout: String(
                idleInTransactionTimeoutMs,
              ),
            },
          }),
      ),
      // Runs are uninterruptible, so only those past their deadline remain.
      (client) => Effect.promise(() => client.close({ timeout: 0 })),
    );

    // The status of a transaction whose `COMMIT` got no answer, or `undefined`.
    // It uses its own connection, since the pool may be busy or failing.
    const commitStatus = (xid: string) =>
      Effect.acquireUseRelease(
        Effect.sync(
          () => new SQL({ url: options.url, max: 1, prepare: false }),
        ),
        (checker) =>
          Effect.gen(function* () {
            const [row] = yield* Effect.tryPromise({
              try: () => checker`select pg_xact_status(${xid}::xid8) as status`,
              catch: (cause) => new DbError({ sql: COMMIT_STATUS_SQL, cause }),
            });
            // Postgres aborts a transaction whose session ends before `COMMIT`.
            if (row?.status === "in progress") {
              return yield* new CommitInProgressError();
            }
            return row?.status as string | null | undefined;
          }).pipe(Effect.retry({ schedule: Schedule.spaced("100 millis") })),
        (checker) => Effect.promise(() => checker.close()),
      ).pipe(
        Effect.timeout(idleInTransactionTimeoutMs + 5_000),
        Effect.orElseSucceed(() => undefined),
      );

    // Not `reserve`: after a lost connection, a reserved connection can run
    // later statements on another session.
    const makeRun =
      (sql: SQL, guard?: Guard): DbTransport["run"] =>
      (statements) =>
        Effect.promise(async (): Promise<Effect.Effect<unknown[], DbError>> => {
          // The statement that runs: -1 for `BEGIN`, `statements.length` for the xid.
          let at = -1;
          // Set before `COMMIT`. A transaction without an id wrote nothing.
          let xid: string | null | undefined;
          let expired = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const results: unknown[] = [];
          try {
            await Promise.race([
              sql.begin(async (tx) => {
                // Sent without waiting, so they share round trips.
                const settled = await Promise.allSettled(
                  [
                    ...statements,
                    ...(guard ? [guard] : []),
                    { sql: XID_SQL, params: [] },
                  ].map(({ sql, params, decode }: CompiledStatement) => {
                    const query = tx.unsafe(sql, params);
                    return (decode ? query.values() : query)
                      .execute()
                      .then((rows) => (decode ? decode(rows) : rows));
                  }),
                );
                let held = true;
                for (at = 0; at < settled.length; at++) {
                  const result = settled[at]!;
                  if (result.status === "rejected") throw result.reason;
                  if (at < statements.length) results.push(result.value);
                  else if (guard && at === statements.length) {
                    held = result.value[0]?.held === true;
                  } else [{ xid }] = result.value;
                }
                // Rolls back: the lock may already be another session's.
                if (!held) throw new LockNotHeldError();
                // The run already failed as not applied, so it must not commit.
                if (expired) throw new Error("Deadline passed before COMMIT");
              }),
              // A silently dropped connection never answers.
              new Promise((_, reject) => {
                timer = setTimeout(() => {
                  expired = true;
                  reject(new Error(`No answer within ${timeoutMs}ms`));
                }, timeoutMs);
              }),
            ]);
            return Effect.succeed(results);
          } catch (cause) {
            if (cause instanceof LockNotHeldError) {
              return Effect.fail(
                new DbError({ sql: LOCK_HELD_SQL, cause, notApplied: false }),
              );
            }
            // Postgres rolls back unless it ran `COMMIT`.
            if (xid === undefined) {
              return Effect.fail(
                new DbError({
                  sql: at < 0 ? "BEGIN" : (statements[at]?.sql ?? XID_SQL),
                  cause,
                  notApplied:
                    at < 0 ||
                    at >= statements.length ||
                    hasCode(cause, NOT_APPLIED) ||
                    hasCode(cause, CONNECTION_LOST),
                }),
              );
            }
            // Postgres answered `COMMIT` with an error, so it rolled back.
            if (
              hasCode(cause, SERVER_ERROR) &&
              !hasCode(cause, CONNECTION_LOST)
            ) {
              return Effect.fail(
                new DbError({
                  sql: "COMMIT",
                  cause,
                  notApplied: hasCode(cause, NOT_APPLIED),
                }),
              );
            }
            if (xid === null) return Effect.succeed(results);
            // `COMMIT` may have run.
            return commitStatus(xid).pipe(
              Effect.flatMap((status) =>
                status === "committed"
                  ? Effect.succeed(results)
                  : Effect.fail(
                      new DbError({
                        sql: "COMMIT",
                        cause,
                        notApplied: status === "aborted",
                      }),
                    ),
              ),
            );
          } finally {
            clearTimeout(timer);
          }
        }).pipe(Effect.flatten, Effect.uninterruptible);

    const run = makeRun(client);

    // The lock belongs to one session, so it has its own connection, which
    // Bun must not close. Closing it ends the session and releases the lock.
    // Its transactions run on that session too: one that commits ran while
    // the session held the lock, so another process holding it never misses
    // a write. Bun opens a new connection after a lost one, which the guard
    // in each transaction refuses.
    const lock: DbTransport["lock"] = (key) =>
      Effect.gen(function* () {
        const lost = yield* Deferred.make<never, DbError>();
        const lose = (error: DbError) =>
          Deferred.doneUnsafe(lost, Effect.fail(error));
        const session = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new SQL({
                url: options.url,
                max: 1,
                bigint: true,
                idleTimeout: 0,
                maxLifetime: 0,
                connection: {
                  // Postgres ends a session whose host stops answering, so
                  // another process can take the lock.
                  tcp_keepalives_idle: "10",
                  tcp_keepalives_interval: "5",
                  tcp_keepalives_count: "3",
                },
                onclose: (cause) => lose(new DbError({ sql: LOCK_SQL, cause })),
              }),
          ),
          // At once: a process waiting for the lock is stopped mid-query.
          (session) => Effect.promise(() => session.close({ timeout: 0 })),
        );
        const tryLock = Effect.tryPromise({
          try: () =>
            session`SELECT pg_try_advisory_lock(${key.toString()}::bigint) AS locked`,
          catch: (cause) => new DbError({ sql: LOCK_SQL, cause }),
        });
        const [{ locked }] = (yield* tryLock) as [{ locked: boolean }];
        if (!locked) {
          yield* Effect.logInfo(
            "Waiting for another process to release the deployment",
          );
          // No timeout: a new process waits out the one it replaces.
          yield* Effect.tryPromise({
            try: () =>
              session`SELECT pg_advisory_lock(${key.toString()}::bigint)`,
            catch: (cause) => new DbError({ sql: LOCK_SQL, cause }),
          });
        }
        yield* Effect.tryPromise({
          try: () =>
            session.unsafe(
              `SET statement_timeout = ${timeoutMs}; SET idle_in_transaction_session_timeout = ${idleInTransactionTimeoutMs}`,
            ),
          catch: (cause) => new DbError({ sql: "SET", cause }),
        });

        const guarded = makeRun(session, lockHeldGuard(key));
        const runLocked: DbTransport["run"] = (statements) =>
          guarded(statements).pipe(
            Effect.tapError((error) =>
              error.sql === LOCK_HELD_SQL
                ? Effect.sync(() => lose(error))
                : Effect.void,
            ),
          );
        return { run: runLocked, lost: Deferred.await(lost) };
      });

    return { run, lock };
  });
}
