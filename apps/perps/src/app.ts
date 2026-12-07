import { type Account, isOverLeveraged, MARKETS, toFixed } from "perps-sdk";
import { createTypewriter } from "typewriter";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import Perps from "../contracts/src/Perps.sol";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} env var is required`);
  }
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

export const dev = process.env.NODE_ENV !== "production";

export const databaseUrl = requireEnv("DATABASE_URL");

const relayerPrivateKey = optionalEnv("RELAYER_PRIVATE_KEY");

/** How often the oracle moves the prices. */
const ORACLE_INTERVAL_MS = Number(optionalEnv("ORACLE_INTERVAL_MS") ?? 333);
/** The largest fraction a price moves by in one step. */
const ORACLE_VOLATILITY = Number(optionalEnv("ORACLE_VOLATILITY") ?? 0.002);

export const app = await createTypewriter(Perps, {
  dev,
  ...(dev
    ? {}
    : {
        deployment: requireEnv("DEPLOYMENT"),
        root: requireEnv("ROOT_ADDRESS") as Address,
        scheduler: privateKeyToAccount(
          requireEnv("SCHEDULER_PRIVATE_KEY") as Hex,
        ),
        relayer:
          relayerPrivateKey === undefined
            ? undefined
            : privateKeyToAccount(relayerPrivateKey as Hex),
        chainId: Number(requireEnv("CHAIN_ID")),
        rpcUrl: requireEnv("RPC_URL")
          .split(",")
          .map((url) => url.trim()),
      }),
  database: { url: databaseUrl, maxConnections: 25 },
  // Each batch moves the prices first, so its trades fill at the new prices,
  // after the liquidations they cause.
  sequencing: {
    order: "batch",
    batchOrder: ["SetPrices", "Deposit", "Trade"],
  },
  triggers: {
    // Right after each price move, and before anything else executes,
    // liquidate every account the new prices put over 50x leverage. It checks
    // every trader, which holds up the batch for longer as traders join: a
    // real exchange would index the accounts near liquidation.
    SetPrices: ({ state }) => {
      const prices = readPrices(state);
      const liquidations = [];
      for (let i = 0; i < state.traders.length; i++) {
        const account = state.traders[i]!;
        if (isOverLeveraged(readAccount(state, account), prices)) {
          liquidations.push({
            name: "Liquidate" as const,
            params: { account },
          });
        }
      }
      return liquidations;
    },
  },
});

console.log(
  `${app.isNewDeployment ? "Deployed" : "Resumed"} perps at ${app.address} on chain ${app.manifest.chainId}`,
);

type State = typeof app.state;

/** Every market's oracle price, by market ID. */
export function readPrices(state: State): bigint[] {
  return MARKETS.map(({ id }) => state.prices[`${id}`]!);
}

/** An account's collateral and positions. */
export function readAccount(state: State, accountID: Hex): Account {
  const account = state.accounts[accountID]!;
  return {
    collateral: account.collateral,
    positions: MARKETS.map(({ id }) => {
      const { size, entryPrice } = account.positions[`${id}`]!;
      return { size, entryPrice };
    }),
  };
}

/** Moves `price` by a random step of at most `ORACLE_VOLATILITY`. */
function nextPrice(price: bigint, startPrice: number): bigint {
  if (price <= 0n) return toFixed(startPrice);
  const step = (Math.random() * 2 - 1) * ORACLE_VOLATILITY;
  return (price * toFixed(1 + step)) / toFixed(1);
}

/**
 * A stand-in for a real price feed: a random walk from the current prices.
 * The params are a function of state, so each step starts from the prices as
 * the step executes.
 */
async function runOracle() {
  while (true) {
    try {
      await app.executePrivileged("SetPrices", (state) => ({
        prices: MARKETS.map(({ id, startPrice }) =>
          nextPrice(state.prices[`${id}`]!, startPrice),
        ),
      }));
    } catch (error) {
      console.error("Failed to move the prices", error);
    }
    await Bun.sleep(ORACLE_INTERVAL_MS);
  }
}

void runOracle();
