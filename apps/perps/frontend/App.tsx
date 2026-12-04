import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { Deposit } from "./components/Deposit";
import { Header } from "./components/Header";
import { LiveBlocks } from "./components/LiveBlocks";
import { Market } from "./components/Market";
import { useDemoSignUp } from "./hooks/useDemoSignUp";
import { usePosition } from "./hooks/usePosition";
import { useSignUp } from "./hooks/useSignUp";
import { useStoredAccount } from "./hooks/useStoredAccount";
import "./index.css";
import { RouterProvider, useMatch } from "./lib/router";
import { AccountPage } from "./pages/AccountPage";
import { BlockPage } from "./pages/BlockPage";
import { MutationPage } from "./pages/MutationPage";

function Auth() {
  const signUp = useSignUp();
  const demoSignUp = useDemoSignUp();
  const isPending = signUp.isPending || demoSignUp.isPending;
  const error = signUp.error ?? demoSignUp.error;

  return (
    <main className="flex-1 flex items-center justify-center">
      <div className="flex flex-col gap-3 items-center">
        <button
          type="button"
          disabled={isPending}
          onClick={() => signUp.mutate()}
          className="px-6 py-2 border border-black text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed w-56"
        >
          {signUp.isPending ? "Creating..." : "Create passkey"}
        </button>
        <button
          type="button"
          disabled={isPending}
          onClick={() => demoSignUp.mutate()}
          className="text-sm text-zinc-500 hover:text-black hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {demoSignUp.isPending ? "Creating..." : "or try the demo"}
        </button>
        {error ? (
          <div className="text-sm text-red-600 max-w-sm text-center">
            {error instanceof Error ? error.message : "Create account failed"}
          </div>
        ) : null}
      </div>
    </main>
  );
}

function TradeRoute() {
  const { data: account, isPending: loading } = useStoredAccount();
  const position = usePosition(account?.accountId);

  if (loading) return <Shell compact />;
  if (!account)
    return (
      <Shell compact>
        <Auth />
      </Shell>
    );
  if (!position.data) return <Shell compact />;
  // Someone with no collateral and no position has nothing to trade with.
  if (position.data.collateral === 0n && position.data.size === 0n) {
    return (
      <Shell compact>
        <main className="flex-1 flex items-center justify-center pt-6">
          <Deposit />
        </main>
      </Shell>
    );
  }
  return (
    <Shell>
      <main className="flex-1 pt-6">
        <Market />
        <LiveBlocks />
      </main>
    </Shell>
  );
}

function Shell({
  children,
  compact = false,
}: {
  children?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className="min-h-screen w-full flex flex-col">
      <Header compact={compact} />
      {children}
    </div>
  );
}

function Routes() {
  const blockMatch = useMatch("/block/:number");
  const mutationMatch = useMatch("/mutation/:executionIndex");
  const accountMatch = useMatch("/account/:id");
  if (blockMatch)
    return (
      <Shell>
        <BlockPage />
      </Shell>
    );
  if (mutationMatch)
    return (
      <Shell>
        <MutationPage />
      </Shell>
    );
  if (accountMatch)
    return (
      <Shell>
        <AccountPage />
      </Shell>
    );
  return <TradeRoute />;
}

export function App() {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider>
        <Routes />
      </RouterProvider>
    </QueryClientProvider>
  );
}

export default App;
