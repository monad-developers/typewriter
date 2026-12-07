import { type AbiParametersToColumns, abiParametersToColumns } from "abipg";
import type { BuildColumns } from "drizzle-orm";
import {
  bigint,
  char,
  integer,
  numeric,
  type PgColumnBuilderBase,
  type PgTableWithColumns,
  pgSchema,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type { PgTable } from "drizzle-orm/pg-core/table";
import type { Hex } from "ox";
import type { MutationsConfig } from "./config";

const uint256 = () => numeric({ precision: 78, scale: 0, mode: "bigint" });
const bytes32 = () => char({ length: 66 }).$type<Hex.Hex>();

const mutationColumns = () => ({
  /** Position of the mutation in the onchain execution order. */
  execution_index: bigint({ mode: "bigint" }).notNull().primaryKey(),
  accepted_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  block_number: bigint({ mode: "bigint" }),
  block_hash: bytes32(),
  block_timestamp: bigint({ mode: "bigint" }),
  transaction_index: integer(),
  transaction_hash: bytes32(),
});

const authorizationColumns = () => ({
  authorization_account_id: bytes32().notNull(),
  authorization_credential_id: bigint({ mode: "bigint" }).notNull(),
  authorization_nonce: uint256().notNull(),
  // TODO(kyle) `mode: "number"`, see `Credential` in `typewriter-types.ts`.
  authorization_expiration: bigint({ mode: "number" }).notNull(),
  authorization_signature: text().$type<Hex.Hex>().notNull(),
});

export const TYPEWRITER_SCHEMA_VERSION = 3;

export function createMutationSchema<
  const mutationsConfig extends MutationsConfig,
>(
  schemaName: string,
  config: {
    readonly mutations: mutationsConfig;
  },
): TypewriterMutationSchema<mutationsConfig> {
  const dbSchema = pgSchema(schemaName);
  const schema: Record<string, PgTable> = {};

  for (const [name, mutation] of Object.entries(config.mutations)) {
    const tableName = `${name.toLowerCase()}_mutations`;
    schema[tableName] = dbSchema.table(
      tableName,
      // A privileged mutation has no authorization.
      mergeColumns(
        mutationColumns(),
        mutation.privileged === true ? {} : authorizationColumns(),
        abiParametersToColumns(mutation.params),
      ),
    );
  }

  return schema as TypewriterMutationSchema<mutationsConfig>;
}

/** Tables that every deployment has, in the Postgres schema `schemaName`. */
export function createTypewriterSchema(schemaName: string) {
  const dbSchema = pgSchema(schemaName);
  return {
    /**
     * Each execution's writes, by its execution index. An enqueue's writes,
     * which the runtime replays once its block is final and no rewind undoes,
     * are at execution index -1, so any execution's write to the slot wins.
     */
    storageSlots: dbSchema.table(
      "storage_slots",
      {
        execution_index: bigint({ mode: "bigint" }).notNull(),
        slot: bytes32().notNull(),
        value: bytes32().notNull(),
      },
      // TODO(kyle) revisit indexes once db-query is finalized
      (table) => [primaryKey({ columns: [table.slot, table.execution_index] })],
    ),
    keccakPreimages: dbSchema.table("keccak_preimages", {
      preimage: char({ length: 130 }).$type<Hex.Hex>().notNull().primaryKey(),
    }),
    /**
     * The calldata of every settlement that isn't final. A row commits with
     * its executions' rows, before its transaction is sent. A new process
     * executes again each mutation in it that isn't onchain.
     */
    settlements: dbSchema.table("settlements", {
      /** The execution index of its first execution. */
      from_execution_index: bigint({ mode: "bigint" }).notNull().primaryKey(),
      batch_id: integer(),
      calldata: text().$type<Hex.Hex>().notNull(),
    }),
    /**
     * One row: a final block, and the contract's `executionIndex` at it. The
     * storage before that execution index is the contract's storage at that
     * block, and every settlement from it on is in `settlements`. A new
     * process starts there.
     */
    checkpoint: dbSchema.table("checkpoint", {
      block_number: bigint({ mode: "bigint" }).notNull(),
      block_hash: bytes32().notNull(),
      execution_index: bigint({ mode: "bigint" }).notNull(),
      /** The id of the next batch, so ids don't repeat after a restart. */
      next_batch_id: integer().notNull(),
    }),
    // Never rename this table or `schema_version`: every version reads them
    // to find which migrations to run.
    typewriterMetadata: dbSchema.table("typewriter_metadata", {
      schema_version: integer()
        .notNull()
        .$defaultFn(() => TYPEWRITER_SCHEMA_VERSION),
      address: char({ length: 42 }).$type<Hex.Hex>().notNull(),
      chain_id: bigint({ mode: "number" }).notNull(),
      /**
       * keccak256 of the compiled creation bytecode, without its trailing
       * solc metadata, which a later start must match.
       */
      creation_code_hash: bytes32().notNull(),
    }),
  };
}

export type TypewriterSchema = ReturnType<typeof createTypewriterSchema>;

function mergeColumns(...groups: readonly ColumnGroup[]): ColumnGroup {
  const columns: Record<string, PgColumnBuilderBase> = {};
  for (const group of groups) {
    for (const [name, column] of Object.entries(group)) {
      if (columns[name] !== undefined) {
        throw new Error(`duplicate mutation column name: ${name}`);
      }
      columns[name] = column;
    }
  }
  return columns;
}

export type TypewriterMutationSchema<mutationsConfig extends MutationsConfig> =
  {
    readonly [name in keyof mutationsConfig as MutationTableName<
      name & string
    >]: MutationTable<MutationTableName<name & string>, mutationsConfig[name]>;
  };

type MutationTableName<name extends string> = `${Lowercase<name>}_mutations`;

type ColumnGroup = Record<string, PgColumnBuilderBase>;

type ColumnGroupFrom<Columns> = {
  readonly [name in keyof Columns &
    string]: Columns[name] extends PgColumnBuilderBase ? Columns[name] : never;
};

type MutationTableColumns<mutationConfig extends MutationsConfig[string]> =
  ColumnGroupFrom<
    ReturnType<typeof mutationColumns> &
      AbiParametersToColumns<mutationConfig["params"]> &
      (mutationConfig extends { readonly privileged: true }
        ? unknown
        : ReturnType<typeof authorizationColumns>)
  >;

type MutationTable<
  tableName extends string,
  mutationConfig extends MutationsConfig[string],
> = PgTableWithColumns<{
  name: tableName;
  schema: string;
  columns: BuildColumns<tableName, MutationTableColumns<mutationConfig>, "pg">;
  dialect: "pg";
}>;
