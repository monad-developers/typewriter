import { abiParametersToValues } from "abipg";
import { desc, getTableColumns, gte, lt, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Hex } from "ox";
import type { AccountStorage } from "storage-layout";
import type { ExecuteResult } from "typewriter-evm";
import type { createTypewriterSchema } from "./db-schema";
import { builder } from "./db-transport";
import type {
  AcceptedMutation,
  IncludedMutation,
  RuntimeBlock,
} from "./typewriter-types";

/**
 * Inserts `rows` from one JSON parameter, so no parameter is built per row.
 * The JSON is sent as `text`, since Bun encodes a `json` parameter again.
 */
function insertRows(
  table: PgTable,
  rows: readonly Record<string, unknown>[],
  onConflict: SQL = sql``,
) {
  if (rows.length === 0) return [];
  const columns = sql.join(
    Object.keys(rows[0]!).map((column) => sql.identifier(column)),
    sql`, `,
  );
  const json = JSON.stringify(rows, (_, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return [
    builder.execute(
      sql`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${table}, ${json}::text::json)${onConflict}`,
    ),
  ];
}

export function insertMutations(
  schema: Record<string, PgTable>,
  mutations: readonly AcceptedMutation[],
) {
  const rowsByTable = new Map<
    string,
    { table: PgTable; rows: Record<string, unknown>[] }
  >();
  for (const mutation of mutations) {
    const tableName = `${mutation.name.toLowerCase()}_mutations`;
    let group = rowsByTable.get(tableName);
    if (group === undefined) {
      group = { table: getMutationTable(schema, mutation.name), rows: [] };
      rowsByTable.set(tableName, group);
    }
    group.rows.push(mutationRow(mutation));
  }

  return [...rowsByTable.values()].flatMap(({ table, rows }) =>
    insertRows(table, rows),
  );
}

function mutationRow(mutation: AcceptedMutation): Record<string, unknown> {
  const { authorization } = mutation;
  return {
    execution_index: mutation.executionIndex,
    // A privileged mutation's table has no authorization columns.
    ...(authorization === undefined
      ? {}
      : {
          authorization_account_id: authorization.accountID,
          authorization_credential_id: authorization.credentialID,
          authorization_nonce: authorization.nonce,
          authorization_expiration: authorization.expiration,
          authorization_signature: authorization.signature,
        }),
    ...abiParametersToValues(
      mutation.config.params,
      mutation.params as Parameters<typeof abiParametersToValues>[1],
    ),
  };
}

/** Update all the receipts for a block in one statement per mutation table. */
export function includeBlockMutations(
  schema: Record<string, PgTable>,
  block: Pick<RuntimeBlock, "number" | "hash" | "timestamp">,
  mutations: readonly Pick<
    IncludedMutation,
    "name" | "executionIndex" | "transactionHash" | "transactionIndex"
  >[],
) {
  const tables = Map.groupBy(mutations, ({ name }) =>
    getMutationTable(schema, name),
  );
  return [...tables].map(([table, rows]) => {
    // Send each receipt hash once. Postgres expands its indexes for the primary-key join.
    const transactions = Map.groupBy(
      rows,
      (mutation) => mutation.transactionIndex,
    );
    const receipts = [...transactions].map(([index, group]) => ({
      transaction_hash: group[0]!.transactionHash,
      transaction_index: index,
      indexes: group.map(({ executionIndex }) => String(executionIndex)),
    }));
    return builder.execute(sql`
    UPDATE ${table} AS mutation
    SET block_number = ${String(block.number)}::bigint, block_hash = ${block.hash},
        block_timestamp = ${String(block.timestamp)}::bigint,
        transaction_hash = receipt.transaction_hash, transaction_index = receipt.transaction_index
    FROM json_to_recordset(${JSON.stringify(receipts)}::text::json)
      AS receipt(transaction_hash text, transaction_index integer, indexes bigint[]),
      LATERAL unnest(receipt.indexes) AS item(execution_index)
    WHERE mutation.execution_index = item.execution_index
  `);
  });
}

/** Clear the inclusion columns for mutations whose block was removed. */
export function clearMutationInclusion(
  schema: Record<string, PgTable>,
  mutations: readonly Pick<AcceptedMutation, "name" | "executionIndex">[],
) {
  const tables = Map.groupBy(mutations, ({ name }) =>
    getMutationTable(schema, name),
  );
  return [...tables].map(([table, rows]) => {
    const indexes = rows.map(({ executionIndex }) => executionIndex);
    const { execution_index } = getTableColumns(table);
    return builder
      .update(table)
      .set({
        block_number: null,
        block_hash: null,
        block_timestamp: null,
        transaction_hash: null,
        transaction_index: null,
      })
      .where(
        sql`${execution_index} = ANY(${`{${indexes.join(",")}}`}::bigint[])`,
      );
  });
}

/**
 * Delete the mutation rows, storage slots and settlements from
 * `executionIndex` on, so the executions that run again in their place can
 * insert theirs.
 */
export function deleteExecutionsFrom(
  schema: Record<string, PgTable>,
  { storageSlots, settlements }: ReturnType<typeof createTypewriterSchema>,
  executionIndex: bigint,
) {
  return [
    ...[...Object.values(schema), storageSlots].map((table) => {
      const { execution_index } = getTableColumns(table);
      return builder.delete(table).where(gte(execution_index!, executionIndex));
    }),
    builder
      .delete(settlements)
      .where(gte(settlements.from_execution_index, executionIndex)),
  ];
}

export type AcceptedAtRow = { signature: Hex.Hex; accepted_at: string };

/**
 * When each mutation from `executionIndex` on was accepted, by its
 * signature, so rows that recovery inserts again keep it.
 */
export function selectAcceptedAt(
  schema: Record<string, PgTable>,
  executionIndex: bigint,
) {
  const tables = signedTables(schema);
  if (tables.length === 0) return [];
  return [
    builder.execute<AcceptedAtRow>(
      sql.join(
        tables.map((table) => {
          const { execution_index, accepted_at, authorization_signature } =
            getTableColumns(table);
          return sql`SELECT ${authorization_signature} AS signature, ${accepted_at}::text AS accepted_at FROM ${table} WHERE ${execution_index} >= ${String(executionIndex)}::bigint`;
        }),
        sql` UNION ALL `,
      ),
    ),
  ];
}

/**
 * The tables of mutations that accounts sign. A privileged mutation's table has
 * no signature, so recovery inserts its rows again with a new `accepted_at`.
 */
function signedTables(schema: Record<string, PgTable>): PgTable[] {
  return Object.values(schema).filter(
    (table) => getTableColumns(table)["authorization_signature"] !== undefined,
  );
}

/** Sets `accepted_at` back on the rows from `executionIndex` on, by signature. */
export function restoreAcceptedAt(
  schema: Record<string, PgTable>,
  executionIndex: bigint,
  rows: readonly AcceptedAtRow[],
) {
  if (rows.length === 0) return [];
  const json = JSON.stringify(rows);
  return signedTables(schema).map((table) =>
    builder.execute(sql`
    UPDATE ${table} AS mutation
    SET accepted_at = earlier.accepted_at::timestamptz
    FROM json_to_recordset(${json}::text::json) AS earlier(signature text, accepted_at text)
    WHERE mutation.authorization_signature = earlier.signature
      AND mutation.execution_index >= ${String(executionIndex)}::bigint
  `),
  );
}

/** The largest execution index over all mutation tables, `null` if they are empty. */
export function selectMaxExecutionIndex(schema: Record<string, PgTable>) {
  const tables = Object.values(schema);
  // One `max` per table, so each uses its primary key index.
  const maxes =
    tables.length === 0
      ? sql`SELECT NULL AS max`
      : sql.join(
          tables.map((table) => {
            const { execution_index } = getTableColumns(table);
            return sql`SELECT max(${execution_index}) AS max FROM ${table}`;
          }),
          sql` UNION ALL `,
        );
  return builder.execute<{ max: bigint | null }>(
    sql`SELECT max(max) AS max FROM (${maxes}) AS mutations`,
  );
}

export function insertStorageSlots(
  { storageSlots }: ReturnType<typeof createTypewriterSchema>,
  mutationsWithResults: readonly {
    mutation: Pick<AcceptedMutation, "executionIndex">;
    executeResult: Pick<ExecuteResult, "slot_writes">;
  }[],
) {
  const rows = mutationsWithResults.flatMap(({ mutation, executeResult }) =>
    executeResult.slot_writes.map((write) => ({
      execution_index: mutation.executionIndex,
      slot: write.slot,
      value: write.value,
    })),
  );
  return insertRows(storageSlots, rows);
}

export function insertKeccakPreimages(
  { keccakPreimages }: ReturnType<typeof createTypewriterSchema>,
  preimages: readonly Hex.Hex[],
) {
  return insertRows(
    keccakPreimages,
    preimages.map((preimage) => ({ preimage })),
    sql` ON CONFLICT DO NOTHING`,
  );
}

/** Each slot's newest value from the executions before `executionIndex`, and the enqueues. */
export function selectStorageSlots(
  { storageSlots }: ReturnType<typeof createTypewriterSchema>,
  executionIndex: bigint,
) {
  return builder
    .selectDistinctOn([storageSlots.slot], {
      slot: storageSlots.slot,
      value: storageSlots.value,
    })
    .from(storageSlots)
    .where(lt(storageSlots.execution_index, executionIndex))
    .orderBy(desc(storageSlots.slot), desc(storageSlots.execution_index));
}

/** An enqueue's writes, at execution index -1. */
export function upsertEnqueuedSlots(
  { storageSlots }: ReturnType<typeof createTypewriterSchema>,
  writes: readonly { slot: Hex.Hex; value: Hex.Hex }[],
) {
  // A slot written twice in one round keeps its last value.
  const last = new Map(writes.map(({ slot, value }) => [slot, value]));
  return insertRows(
    storageSlots,
    [...last].map(([slot, value]) => ({ execution_index: -1n, slot, value })),
    sql` ON CONFLICT (slot, execution_index) DO UPDATE SET value = EXCLUDED.value`,
  );
}

export type SettlementRow = {
  from_execution_index: bigint;
  batch_id: number | null;
  calldata: Hex.Hex;
};

export function insertSettlements(
  { settlements }: ReturnType<typeof createTypewriterSchema>,
  rows: readonly SettlementRow[],
) {
  return insertRows(settlements, rows);
}

export function selectSettlements({
  settlements,
}: ReturnType<typeof createTypewriterSchema>) {
  return builder
    .select()
    .from(settlements)
    .orderBy(settlements.from_execution_index);
}

export type Checkpoint = {
  block_number: bigint;
  block_hash: Hex.Hex;
  execution_index: bigint;
  next_batch_id: number;
};

export function selectCheckpoint({
  checkpoint,
}: ReturnType<typeof createTypewriterSchema>) {
  return builder.select().from(checkpoint);
}

/** Moves the checkpoint, and deletes the settlements before it, which are final. */
export function moveCheckpoint(
  schema: ReturnType<typeof createTypewriterSchema>,
  to: Checkpoint,
) {
  const { checkpoint, settlements } = schema;
  return [
    builder.update(checkpoint).set(to),
    builder
      .delete(settlements)
      .where(lt(settlements.from_execution_index, to.execution_index)),
  ];
}

export function accountStorage(
  rows: readonly { slot: Hex.Hex; value: Hex.Hex }[],
): AccountStorage {
  const storage: AccountStorage = {};
  for (const row of rows) {
    storage[row.slot] = row.value;
  }
  return storage;
}

export function selectKeccakPreimages({
  keccakPreimages,
}: ReturnType<typeof createTypewriterSchema>) {
  return builder
    .select({ preimage: keccakPreimages.preimage })
    .from(keccakPreimages);
}

function getMutationTable(
  schema: Record<string, PgTable>,
  mutationName: string,
): PgTable {
  return schema[`${mutationName.toLowerCase()}_mutations`]!;
}
