import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { Hex } from "ox";
import { Rpc } from "./rpc";
import { watchChain } from "./watch";

type TestBlock = { number: bigint; hash: Hex.Hex; parentHash: Hex.Hex };

const block = (
  number: bigint,
  name: string,
  parent: TestBlock | undefined,
): TestBlock => ({
  number,
  hash: Hex.padLeft(Hex.fromString(name), 32),
  parentHash: parent?.hash ?? Hex.padLeft("0x", 32),
});

// `1b`, `2b` and `3b` replaced the fork `1a` and `2a`.
const genesis = block(0n, "0", undefined);
const b1a = block(1n, "1a", genesis);
const b2a = block(2n, "2a", b1a);
const b1b = block(1n, "1b", genesis);
const b2b = block(2n, "2b", b1b);
const b3b = block(3n, "3b", b2b);
const canonical = [genesis, b1b, b2b, b3b];
const byHash = new Map(
  [genesis, b1a, b2a, b1b, b2b, b3b].map((block) => [block.hash, block]),
);

const toRpcBlock = ({ number, hash, parentHash }: TestBlock) => ({
  number: Hex.fromNumber(number),
  hash,
  parentHash,
  timestamp: Hex.fromNumber(number),
  transactions: [],
});

// Fails until the watch links catch-up blocks to the head before adding them.
test.failing("a catch-up does not mix a stale view's fork with the chain", async () => {
  // The first poll's head is `2a`, from a provider that lags behind the
  // reorg. Catching up to it, block 1 comes from a provider on the canonical
  // chain and block 2 from the lagging one. Later requests all see `3b`.
  let stale = true;
  const rpc = Rpc.of({
    request: ((request: { method: string; params?: unknown[] }) =>
      Effect.gen(function* () {
        const params = request.params ?? [];
        switch (request.method) {
          case "eth_getBlockByNumber": {
            const [tag] = params as [string];
            if (tag === "finalized") return toRpcBlock(genesis);
            if (tag === "latest") return toRpcBlock(stale ? b2a : b3b);
            const number = Number(BigInt(tag));
            if (number === 2 && stale) {
              stale = false;
              return toRpcBlock(b2a);
            }
            return toRpcBlock(canonical[number]!);
          }
          case "eth_getBlockByHash": {
            const [hash] = params as [Hex.Hex];
            return toRpcBlock(byHash.get(hash)!);
          }
          case "eth_getLogs":
            return [];
        }
        return yield* Effect.die(`unexpected request ${request.method}`);
      })) as never,
    requestEach: () => Effect.die("unexpected requestEach"),
    requestAll: () => Effect.die("unexpected requestAll"),
  });

  const messages = await watchChain({
    fromBlock: { number: genesis.number, hash: genesis.hash },
    pollIntervalMs: 10,
    bufferSize: 16,
    logFilter: { address: Hex.padLeft("0x", 20), selector: "0x00000000" },
  }).pipe(
    Stream.filter(
      (message) => message._tag === "Added" || message._tag === "Removed",
    ),
    Stream.takeUntil(
      (message) => message._tag === "Added" && message.block.hash === b3b.hash,
    ),
    Stream.runCollect,
    Effect.provideService(Rpc, rpc),
    Effect.timeout("5 seconds"),
    Effect.runPromise,
  );

  // `1b` was never replaced, so it is added once and never removed.
  expect(
    Array.from(messages, (message) => [message._tag, message.block.hash]),
  ).toEqual([
    ["Added", b1b.hash],
    ["Added", b2b.hash],
    ["Added", b3b.hash],
  ]);
});
