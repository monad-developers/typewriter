import {
  formatPrice,
  fromFixed,
  MARKETS,
  MAX_LEVERAGE,
  toFixed,
} from "perps-sdk";
import { useState } from "react";
import { useMarket } from "../hooks/useMarket";
import { usePosition } from "../hooks/usePosition";
import { useSignedMutation } from "../hooks/useSignedMutation";
import { useStoredAccount } from "../hooks/useStoredAccount";

const LIMIT = Number(MAX_LEVERAGE);

const COLUMNS = [
  "market",
  "price",
  "position",
  "entry",
  "pnl",
  "leverage",
  "liq. price",
  "long",
  "short",
  "",
] as const;

const usd = (amount: bigint) => `$${fromFixed(amount).toFixed(2)}`;

/** Rounds down, so a "max" size is one the contract accepts. */
const floor4 = (value: number) => Math.floor(value * 1e4) / 1e4;

function tradeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Trade failed";
  return message.includes("InsufficientMargin")
    ? `Not enough equity for that size: total leverage can be at most ${LIMIT}x.`
    : message;
}

/** A size typed into an input, or `undefined` if it isn't one. */
function parseSize(text: string): number | undefined {
  const size = Number(text);
  return text !== "" && Number.isFinite(size) && size > 0 ? size : undefined;
}

function formatLeverage(leverage: number) {
  return Number.isFinite(leverage) ? `${leverage.toFixed(1)}x` : "∞";
}

/** Red over the limit, amber close to it. */
function leverageClass(leverage: number) {
  if (leverage > LIMIT) return "text-red-700";
  if (leverage > LIMIT * 0.8) return "text-amber-700";
  return "";
}

/** The trade being typed: one input at a time. */
type Draft = { market: number; sign: 1 | -1; text: string };

