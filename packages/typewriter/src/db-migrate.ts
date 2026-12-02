import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core/table";
import { Data, Effect } from "effect";
import { type Address, Hash, Hex } from "ox";
import type { Db } from "./db";
import {
  type createTypewriterSchema,
  TYPEWRITER_SCHEMA_VERSION,
} from "./db-schema";
import { builder, type DbError } from "./db-transport";

type TypewriterSchema = ReturnType<typeof createTypewriterSchema>;

export class MigrationError extends Data.TaggedError("MigrationError")<{
  message: string;
  cause?: unknown;
}> {}

/** The advisory lock that one runtime holds for the deployment's schema. */
export function deploymentLockKey(schemaName: string): bigint {
  return BigInt.asIntN(
    64,
    Hex.toBigInt(Hash.keccak256(Hex.fromString(schemaName))),
  );
}

function createTablesStatements(
  tables: Record<string, PgTable>,
): Effect.Effect<string[], MigrationError> {
  return Effect.tryPromise({
    try: () =>
      generateMigration(generateDrizzleJson({}), generateDrizzleJson(tables)),
    catch: (cause) =>
      new MigrationError({
        message: "Failed to generate Drizzle migration statements",
        cause,
      }),
  });
}

/**
 * Drop a `dev` process's schema when it closes.
 *
 * @dev The caller must hold `db.lock(deploymentLockKey(schemaName))`.
 */
export function dropSchema(
  db: Db,
  schemaName: string,
): Effect.Effect<void, DbError> {
  return db
    .run(
      builder.execute(
        sql`DROP SCHEMA IF EXISTS ${sql.identifier(schemaName)} CASCADE`,
      ),
    )
    .pipe(Effect.asVoid);
}

/** The deployment that a schema's `typewriter_metadata` recorded. */
export type DeploymentMetadata = {
  address: Address.Address;
  chainId: number;
  /** See `creationCodeHash`. */
  creationCodeHash: Hex.Hex;
};

/**
 * The deployment that `schemaName` recorded, or `undefined` if the schema has
 * no `typewriter_metadata`. Fails for a schema of another schema version.
 *
 * @dev The caller must hold `db.lock(deploymentLockKey(schemaName))`.
 */
export function readMetadata(
  db: Db,
  schemaName: string,
  typewriterSchema: TypewriterSchema,
): Effect.Effect<DeploymentMetadata | undefined, MigrationError | DbError> {
  return Effect.gen(function* () {
    const [{ exists }] = (yield* db.run(
      builder.execute<{ exists: boolean }>(
        sql`SELECT to_regclass(quote_ident(${schemaName}) || '.typewriter_metadata') IS NOT NULL AS exists`,
      ),
    )) as unknown as [{ exists: boolean }];
    if (!exists) return undefined;

    const { typewriterMetadata } = typewriterSchema;
    // Every version has `schema_version`, so read it before the other columns.
    const [versionRow] = yield* db.run(
      builder
        .select({ schema_version: typewriterMetadata.schema_version })
        .from(typewriterMetadata),
    );
    if (versionRow === undefined) return undefined;
    const version = versionRow.schema_version;
    if (version !== TYPEWRITER_SCHEMA_VERSION) {
      return yield* new MigrationError({
        message: `Schema ${schemaName} has schema_version=${version}, but this Typewriter reads only schema_version=${TYPEWRITER_SCHEMA_VERSION}; use a new config.deployment`,
      });
    }
    const [row] = yield* db.run(builder.select().from(typewriterMetadata));
    return {
      address: row!.address,
      chainId: row!.chain_id,
      creationCodeHash: row!.creation_code_hash,
    };
  });
}

/**
 * Creates the deployment's schema: its tables, its metadata, and its first
 * checkpoint at `block`, a final block before the contract exists, so the
 * runtime watches the chain from there. One transaction, so a schema either
 * has all of them or none.
 *
 * @dev The caller must hold `db.lock(deploymentLockKey(schemaName))`.
 */
export function createSchema(
  db: Db,
  schemaName: string,
  typewriterSchema: TypewriterSchema,
  mutationSchema: Record<string, PgTable>,
  deployment: DeploymentMetadata,
  block: { number: bigint; hash: Hex.Hex },
): Effect.Effect<void, MigrationError | DbError> {
  return Effect.gen(function* () {
    const createStatements = yield* createTablesStatements({
      ...typewriterSchema,
      ...mutationSchema,
    });
    const { typewriterMetadata, checkpoint } = typewriterSchema;
    yield* db.run([
      builder.execute(
        sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(schemaName)}`,
      ),
      ...createStatements.map((statement) => builder.execute(statement)),
      builder.insert(typewriterMetadata).values({
        address: deployment.address.toLowerCase() as Hex.Hex,
        chain_id: deployment.chainId,
        creation_code_hash:
          deployment.creationCodeHash.toLowerCase() as Hex.Hex,
      }),
      builder.insert(checkpoint).values({
        block_number: block.number,
        block_hash: block.hash,
        execution_index: 0n,
        next_batch_id: 0,
      }),
    ]);
  });
}
