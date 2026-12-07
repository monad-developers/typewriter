import { fromFixed } from "perps-sdk";
import { usePing } from "../hooks/usePing";
import { usePosition } from "../hooks/usePosition";
import { useSignOut } from "../hooks/useSignOut";
import { useStoredAccount } from "../hooks/useStoredAccount";
import { Link } from "../lib/router";

export function Header({ compact = false }: { compact?: boolean }) {
  return (
    <header className="w-full px-6 h-12 flex items-center gap-6 text-sm">
      <Link to="/trade" className="text-blue-500 hover:underline">
        /trade
      </Link>
      <Ping />
      {compact ? null : <HeaderAccountControls />}
    </header>
  );
}

function Ping() {
  const ping = usePing();
  const latency = ping.data;
  const value =
    ping.isError || latency === undefined
      ? ping.isError
        ? "offline"
        : "..."
      : latency < 1
        ? "<1 ms"
        : `${Math.round(latency)} ms`;

  return (
    <span
      className={ping.isError ? "tabular-nums text-red-600" : "tabular-nums"}
      title="Browser-to-server round-trip time, including response download and parsing"
    >
      ping: {value}
    </span>
  );
}

function HeaderAccountControls() {
  const { data: account } = useStoredAccount();
  const signOut = useSignOut();
  const { data: position } = usePosition(account?.accountId);

  return (
    <>
      <span className="flex-1" />
      {account ? (
        <>
          <span>equity: ${fromFixed(position?.equity ?? 0n).toFixed(2)}</span>
          <Link
            to={`/account/${account.accountId}`}
            className="text-blue-500 hover:underline"
          >
            view account
          </Link>
          <button
            type="button"
            onClick={() => signOut.mutate()}
            className="border border-black px-3 py-1 cursor-pointer hover:bg-zinc-50"
          >
            sign out
          </button>
        </>
      ) : (
        <Link to="/trade" className="text-blue-500 hover:underline">
          /trade →
        </Link>
      )}
    </>
  );
}