export function Market() {
  const { data: account } = useStoredAccount();
  const { data: market } = useMarket();
  const { data: position } = usePosition(account?.accountId);
  const trade = useSignedMutation("Trade");
  const [draft, setDraft] = useState<Draft | null>(null);

  // A trade fills at the oracle price, so it leaves equity unchanged, and the
  // contract accepts it if the positions are then worth at most 50x equity.
  const equity = position ? fromFixed(position.equity) : 0;
  const prices = MARKETS.map(({ id }) =>
    market ? fromFixed(market.prices[id]!) : 0,
  );
  const units = MARKETS.map(({ id }) =>
    position ? fromFixed(position.positions[id]!.size) : 0,
  );
  const values = units.map((u, id) => Math.abs(u) * prices[id]!);
  const leverageOf = (value: number) =>
    value === 0 ? 0 : equity <= 0 ? Number.POSITIVE_INFINITY : value / equity;
  const totalValue = values.reduce((sum, value) => sum + value, 0);

  // The draft trade's market value and the total after it.
  const draftSize = draft ? parseSize(draft.text) : undefined;
  const projectedValues = values.map((value, id) =>
    draft && draftSize !== undefined && draft.market === id
      ? Math.abs(units[id]! + draft.sign * draftSize) * prices[id]!
      : value,
  );
  const projectedTotal = projectedValues.reduce((sum, value) => sum + value, 0);
  const draftAllowed =
    draftSize !== undefined && leverageOf(projectedTotal) <= LIMIT;

  /** The largest size a side of a market allows now. */
  const maxSize = (id: number, sign: 1 | -1) => {
    const price = prices[id]!;
    if (price <= 0 || equity <= 0) return 0;
    const room = LIMIT * equity - (totalValue - values[id]!);
    return floor4(Math.max(0, room / price - sign * units[id]!));
  };

  const submit = () => {
    if (!draft || draftSize === undefined || !draftAllowed) return;
    trade.mutate(
      {
        market: BigInt(draft.market),
        size: toFixed(draft.sign * draftSize),
      },
      { onSuccess: () => setDraft(null) },
    );
  };

  const totalPnl =
    position?.positions.reduce((sum, { pnl }) => sum + pnl, 0n) ?? 0n;

  return (
    <div className="flex flex-col gap-2">
      <table className="w-full border-collapse">
        <thead>
          <tr className="h-10">
            {COLUMNS.map((col) => (
              <th
                key={col || "close"}
                className="text-left px-3 align-middle whitespace-nowrap border-b"
              >
                <code>{col}</code>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {MARKETS.map(({ id, name }) => {
            const held = position?.positions[id];
            const size = held?.size ?? 0n;
            const hasPosition = size !== 0n;
            const isDraft = draft?.market === id && draftSize !== undefined;
            const inputFor = (sign: 1 | -1) => {
              const active = draft?.market === id && draft.sign === sign;
              return (
                <SizeInput
                  value={active ? draft.text : ""}
                  max={maxSize(id, sign)}
                  blocked={active && draftSize !== undefined && !draftAllowed}
                  onChange={(text) => setDraft({ market: id, sign, text })}
                  onSubmit={submit}
                  disabled={trade.isPending}
                />
              );
            };
            return (
              <tr key={name} className="h-10 border-b">
                <Cell>{name}</Cell>
                <Cell>{market ? formatPrice(market.prices[id]!) : "—"}</Cell>
                <Cell
                  className={
                    size > 0n
                      ? "text-green-700"
                      : size < 0n
                        ? "text-red-700"
                        : ""
                  }
                >
                  {units[id]!.toFixed(4)}
                </Cell>
                <Cell>
                  {hasPosition && held ? formatPrice(held.entryPrice) : "—"}
                </Cell>
                <Cell className={pnlClass(held?.pnl ?? 0n)}>
                  {hasPosition && held ? usd(held.pnl) : "—"}
                </Cell>
                <Cell
                  className={
                    isDraft ? leverageClass(leverageOf(projectedTotal)) : ""
                  }
                >
                  {isDraft ? (
                    <>
                      {formatLeverage(leverageOf(values[id]!))} →{" "}
                      {formatLeverage(leverageOf(projectedValues[id]!))}
                    </>
                  ) : hasPosition ? (
                    formatLeverage(leverageOf(values[id]!))
                  ) : (
                    "—"
                  )}
                </Cell>
                <Cell>
                  {held?.liquidationPrice != null
                    ? formatPrice(held.liquidationPrice)
                    : "—"}
                </Cell>
                <Cell>{inputFor(1)}</Cell>
                <Cell>{inputFor(-1)}</Cell>
                <Cell>
                  <button
                    type="button"
                    disabled={!hasPosition || trade.isPending}
                    onClick={() =>
                      trade.mutate({ market: BigInt(id), size: -size })
                    }
                    className="border border-black px-3 h-7 text-sm cursor-pointer hover:bg-zinc-50 disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    close
                  </button>
                </Cell>
              </tr>
            );
          })}
          <tr className="h-10 font-semibold">
            <Cell>total</Cell>
            <Cell>{""}</Cell>
            <Cell>{""}</Cell>
            <Cell>{""}</Cell>
            <Cell className={pnlClass(totalPnl)}>{usd(totalPnl)}</Cell>
            <Cell className={leverageClass(leverageOf(projectedTotal))}>
              {draftSize !== undefined ? (
                <>
                  {formatLeverage(leverageOf(totalValue))} →{" "}
                  {formatLeverage(leverageOf(projectedTotal))}
                </>
              ) : (
                formatLeverage(leverageOf(totalValue))
              )}
              <span className="text-zinc-400 font-normal"> / {LIMIT}x</span>
            </Cell>
            <Cell>{""}</Cell>
            <Cell>{""}</Cell>
            <Cell>{""}</Cell>
            <Cell>{""}</Cell>
          </tr>
        </tbody>
      </table>
      <p className="px-3 text-xs text-zinc-500">
        Trades fill at the oracle price. All markets share your equity: a trade
        can take total leverage up to {LIMIT}x, and an account over {LIMIT}x is
        liquidated as soon as the price moves there.
      </p>
      {trade.isError ? (
        <p className="px-3 text-sm text-red-600">{tradeError(trade.error)}</p>
      ) : null}
    </div>
  );
}

function pnlClass(pnl: bigint) {
  return pnl > 0n ? "text-green-700" : pnl < 0n ? "text-red-700" : "";
}

function Cell({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <td className={`px-3 align-middle whitespace-nowrap ${className}`}>
      <code>{children}</code>
    </td>
  );
}

function SizeInput({
  value,
  max,
  blocked,
  onChange,
  onSubmit,
  disabled,
}: {
  value: string;
  max: number;
  /** Over the leverage limit, so Enter does nothing. */
  blocked: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled: boolean;
}) {
  return (
    <input
      type="number"
      min={0}
      placeholder={`max ${max} ↵`}
      title={
        blocked
          ? `Over ${LIMIT}x total leverage: this trade would be rejected`
          : `The largest size that keeps total leverage within ${LIMIT}x at the current price`
      }
      aria-invalid={blocked}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !blocked) onSubmit();
      }}
      disabled={disabled}
      className={`w-32 border px-1 font-mono text-sm h-7 placeholder:text-gray-400 disabled:opacity-50 ${
        blocked ? "border-red-600 text-red-700 bg-red-50" : ""
      }`}
    />
  );
}
