import { formatPrice, fromFixed, MARKETS, type PerpsManifest } from "perps-sdk";
import { decodePermissions } from "typewriter/client";
import { MutationDescription } from "../components/MutationDescription";
import { useAccount } from "../hooks/useAccount";
import { useManifest } from "../hooks/useManifest";
import { Link, useMatch } from "../lib/router";

const KEY_TYPE_LABELS = ["P256", "WebAuthnP256", "Secp256k1"] as const;

const ALL_PERMISSIONS = (1n << 256n) - 1n;

const KEY_COLUMNS = ["type", "permissions", "expiry", "publicKey"];
const POSITION_COLUMNS = ["market", "size", "entry", "pnl", "liq. price"];
const MUTATION_COLUMNS = ["index", "block", "status", "description"];

const linkClass = "text-blue-500 hover:underline";

function shortHex(hex: string) {
  return `${hex.slice(0, 10)}...${hex.slice(-8)}`;
}

function displayPublicKey(keyType: number, publicKey: string) {
  if (keyType === 2) return shortHex(`0x${publicKey.slice(-40)}`);
  return shortHex(publicKey);
}

function formatExpiry(expiry: number) {
  if (expiry === 0) return "no expiry";
  const now = Math.floor(Date.now() / 1000);
  if (expiry < now) return "expired";
  return new Date(expiry * 1000).toISOString();
}

function formatPermissions(
  manifest: PerpsManifest | undefined,
  permissions: bigint,
) {
  if (permissions === 0n) return "none";
  if (permissions === ALL_PERMISSIONS) return "all";
  if (manifest === undefined) return "...";
  const names = decodePermissions(manifest, permissions);
  return names.join(", ") || `0x${permissions.toString(16)}`;
}

function usd(amount: bigint) {
  return `$${fromFixed(amount).toFixed(2)}`;
}

export function AccountPage() {
  const match = useMatch<"id">("/account/:id");
  const idOrAddress = match?.params.id;
  const query = useAccount(idOrAddress);
  const account = query.data;
  const { data: manifest } = useManifest();

  return (
    <div className="min-h-screen w-full flex flex-col">
      <section className="w-full border-b p-4 flex flex-col gap-2">
        <h2 className="text-2xl font-bold">Account</h2>
        <code>id: {account?.address ?? "..."}</code>
      </section>

      <section className="w-full p-4">
        <h2 className="text-2xl font-bold mb-4">Positions</h2>
        <code className="block mb-4">
          collateral: {account ? usd(account.position.collateral) : "..."} ·
          equity: {account ? usd(account.position.equity) : "..."}
        </code>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b">
              {POSITION_COLUMNS.map((col) => (
                <th key={col} className="text-left py-2 pr-6">
                  <code>{col}</code>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {account
              ? MARKETS.map(({ id, name }) => {
                  const position = account.position.positions[id]!;
                  const open = position.size !== 0n;
                  return (
                    <tr key={name} className="border-b last:border-0">
                      <td className="py-2 pr-6">
                        <code>{name}</code>
                      </td>
                      <td className="py-2 pr-6">
                        <code>{fromFixed(position.size).toFixed(4)}</code>
                      </td>
                      <td className="py-2 pr-6">
                        <code>
                          {open ? formatPrice(position.entryPrice) : "—"}
                        </code>
                      </td>
                      <td className="py-2 pr-6">
                        <code>{open ? usd(position.pnl) : "—"}</code>
                      </td>
                      <td className="py-2 pr-6">
                        <code>
                          {position.liquidationPrice === null
                            ? "—"
                            : formatPrice(position.liquidationPrice)}
                        </code>
                      </td>
                    </tr>
                  );
                })
              : null}
          </tbody>
        </table>
      </section>

      <section className="w-full p-4">
        <h2 className="text-2xl font-bold mb-4">
          Credentials ({account?.credentials.length ?? 0})
        </h2>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b">
              {KEY_COLUMNS.map((col) => (
                <th key={col} className="text-left py-2 pr-6">
                  <code>{col}</code>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {account && account.credentials.length === 0 ? (
              <tr>
                <td
                  colSpan={KEY_COLUMNS.length}
                  className="py-2 pr-6 text-muted-foreground"
                >
                  <code>No credentials</code>
                </td>
              </tr>
            ) : (
              account?.credentials.map((k) => (
                <tr key={k.publicKey} className="border-b last:border-0">
                  <td className="py-2 pr-6">
                    <code>{KEY_TYPE_LABELS[k.keyType]}</code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>{formatPermissions(manifest, k.permissions)}</code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>{formatExpiry(k.expiration)}</code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>{displayPublicKey(k.keyType, k.publicKey)}</code>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="w-full p-4">
        <h2 className="text-2xl font-bold mb-4">
          Messages ({account?.mutations.length ?? 0})
        </h2>
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b">
              {MUTATION_COLUMNS.map((col) => (
                <th key={col} className="text-left py-2 pr-6">
                  <code>{col}</code>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {account && account.mutations.length === 0 ? (
              <tr>
                <td
                  colSpan={MUTATION_COLUMNS.length}
                  className="py-2 pr-6 text-muted-foreground"
                >
                  <code>No messages</code>
                </td>
              </tr>
            ) : (
              account?.mutations.map((m) => (
                <tr
                  key={m.execution_index.toString()}
                  className="border-b last:border-0"
                >
                  <td className="py-2 pr-6">
                    <code>
                      <Link
                        to={`/mutation/${m.execution_index}`}
                        className={linkClass}
                      >
                        {m.execution_index.toString()}
                      </Link>
                    </code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>
                      {m.block_number != null ? (
                        <Link
                          to={`/block/${m.block_number}`}
                          className={linkClass}
                        >
                          {m.block_number.toString()}
                        </Link>
                      ) : (
                        "..."
                      )}
                    </code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>{m.status}</code>
                  </td>
                  <td className="py-2 pr-6">
                    <code>
                      <MutationDescription mutation={m} />
                    </code>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
