/**
 * Starts the app in dev mode, against a fresh Anvil and database schema, and
 * drives it over HTTP as a browser and a trader would. Run with `bun smoke`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Secp256k1 } from "ox";
import {
  type PerpsManifest,
  randomNonce,
  secp256k1Signer,
  toFixed,
} from "perps-sdk";
import superjson from "superjson";
import { createAccountMutation } from "typewriter/client";
import type { Hex } from "viem";

let server: Bun.Subprocess<"ignore", "pipe", "inherit">;
let url: string;
let manifest: PerpsManifest;

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(new URL(path, url), {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body:
      body === undefined
        ? undefined
        : JSON.stringify(body, (_, value) =>
            typeof value === "bigint" ? value.toString() : value,
          ),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return superjson.parse(text) as T;
}

type Position = {
  collateral: bigint;
  size: bigint;
  entryPrice: bigint;
  equity: bigint;
  liquidationPrice: bigint | null;
};

const price = async () =>
  (await request<{ price: bigint }>("/api/market")).price;

/** A new account, signed for by its root key, with `deposit` dollars. */
async function trader(deposit: number) {
  const signer = secp256k1Signer(manifest, Secp256k1.randomPrivateKey());
  const create = createAccountMutation(signer);
  await request("/api", await signer.signMutation(create));
  const sign = (
    mutation:
      | { name: "Deposit"; params: { amount: bigint } }
      | { name: "Trade"; params: { size: bigint } },
  ) =>
    signer.signMutation({
      ...mutation,
      accountID: create.accountID,
      credentialID: 0n,
      nonce: randomNonce(),
      expiration: 0,
    });
  await request(
    "/api",
    await sign({ name: "Deposit", params: { amount: toFixed(deposit) } }),
  );
  return {
    id: create.accountID,
    /** Trades `size` units of the asset: long if positive, short if negative. */
    trade: async (size: number) =>
      request(
        "/api",
        await sign({ name: "Trade", params: { size: toFixed(size) } }),
      ),
    position: () =>
      request<Position>(`/api/position?account=${create.accountID}`),
  };
}

/** Polls `check` until it returns a value, or fails after `timeoutMs`. */
async function eventually<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(200);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

beforeAll(async () => {
  server = Bun.spawn(["bun", "src/index.ts"], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...process.env,
      PORT: "0",
      // A fast, volatile oracle, so a leveraged position is liquidated within
      // a few steps.
      ORACLE_INTERVAL_MS: "250",
      ORACLE_VOLATILITY: "0.1",
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  // Read the app's logs for the whole run, so it never blocks on a full pipe,
  // and show them with SMOKE_VERBOSE=1. Startup ends with the line that names
  // the server's URL.
  const started = Promise.withResolvers<string>();
  void (async () => {
    const decoder = new TextDecoder();
    let output = "";
    let listening = false;
    for await (const chunk of server.stdout) {
      if (process.env.SMOKE_VERBOSE) process.stderr.write(chunk);
      if (listening) continue;
      output += decoder.decode(chunk);
      const match = /perps listening on (\S+)/.exec(output);
      if (match) {
        listening = true;
        started.resolve(match[1]!);
      }
    }
    // Does nothing once the app has started.
    started.reject(new Error(`The app exited before it started:\n${output}`));
  })();
  url = await started.promise;
  manifest = await request<PerpsManifest>("/api/manifest");
}, 120_000);

afterAll(async () => {
  // SIGTERM stops dev mode cleanly: it drops the schema and stops Anvil.
  server?.kill("SIGTERM");
  await server?.exited;
});

test("serves the trading UI and its bundle", async () => {
  const html = await (await fetch(url)).text();
  expect(html).toContain('<div id="root">');
  const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
  expect(script).toBeDefined();
  const bundle = await fetch(new URL(script!, url));
  expect(bundle.status).toBe(200);
  expect((await bundle.text()).length).toBeGreaterThan(1000);
});

test("the oracle moves the price", async () => {
  const first = await eventually(async () => {
    const value = await price();
    return value > 0n ? value : undefined;
  }, 10_000);
  await eventually(
    async () => ((await price()) !== first ? true : undefined),
    10_000,
  );
});

test("a trader deposits, trades at the oracle price, and sees it in their history", async () => {
  const alice = await trader(1000);
  expect((await alice.position()).collateral).toBe(toFixed(1000));

  // 0.1 units is well under 1x leverage, so the oracle can't liquidate it.
  await alice.trade(0.1);
  const position = await alice.position();
  expect(position.size).toBe(toFixed(0.1));
  expect(position.entryPrice).toBeGreaterThan(0n);

  // More than 10x leverage is rejected, and the position is unchanged.
  await expect(alice.trade(1000)).rejects.toThrow("InsufficientMargin");
  expect((await alice.position()).size).toBe(toFixed(0.1));

  // Closing the position realizes its profit or loss into collateral.
  await alice.trade(-0.1);
  const closed = await alice.position();
  expect(closed.size).toBe(0n);
  expect(closed.collateral).toBe(closed.equity);

  const account = await request<{ mutations: { execution_index: bigint }[] }>(
    `/api/account/${alice.id}`,
  );
  // Newest first: the closing trade.
  const latest = await request<{ size: bigint }>(
    `/api/mutation?executionIndex=${account.mutations[0]!.execution_index}`,
  );
  expect(latest.size).toBe(toFixed(-0.1));
});

test("a price move liquidates leveraged positions in the same step", async () => {
  // At 9x, a move of about 5.5% against a position liquidates it. One side
  // or the other loses on every move.
  const notional = 9 * 1000;
  const units = notional / (Number(await price()) / 1e6);
  const long = await trader(1000);
  const short = await trader(1000);
  await long.trade(units);
  await short.trade(-units);

  const liquidated = await eventually(async () => {
    for (const account of [long, short]) {
      if ((await account.position()).size === 0n) return account;
    }
    return undefined;
  }, 30_000);

  const history = await eventually(async () => {
    const { mutations } = await request<{ mutations: { account?: Hex }[] }>(
      `/api/account/${liquidated.id}`,
    );
    return mutations.some((mutation) => mutation.account === liquidated.id)
      ? mutations
      : undefined;
  }, 10_000);
  expect(history.length).toBeGreaterThan(0);
}, 60_000);

test("blocks land with the app's settlements", async () => {
  const { includedBlocks } = await eventually(async () => {
    const live = await request<{ includedBlocks: { number: bigint }[] }>(
      "/api/live-blocks",
    );
    return live.includedBlocks.length > 0 ? live : undefined;
  }, 10_000);
  const block = await request<{ number: string }>(
    `/api/blocks/${includedBlocks[0]!.number}`,
  );
  expect(block.number).toBe(includedBlocks[0]!.number.toString());
});
