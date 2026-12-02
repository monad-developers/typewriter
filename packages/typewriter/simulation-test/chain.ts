import { Deferred, Effect, Schedule, type Scope, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { Hash, Hex } from "ox";
import {
  makeHttpTransport,
  type RpcRequest,
  RpcResponseError,
  type RpcResult,
} from "../src/rpc-transport";
import type { Plan } from "./plan";
import type { Rng } from "./random";
import { deepFreeze } from "./run";

/** What a transaction changed: each account's values before and after. */
export type StateDiff = Record<
  "pre" | "post",
  Record<string, { storage?: Record<string, Hex.Hex> }>
>;

export type Chain = {
  request: <request extends RpcRequest>(
    request: request,
  ) => Effect.Effect<RpcResult<request["method"]>>;
  /**
   * What transaction `transactionHash` changed in block `blockHash`, traced
   * when the block was mined. A later trace replays the block on the state
   * before it, which Anvil drops after a few thousand blocks.
   */
  stateDiff: (
    blockHash: Hex.Hex,
    transactionHash: Hex.Hex,
  ) => StateDiff | undefined;
  /**
   * Answers `request` as a node that saw the chain as it was at `asOfMs`, in
   * virtual time. `undefined` is a block that node does not have, or whose
   * state Anvil dropped in a reorg.
   */
  read: <request extends RpcRequest>(
    request: request,
    asOfMs: number,
    node?: NodeBehavior,
  ) => Effect.Effect<RpcResult<request["method"]> | undefined>;
  /** The first block of the canonical chain in which a transaction zeroed `slot` of `address`. */
  clearedAt: (
    address: Hex.Hex,
    slot: Hex.Hex,
  ) => Effect.Effect<bigint | undefined>;
  /** Mines one block at `atMs`, in virtual time. */
  mine: (atMs: number) => Effect.Effect<void>;
  /**
   * Replaces the last `depth` blocks with `added` new ones at `atMs`, in
   * virtual time. Block 1, where the contract is deployed, stays. Returns the
   * hashes of the blocks it replaced, and of the transactions it dropped.
   */
  reorg: (
    depth: number,
    added: number,
    atMs: number,
  ) => Effect.Effect<{ replaced: Hex.Hex[]; dropped: Hex.Hex[] }>;
};

type Block = {
  number: Hex.Hex;
  hash: Hex.Hex;
  parentHash: Hex.Hex;
  transactions: { hash: Hex.Hex; from: Hex.Hex }[];
};

type Receipt = {
  transactionHash: Hex.Hex;
  blockHash: Hex.Hex;
  logs: { address: Hex.Hex; topics: Hex.Hex[] }[];
};

/** How a node answers what its view of the chain doesn't settle. */
export type NodeBehavior = {
  /**
   * A log range past the node's head: it fails, as most nodes do, or it
   * answers up to its head, so the logs of the blocks it lacks are missing.
   */
  rangePastHead: "error" | "clamp";
};

type LogFilter = {
  blockHash?: Hex.Hex;
  fromBlock?: Hex.Hex;
  toBlock?: Hex.Hex;
  address?: Hex.Hex | Hex.Hex[];
  topics?: (Hex.Hex | Hex.Hex[] | null)[];
};

/** The index of the block parameter of each method that reads state. */
const STATE_BLOCK_PARAM: Record<string, number | undefined> = {
  eth_call: 1,
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getStorageAt: 2,
  eth_getTransactionCount: 1,
};

/**
 * The third Anvil account. It sends one transaction in the first block of each
 * reorg, with the reorg's count as data, so the new blocks never hash the same
 * as the ones they replace.
 */
const REORG = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

export function makeChain(
  plan: Plan,
  random: Rng,
  /** Traces each block's state diffs, for `stateDiff` and `clearedAt`. */
  trace = true,
): Effect.Effect<
  Chain,
  never,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    // The scope kills Anvil when it closes.
    const anvil = yield* ChildProcess.make(
      "anvil",
      [
        "--network",
        "monad",
        "--port",
        "0",
        "--no-mining",
        // Monad's block gas limit.
        "--gas-limit",
        "200000000",
        "--timestamp",
        String(plan.chain.genesisTimestamp),
      ],
      { stderr: "inherit" },
    ).pipe(Effect.orDie);

    // Read stdout until Anvil exits, so that Anvil does not block on a full pipe.
    const listening = yield* Deferred.make<number>();
    yield* anvil.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const match = /Listening on [\d.]+:(\d+)/.exec(line);
        return match === null
          ? Effect.void
          : Deferred.succeed(listening, Number(match[1]));
      }),
      Effect.andThen(
        Deferred.die(listening, new Error("anvil exited before it listened")),
      ),
      Effect.orDie,
      Effect.forkScoped,
    );
    const port = yield* Deferred.await(listening);

    const transport = makeHttpTransport(`http://127.0.0.1:${port}`);
    const lock = makeFifoLock();

    const retry = Effect.retry({
      schedule: Schedule.exponential("10 millis"),
      times: 5,
      while: (error: unknown) => !(error instanceof RpcResponseError),
    });
    const send = (request: RpcRequest) =>
      transport.request(request).pipe(retry, Effect.orDie);

    /** Answers of requests pinned to a block hash, which never change. */
    const pinned = new Map<string, unknown>();
    /** Answers that change only when Anvil mines, which it does only when asked. */
    const atTip = new Map<string, unknown>();

    const sendCached = (cache: Map<string, unknown>, request: RpcRequest) =>
      Effect.suspend(() => {
        const key = JSON.stringify(request);
        if (cache.has(key)) return Effect.succeed(cache.get(key));
        return send(request).pipe(
          Effect.map((result) => {
            cache.set(key, deepFreeze(result));
            return result;
          }),
        );
      });

    const request = ((request: RpcRequest) =>
      lock(
        request.method === "eth_getTransactionReceipt" ||
          request.method === "eth_getBlockByNumber"
          ? sendCached(atTip, request)
          : send(request),
      )) as Chain["request"];

    const getBlock = (number: Hex.Hex | "latest", full: boolean) =>
      send({
        method: "eth_getBlockByNumber",
        params: [number, full],
      }) as unknown as Effect.Effect<Block>;

    /** Every block Anvil mined, by hash. */
    const blocks = new Map<Hex.Hex, { number: number; parentHash: Hex.Hex }>();
    /** The canonical chain's hashes, by number. */
    const canonical: Hex.Hex[] = [];
    /** The canonical head after each change, in virtual time. */
    const heads: { atMs: number; hash: Hex.Hex; highest: number }[] = [];
    /** The blocks that reorgs replaced, with their receipts, by hash. */
    const orphans = new Map<Hex.Hex, { block: Block; receipts: Receipt[] }>();
    /** The replaced blocks that each transaction was in, by its hash. */
    const orphanedIn = new Map<Hex.Hex, Hex.Hex[]>();

    /** The highest head so far, which a reorg that shortens the chain lowers. */
    let highest = 0;

    const record = (block: Block) => {
      const number = Number(block.number);
      blocks.set(block.hash, { number, parentHash: block.parentHash });
      canonical.length = number;
      canonical.push(block.hash);
      highest = Math.max(highest, number);
      atTip.clear();
    };

    const genesis = yield* getBlock("0x0", false);
    record(genesis);
    heads.push({ atMs: Number.NEGATIVE_INFINITY, hash: genesis.hash, highest });

    /** The canonical head at `asOfMs`. */
    const headAt = (asOfMs: number) => {
      let low = 0;
      let high = heads.length;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (heads[mid]!.atMs <= asOfMs) low = mid;
        else high = mid;
      }
      return heads[low]!;
    };

    /** The hash of block `number` on the chain that ends at `head`. */
    const hashAt = (head: Hex.Hex, number: number) => {
      let hash = head;
      while (true) {
        const block = blocks.get(hash)!;
        if (number > block.number) return undefined;
        if (canonical[block.number] === hash) return canonical[number];
        if (number === block.number) return hash;
        hash = block.parentHash;
      }
    };

    const read = ((
      request: RpcRequest,
      asOfMs: number,
      node: NodeBehavior = { rangePastHead: "error" },
    ) =>
      lock(
        Effect.gen(function* () {
          const { hash: head, highest: highestSeen } = headAt(asOfMs);
          const seen = (hash: Hex.Hex) => {
            const block = blocks.get(hash);
            return block !== undefined && hashAt(head, block.number) === hash;
          };
          const blockByHash = (hash: Hex.Hex, full: boolean) => {
            const orphan = orphans.get(hash);
            if (orphan === undefined) {
              return sendCached(pinned, {
                method: "eth_getBlockByHash",
                params: [hash, full],
              });
            }
            return Effect.succeed(
              full
                ? orphan.block
                : {
                    ...orphan.block,
                    transactions: orphan.block.transactions.map(
                      ({ hash }) => hash,
                    ),
                  },
            );
          };
          const params = (request.params ?? []) as unknown[];

          switch (request.method) {
            // A node that has a transaction, or its nonce used, answers so.
            case "eth_sendRawTransaction":
              return yield* transport.request(request).pipe(
                retry,
                Effect.catchIf(
                  (error) =>
                    error instanceof RpcResponseError &&
                    /already imported|nonce too low/.test(
                      String(error.error.message),
                    ),
                  () =>
                    Effect.succeed(Hash.keccak256((params as [Hex.Hex])[0])),
                ),
                Effect.orDie,
              );
            case "eth_blockNumber":
              return Hex.fromNumber(blocks.get(head)!.number);
            case "eth_getBlockByNumber": {
              const [tag, full] = params as [string, boolean];
              if (tag === "finalized") {
                const number = Math.max(
                  0,
                  highestSeen - plan.chain.finalizedBlockDepth,
                );
                return yield* blockByHash(hashAt(head, number)!, full);
              }
              if (tag !== "latest" && !tag.startsWith("0x")) {
                return yield* send(request);
              }
              const hash = tag === "latest" ? head : hashAt(head, Number(tag));
              return hash === undefined ? null : yield* blockByHash(hash, full);
            }
            case "eth_getBlockByHash": {
              const [hash, full] = params as [Hex.Hex, boolean];
              return seen(hash) ? yield* blockByHash(hash, full) : null;
            }
            case "eth_getLogs": {
              const [filter] = params as [LogFilter];
              if (filter.blockHash === undefined) {
                return yield* logRange(filter, head, node);
              }
              if (!seen(filter.blockHash)) return undefined;
              const orphan = orphans.get(filter.blockHash);
              if (orphan === undefined)
                return yield* sendCached(pinned, request);
              return orphan.receipts
                .flatMap(({ logs }) => logs)
                .filter((log) => matches(filter, log));
            }
            // A node knows a transaction once it has a block with it.
            case "eth_getTransactionByHash": {
              const [hash] = params as [Hex.Hex];
              const transaction = (yield* send(request)) as {
                blockHash: Hex.Hex | null;
              } | null;
              if (transaction === null || transaction.blockHash === null) {
                return transaction;
              }
              if (seen(transaction.blockHash)) return transaction;
              const blockHash = orphanedIn.get(hash)?.find(seen);
              if (blockHash === undefined) return null;
              const { block } = orphans.get(blockHash)!;
              return {
                ...transaction,
                blockHash,
                blockNumber: block.number,
                transactionIndex: Hex.fromNumber(
                  block.transactions.findIndex(
                    (transaction) => transaction.hash === hash,
                  ),
                ),
              };
            }
            case "eth_getTransactionReceipt": {
              const [hash] = params as [Hex.Hex];
              const receipt = (yield* sendCached(
                atTip,
                request,
              )) as Receipt | null;
              if (receipt !== null && seen(receipt.blockHash)) return receipt;
              const blockHash = orphanedIn.get(hash)?.find(seen);
              if (blockHash === undefined) return null;
              return orphans
                .get(blockHash)!
                .receipts.find(
                  ({ transactionHash }) => transactionHash === hash,
                );
            }
          }

          const index = STATE_BLOCK_PARAM[request.method];
          if (index === undefined || params[index] === "pending") {
            return yield* send(request);
          }
          const block = (params[index] ?? "latest") as
            | string
            | { blockHash: Hex.Hex }
            | { blockNumber: Hex.Hex };
          const hash =
            block === "latest"
              ? head
              : typeof block === "string"
                ? hashAt(head, Number(block))
                : "blockHash" in block
                  ? seen(block.blockHash)
                    ? block.blockHash
                    : undefined
                  : hashAt(head, Number(block.blockNumber));
          if (hash === undefined) return undefined;
          // Anvil keeps no state for a block that a reorg replaced. A node
          // answers a tag or a number at a block of its own, so one on an old
          // fork answers at the newest block that fork shares with Anvil's.
          // By hash, it has no such block to answer at.
          let at = hash;
          if (typeof block === "string" || "blockNumber" in block) {
            while (orphans.has(at)) at = blocks.get(at)!.parentHash;
          } else if (orphans.has(at)) return undefined;
          const answered = [...params];
          answered[index] = { blockHash: at };
          return yield* sendCached(pinned, {
            ...request,
            params: answered,
          } as RpcRequest);
        }),
      )) as Chain["read"];

    /**
     * The logs of a range of blocks on the chain that ends at `head`, as a
     * node with that head answers.
     */
    const logRange = (
      filter: LogFilter,
      head: Hex.Hex,
      node: NodeBehavior,
    ): Effect.Effect<unknown[] | undefined> =>
      Effect.gen(function* () {
        const { fromBlock, toBlock } = filter;
        if (!fromBlock?.startsWith("0x") || !toBlock?.startsWith("0x")) {
          return (yield* send({
            method: "eth_getLogs",
            params: [filter],
          } as RpcRequest)) as unknown[];
        }
        const headNumber = blocks.get(head)!.number;
        const from = Number(fromBlock);
        let to = Number(toBlock);
        if (to > headNumber) {
          if (node.rangePastHead === "error") return undefined;
          to = headNumber;
        }
        if (from > to) return [];
        type Log = {
          blockHash: Hex.Hex;
          blockNumber: Hex.Hex;
          logIndex: Hex.Hex;
        };
        // Anvil has the canonical blocks; a node on another fork has some
        // that a reorg replaced.
        const tip = Math.min(to, canonical.length - 1);
        const logs =
          from > tip
            ? []
            : (
                (yield* send({
                  method: "eth_getLogs",
                  params: [
                    {
                      ...filter,
                      fromBlock: Hex.fromNumber(from),
                      toBlock: Hex.fromNumber(tip),
                    },
                  ],
                } as RpcRequest)) as Log[]
              ).filter(
                (log) =>
                  hashAt(head, Number(log.blockNumber)) === log.blockHash,
              );
        for (let number = from; number <= to; number++) {
          const orphan = orphans.get(hashAt(head, number)!);
          if (orphan === undefined) continue;
          logs.push(
            ...(orphan.receipts
              .flatMap(({ logs }) => logs)
              .filter((log) => matches(filter, log)) as unknown as Log[]),
          );
        }
        return logs.sort(
          (a, b) =>
            Number(a.blockNumber) - Number(b.blockNumber) ||
            Number(a.logIndex) - Number(b.logIndex),
        );
      });

    /** By block hash, then transaction hash, lowercase. */
    const stateDiffs = new Map<string, StateDiff>();
    const stateDiffKey = (blockHash: Hex.Hex, transactionHash: Hex.Hex) =>
      `${blockHash}:${transactionHash}`.toLowerCase();
    /** The blocks that zeroed each slot, by address and slot, lowercase. */
    const clears = new Map<string, Hex.Hex[]>();

    // Mines one block and traces its transactions, while Anvil still has the
    // state before it.
    const mineBlock = (atMs: number) =>
      Effect.gen(function* () {
        // `PublicRpcSchema` does not include Anvil methods. Anvil takes whole
        // seconds, so blocks in the same second share a timestamp.
        yield* send({
          method: "evm_mine",
          params: [{ timestamp: Math.floor(atMs / 1000), blocks: 1 }],
        } as unknown as RpcRequest);
        const block = yield* getBlock("latest", false);
        record(block);
        for (const hash of (trace
          ? block.transactions
          : []) as unknown as Hex.Hex[]) {
          // `PublicRpcSchema` does not include `debug_traceTransaction`.
          const diff = (yield* send({
            method: "debug_traceTransaction",
            params: [
              hash,
              { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
            ],
          } as unknown as RpcRequest)) as unknown as StateDiff;
          stateDiffs.set(stateDiffKey(block.hash, hash), diff);
          for (const [address, { storage = {} }] of Object.entries(diff.pre)) {
            const post = diff.post[address]?.storage ?? {};
            for (const [slot, value] of Object.entries(storage)) {
              if (BigInt(value) === 0n || BigInt(post[slot] ?? 0) !== 0n)
                continue;
              const key = `${address}:${slot}`.toLowerCase();
              clears.set(key, [...(clears.get(key) ?? []), block.hash]);
            }
          }
        }
        return block.hash;
      });

    const stateDiff = (blockHash: Hex.Hex, transactionHash: Hex.Hex) =>
      stateDiffs.get(stateDiffKey(blockHash, transactionHash));

    const clearedAt = (address: Hex.Hex, slot: Hex.Hex) =>
      lock(
        Effect.sync(() => {
          let first: number | undefined;
          for (const hash of clears.get(`${address}:${slot}`.toLowerCase()) ??
            []) {
            const { number } = blocks.get(hash)!;
            if (
              canonical[number] === hash &&
              (first === undefined || number < first)
            ) {
              first = number;
            }
          }
          return first === undefined ? undefined : BigInt(first);
        }),
      );

    const mine = (atMs: number) =>
      lock(
        Effect.gen(function* () {
          const hash = yield* mineBlock(atMs);
          heads.push({ atMs, hash, highest });
        }),
      );

    let reorgs = 0;

    // A node puts the transactions of replaced blocks back in its pool, unless
    // it drops them. Anvil drops them, so they are sent again. Once a sender's
    // transaction is dropped, so are its later ones, whose nonces follow it.
    // Each one it keeps lands in a new block, or stays in the pool for the
    // block after them, in a shuffled order. Anvil holds a transaction whose
    // nonce is ahead until the one before it arrives.
    const reorg = (depth: number, added: number, atMs: number) =>
      lock(
        Effect.gen(function* () {
          const head = canonical.length - 1;
          // The runtime finalized every block `finalizedBlockDepth` below the
          // highest head, even if a reorg has since shortened the chain.
          const replaced = Math.min(
            depth,
            head - 1,
            head - highest + plan.chain.finalizedBlockDepth,
          );
          if (replaced <= 0) return { replaced: [], dropped: [] };

          const hashes: Hex.Hex[] = [];
          const orphaned: { hash: Hex.Hex; from: string; raw: Hex.Hex }[] = [];
          for (let number = head - replaced + 1; number <= head; number++) {
            const block = yield* getBlock(Hex.fromNumber(number), true);
            const receipts = (yield* send({
              method: "eth_getBlockReceipts",
              params: [block.number],
            } as unknown as RpcRequest)) as unknown as Receipt[];
            orphans.set(block.hash, { block, receipts });
            hashes.push(block.hash);
            for (const { hash, from } of block.transactions) {
              orphanedIn.set(hash, [
                ...(orphanedIn.get(hash) ?? []),
                block.hash,
              ]);
              const raw = (yield* send({
                method: "eth_getRawTransactionByHash",
                params: [hash],
              } as unknown as RpcRequest)) as Hex.Hex;
              orphaned.push({ hash, from: from.toLowerCase(), raw });
            }
          }

          yield* send({
            method: "anvil_rollback",
            params: [replaced],
          } as unknown as RpcRequest);
          const dropped: Hex.Hex[] = [];
          const droppedFrom = new Set<string>();
          const slots = Array.from({ length: added + 1 }, (): Hex.Hex[] => []);
          for (const { hash, from, raw } of orphaned) {
            // A new marker takes the nonce of the first replaced one.
            if (from === REORG.toLowerCase()) continue;
            if (droppedFrom.has(from) || random.bool(plan.chain.dropRate)) {
              droppedFrom.add(from);
              dropped.push(hash);
              continue;
            }
            random.pick(slots).push(raw);
          }
          const sendAll = (raws: Hex.Hex[]) =>
            Effect.forEach(
              random.shuffle(raws),
              (raw) =>
                transport
                  .request({ method: "eth_sendRawTransaction", params: [raw] })
                  .pipe(
                    retry,
                    // A node drops a transaction once the base fee rises past its fee cap.
                    Effect.catchIf(
                      (error) =>
                        error instanceof RpcResponseError &&
                        String(error.error.message).includes("base fee"),
                      () => Effect.void,
                    ),
                    Effect.orDie,
                  ),
              { discard: true },
            );
          yield* send({
            method: "eth_sendTransaction",
            params: [
              {
                from: REORG,
                to: REORG,
                data: Hex.fromNumber(++reorgs, { size: 32 }),
              },
            ],
          });
          let hash = genesis.hash;
          for (let i = 0; i < added; i++) {
            yield* sendAll(slots[i]!);
            hash = yield* mineBlock(atMs);
          }
          yield* sendAll(slots[added]!);
          heads.push({ atMs, hash, highest });
          return { replaced: hashes, dropped };
        }),
      );

    return { request, read, stateDiff, clearedAt, mine, reorg };
  });
}

