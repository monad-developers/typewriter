import { Data, Effect, Ref } from "effect";
import type {
  ExecuteParams,
  ExecuteResult,
  InitParams,
  JournalIdsParams,
  PrefetchSignaturesParams,
  ReadStorageParams,
  ReadStorageResult,
  Request,
  Response,
  SignatureCacheStats,
} from "./types";

export type {
  AccessList,
  AccountParams,
  BlockParams,
  ExecuteParams,
  ExecuteResult,
  InitParams,
  JournalIdsParams,
  PrefetchSignaturesParams,
  ReadStorageParams,
  ReadStorageResult,
  SignatureCacheStats,
  SignedAuthorization,
  Spec,
} from "./types";

// The native addon is built by `napi build` (see package.json) and always
// staged at the same path regardless of profile: `bun run build` produces a
// release addon, `bun run build:debug` (used by `bun run test`) a debug one.
// Tests and production therefore load the exact same artifact and code path;
// only the compile profile differs, which changes optimization, not behavior.
const NATIVE_PATH = `${import.meta.dir}/../native/typewriter-evm.node`;

type NativeEvmHandle = {
  readonly call: (requestJson: string) => string;
  readonly prefetchSignatures: (paramsJson: string) => number;
  readonly signatureCacheStats: () => string;
};

type NativeAddon = {
  readonly NativeEvm: new (paramsJson: string) => NativeEvmHandle;
};

// -----------------------------------------------------------------------------
// Errors

export class EvmCrashed extends Data.TaggedError("EvmCrashed")<{
  message: string;
  cause?: unknown;
}> {}

export class EvmCallError extends Data.TaggedError("EvmCallError")<{
  method: Request["method"] | "init";
  message: string;
  cause: string;
}> {}

export class EvmProtocolError extends Data.TaggedError("EvmProtocolError")<{
  message: string;
  cause?: unknown;
}> {}

export type EvmError = EvmCrashed | EvmCallError | EvmProtocolError;

// -----------------------------------------------------------------------------
// Public API

export type EVM = {
  readonly execute: (
    params: ExecuteParams,
  ) => Effect.Effect<ExecuteResult, EvmError>;
  readonly readStorage: (
    params: ReadStorageParams,
  ) => Effect.Effect<ReadStorageResult, EvmError>;
  readonly revertJournals: (
    params: JournalIdsParams,
  ) => Effect.Effect<void, EvmError>;
  readonly pruneJournals: (
    params: JournalIdsParams,
  ) => Effect.Effect<void, EvmError>;
  /**
   * Starts checking the signatures `params` predicts on worker threads, so
   * the ecrecover and P256VERIFY calls that match them exactly find their
   * results ready. Gas and results never depend on it: a call that matches
   * nothing runs as usual. Returns how many checks it queued.
   */
  readonly prefetchSignatures: (
    params: PrefetchSignaturesParams,
  ) => Effect.Effect<number>;
  readonly signatureCacheStats: () => SignatureCacheStats;
};

function loadNativeAddon(): NativeAddon {
  try {
    return require(NATIVE_PATH) as NativeAddon;
  } catch (cause) {
    throw new EvmCrashed({
      message:
        `failed to load typewriter-evm native addon at ${NATIVE_PATH}; ` +
        "run `bun run --filter typewriter-evm build:debug` for tests or `bun run --filter typewriter-evm build` for release",
      cause,
    });
  }
}

// Creates one native EVM harness per createEVM. Every method is one
// synchronous native call, which blocks the thread, so the harness only ever
// sees one request at a time without a lock. Nothing in a call suspends, so
// `Effect.runSync` on a call always completes. Keep native methods synchronous:
// an async native method needs calls to be serialized again. The native harness
// is freed when the handle is garbage collected.
export const createEVM = (
  initParams: InitParams,
): Effect.Effect<EVM, EvmCallError> =>
  Effect.gen(function* () {
    const NativeEvm = loadNativeAddon().NativeEvm;
    const native = yield* Effect.try({
      try: () => new NativeEvm(JSON.stringify(initParams)),
      catch: (e) => {
        const cause = e instanceof Error ? e.message : String(e);
        return new EvmCallError({
          method: "init",
          message: `init failed: ${cause}`,
          cause,
        });
      },
    });
    const idCounterRef = yield* Ref.make(1);

    const call = <T>(
      method: Request["method"],
      build: (id: number) => Request,
    ): Effect.Effect<T, EvmError> =>
      Effect.gen(function* () {
        const id = yield* Ref.getAndUpdate(idCounterRef, (n) => n + 1);
        const req = build(id);

        const responseJson = yield* Effect.try({
          try: () => native.call(JSON.stringify(req)),
          catch: (e) =>
            new EvmCrashed({ message: "native call failed", cause: e }),
        });

        const res = yield* Effect.try({
          try: () => JSON.parse(responseJson) as Response,
          catch: (e) =>
            new EvmProtocolError({
              message: `invalid response JSON: ${responseJson}`,
              cause: e,
            }),
        });
        if (res.id !== id) {
          const responseError = res.ok ? undefined : res.error;
          // Mismatches often mean the TypeScript client and native addon
          // are out of sync.
          return yield* new EvmProtocolError({
            message:
              `response id mismatch for ${method}: expected ${id}, got ${res.id}` +
              (responseError === undefined
                ? ""
                : `; response error: ${responseError}`),
          });
        }
        if (!res.ok) {
          return yield* new EvmCallError({
            method,
            message: `${method} failed: ${res.error}`,
            cause: res.error,
          });
        }
        return res.result as T;
      });

    const evm: EVM = {
      execute: (params) =>
        call<ExecuteResult>("execute", (id) => ({
          method: "execute",
          id,
          params,
        })),
      readStorage: (params) =>
        call<ReadStorageResult>("readStorage", (id) => ({
          method: "readStorage",
          id,
          params,
        })),
      revertJournals: (params) =>
        call<unknown>("revertJournals", (id) => ({
          method: "revertJournals",
          id,
          params,
        })).pipe(Effect.asVoid),
      pruneJournals: (params) =>
        call<unknown>("pruneJournals", (id) => ({
          method: "pruneJournals",
          id,
          params,
        })).pipe(Effect.asVoid),
      prefetchSignatures: (params) =>
        Effect.sync(() => native.prefetchSignatures(JSON.stringify(params))),
      signatureCacheStats: () =>
        JSON.parse(native.signatureCacheStats()) as SignatureCacheStats,
    };

    return evm;
  });
