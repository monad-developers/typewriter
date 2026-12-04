import { serve } from "bun";
import { equity, liquidationPrice } from "perps-sdk";
import superjson from "superjson";
import type { Hex } from "viem";
import index from "../frontend/index.html";
import { app, dev } from "./app";
import {
  selectBlock,
  selectMutationByExecutionIndex,
  selectMutationsByAccount,
  selectMutationsByBlock,
  selectRecentMutationCount,
} from "./db-queries";

const ACCOUNT_MUTATION_HISTORY_LIMIT = 50;
const TPS_WINDOW_MS = 10000;
const LIVE_BATCH_COUNT = 8;
const LIVE_BLOCK_COUNT = 8;

type LiveBatch = { id: number; mutationCount: number };

// The mutation tables have no status column; derive it from `block_number`
// and the latest finalized block. Until a block finalizes after startup,
// included mutations read as "included".
let finalizedBlockNumber = -1n;
let acceptedBatches: LiveBatch[] = [];
let includedBlocks: {
  number: bigint;
  hash: Hex;
  timestamp: bigint;
  batches: LiveBatch[];
}[] = [];

function liveBatch(batch: { id: number; mutations: unknown[] }): LiveBatch {
  return { id: batch.id, mutationCount: batch.mutations.length };
}

app.on("batch", (batch) => {
  if (batch.status !== "accepted") return;
  acceptedBatches = [...acceptedBatches, liveBatch(batch)].slice(
    -LIVE_BATCH_COUNT,
  );
});

app.on("block", (block) => {
  if (block.status === "removed") {
    includedBlocks = includedBlocks.filter(({ hash }) => hash !== block.hash);
    return;
  }
  if (block.status === "finalized") {
    if (block.number > finalizedBlockNumber) {
      finalizedBlockNumber = block.number;
    }
    return;
  }
  acceptedBatches = [];
  includedBlocks = [
    {
      number: block.number,
      hash: block.hash,
      timestamp: block.timestamp,
      batches: block.batches.map(liveBatch),
    },
    ...includedBlocks,
  ].slice(0, LIVE_BLOCK_COUNT);
});

function withStatus(row: Record<string, unknown>) {
  const blockNumber = row.block_number as bigint | null;
  const status =
    blockNumber === null
      ? "accepted"
      : blockNumber <= finalizedBlockNumber
        ? "finalized"
        : "included";
  return { ...row, status };
}

function json(value: unknown, init?: ResponseInit): Response {
  return new Response(superjson.stringify(value), {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
}

function badRequest(error: string): Response {
  return json({ error }, { status: 400 });
}

function intParam(value: string | null): bigint | undefined {
  return value !== null && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

function isAccountID(value: string | null): value is Hex {
  return value !== null && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function accountExists(accountID: Hex): boolean {
  return app.accounts[accountID].credentials.length > 0;
}

function accountCredentials(accountID: Hex) {
  const credentials = app.accounts[accountID].credentials;
  return Array.from({ length: credentials.length }, (_, index) => ({
    ...credentials[index],
  }));
}

/** The account's position, valued at the oracle price. */
function position(accountID: Hex) {
  const { collateral, size, entryPrice } = app.state.accounts[accountID];
  const account = { collateral, size, entryPrice };
  return {
    ...account,
    equity: equity(account, app.state.price),
    liquidationPrice: liquidationPrice(account),
  };
}

const server = serve({
  routes: {
    "/api/manifest": () => json(app.manifest),
    "/api/ping": () =>
      json({ pong: true }, { headers: { "Cache-Control": "no-store" } }),
    "/api": {
      POST: async (req) => {
        const parsedBody: unknown = await req.json();
        const body =
          parsedBody !== null && typeof parsedBody === "object"
            ? (parsedBody as Record<string, unknown>)
            : {};
        if (
          body.mutation === null ||
          typeof body.mutation !== "object" ||
          typeof body.signature !== "string"
        ) {
          return badRequest("Bad Request");
        }

        await app.execute(body as Parameters<typeof app.execute>[0]);
        return json({ status: "accepted" });
      },
    },
    "/api/market": () => json({ price: app.state.price }),
    "/api/tps": {
      GET: async () => {
        const count = await selectRecentMutationCount(TPS_WINDOW_MS);
        return json(count / (TPS_WINDOW_MS / 1000));
      },
    },
    "/api/live-blocks": {
      GET: () => json({ acceptedBatches, includedBlocks }),
    },
    "/api/blocks/:number": {
      GET: async (req) => {
        const number = intParam(req.params.number);
        if (number === undefined) return badRequest("Invalid block number");
        const block = await selectBlock(number);
        if (block === null) {
          return json({ error: "Block not found" }, { status: 404 });
        }
        return json(block);
      },
    },
    "/api/mutations": {
      GET: async (req) => {
        const block = intParam(new URL(req.url).searchParams.get("block"));
        if (block === undefined) {
          return badRequest("block query parameter required (integer)");
        }
        const mutations = await selectMutationsByBlock(block);
        return json(mutations.map(withStatus));
      },
    },
    "/api/mutation": {
      GET: async (req) => {
        const executionIndex = intParam(
          new URL(req.url).searchParams.get("executionIndex"),
        );
        if (executionIndex === undefined) {
          return badRequest(
            "executionIndex query parameter required (integer)",
          );
        }
        const mutation = await selectMutationByExecutionIndex(executionIndex);
        if (mutation === null) {
          return json({ error: "Mutation not found" }, { status: 404 });
        }
        return json(withStatus(mutation));
      },
    },
    "/api/account/:id": {
      GET: async (req) => {
        const account = req.params.id;
        if (!isAccountID(account)) return badRequest("Invalid account ID");
        if (!accountExists(account)) {
          return json({ error: "account not found" }, { status: 404 });
        }
        const mutations = await selectMutationsByAccount(
          account,
          ACCOUNT_MUTATION_HISTORY_LIMIT,
        );
        return json({
          address: account,
          credentials: accountCredentials(account),
          position: position(account),
          mutations: mutations.map(withStatus),
        });
      },
    },
    "/api/position": {
      GET: (req) => {
        const account = new URL(req.url).searchParams.get("account");
        if (!isAccountID(account)) {
          return badRequest("account query parameter required");
        }
        if (!accountExists(account)) {
          return json({ error: "account not found" }, { status: 404 });
        }
        return json(position(account));
      },
    },
    "/*": index,
  },
  development: dev && { hmr: true, console: true },
});

console.log(`perps listening on ${server.url}`);
