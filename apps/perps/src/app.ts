import { isLiquidatable, toFixed } from "perps-sdk";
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

/** The oracle's first price, for a new deployment. */
const START_PRICE = toFixed(3000);
/** How often the oracle moves the price. */
const ORACLE_INTERVAL_MS = Number(optionalEnv("ORACLE_INTERVAL_MS") ?? 1000);
/** The largest fraction the price moves by in one step. */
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
  // Each batch moves the price first, so its trades fill at the new price,
  // after the liquidations it causes.
  sequencing: { order: "batch", batchOrder: ["SetPrice", "Deposit", "Trade"] },
  triggers: {
    // Right after each price move, and before anything else executes,
    // liquidate every position the new price put below maintenance margin.
    // It checks every trader, which holds up the batch for longer as traders
    // join: a real exchange would index the positions near liquidation.
    SetPrice: ({ state }) => {
      const liquidations = [];
      for (let i = 0; i < state.traders.length; i++) {
        const account = state.traders[i]!;
        if (isLiquidatable(state.accounts[account]!, state.price)) {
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

/** Moves the price by a random step of at most `ORACLE_VOLATILITY`. */
function nextPrice(price: bigint): bigint {
  if (price <= 0n) return START_PRICE;
  const step = (Math.random() * 2 - 1) * ORACLE_VOLATILITY;
  return (price * toFixed(1 + step)) / toFixed(1);
}

/**
 * A stand-in for a real price feed: a random walk from the current price. The
 * params are a function of state, so each step starts from the price as the
 * step executes.
 */
async function runOracle() {
  while (true) {
    try {
      await app.executePrivileged("SetPrice", (state) => ({
        price: nextPrice(state.price),
      }));
    } catch (error) {
      console.error("Failed to move the price", error);
    }
    await Bun.sleep(ORACLE_INTERVAL_MS);
  }
}

void runOracle();