function matches(
  { address, topics = [] }: LogFilter,
  log: { address: Hex.Hex; topics: Hex.Hex[] },
) {
  const has = (wanted: Hex.Hex | Hex.Hex[], value: Hex.Hex | undefined) =>
    [wanted].flat().some((w) => w.toLowerCase() === value?.toLowerCase());
  return (
    (address === undefined || has(address, log.address)) &&
    topics.every((topic, i) => topic === null || has(topic, log.topics[i]))
  );
}

/**
 * Runs effects one at a time, in the order they ask. Effect's `Semaphore` frees
 * a permit before it wakes the next waiter, so a caller that asks in between
 * goes first, and whether one does depends on wall-clock time.
 */
function makeFifoLock() {
  const waiters: (() => void)[] = [];
  let held = false;
  const acquire = Effect.callback<void>((resume) => {
    if (!held) {
      held = true;
      resume(Effect.void);
      return;
    }
    const waiter = () => resume(Effect.void);
    waiters.push(waiter);
    return Effect.sync(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
    });
  });
  const release = Effect.sync(() => {
    const next = waiters.shift();
    if (next === undefined) held = false;
    else next();
  });
  return <a, e, r>(effect: Effect.Effect<a, e, r>) =>
    Effect.acquireUseRelease(
      acquire,
      () => effect,
      () => release,
    );
}
