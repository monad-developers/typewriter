import { fromFixed, MARKET, toFixed } from "perps-sdk";
import { useState } from "react";
import { useMarket } from "../hooks/useMarket";
import { usePosition } from "../hooks/usePosition";
import { useSignedMutation } from "../hooks/useSignedMutation";
import { useStoredAccount } from "../hooks/useStoredAccount";

const COLUMNS = [
  "market",
  "price",
  "position",
  "entry",
  "pnl",
  "equity",
  "liq. price",
  "long",
  "short",
  "",
] as const;

const usd = (amount: bigint) => `$${fromFixed(amount).toFixed(2)}`;

export function Market() {
  const { data: account } = useStoredAccount();
  const { data: market } = useMarket();
  const { data: position } = usePosition(account?.accountId);
  const trade = useSignedMutation("Trade");
  const [longAmount, setLongAmount] = useState("");
  const [shortAmount, setShortAmount] = useState("");

  const submit = (sign: 1 | -1, human: string, clear: () => void) => {
    const size = Number(human);
    if (!Number.isFinite(size) || size <= 0) return;
    trade.mutate({ size: toFixed(sign * size) }, { onSuccess: clear });
  };

  const size = position?.size ?? 0n;
  const hasPosition = size !== 0n;
  const pnl =
    position === undefined ? undefined : position.equity - position.collateral;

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
          <tr className="h-10">
            <Cell>{MARKET}</Cell>
            <Cell>{market ? usd(market.price) : "—"}</Cell>
            <Cell
              className={
                size > 0n ? "text-green-700" : size < 0n ? "text-red-700" : ""
              }
            >
              {fromFixed(size).toFixed(4)}
            </Cell>
            <Cell>
              {hasPosition && position ? usd(position.entryPrice) : "—"}
            </Cell>
            <Cell
              className={
                pnl === undefined || pnl === 0n
                  ? ""
                  : pnl > 0n
                    ? "text-green-700"
                    : "text-red-700"
              }
            >
              {hasPosition && pnl !== undefined ? usd(pnl) : "—"}
            </Cell>
            <Cell>{position ? usd(position.equity) : "—"}</Cell>
            <Cell>
              {position?.liquidationPrice != null
                ? usd(position.liquidationPrice)
                : "—"}
            </Cell>
            <Cell>
              <SizeInput
                value={longAmount}
                onChange={setLongAmount}
                onSubmit={() => submit(1, longAmount, () => setLongAmount(""))}
                disabled={trade.isPending}
              />
            </Cell>
            <Cell>
              <SizeInput
                value={shortAmount}
                onChange={setShortAmount}
                onSubmit={() =>
                  submit(-1, shortAmount, () => setShortAmount(""))
                }
                disabled={trade.isPending}
              />
            </Cell>
            <Cell>
              <button
                type="button"
                disabled={!hasPosition || trade.isPending}
                onClick={() => trade.mutate({ size: -size })}
                className="border border-black px-3 h-7 text-sm cursor-pointer hover:bg-zinc-50 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                close
              </button>
            </Cell>
          </tr>
        </tbody>
      </table>
      <p className="px-3 text-xs text-zinc-500">
        Trades fill at the oracle price, with up to 10x leverage. A position
        whose equity falls below 5% of its value is liquidated as soon as the
        price moves there.
      </p>
      {trade.isError ? (
        <p className="px-3 text-sm text-red-600">
          {trade.error instanceof Error ? trade.error.message : "Trade failed"}
        </p>
      ) : null}
    </div>
  );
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
  onChange,
  onSubmit,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled: boolean;
}) {
  return (
    <input
      type="number"
      min={0}
      placeholder="size ↵"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSubmit();
      }}
      disabled={disabled}
      className="w-20 border px-1 font-mono text-sm h-7 placeholder:text-gray-300 disabled:opacity-50"
    />
  );
}
