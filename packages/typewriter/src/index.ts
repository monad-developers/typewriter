import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Deferred, Effect, Layer } from "effect";
import { startDevChain } from "./anvil";
import {
  createTypewriterApp,
  type MutationConfig,
  type MutationsConfig,
  type PrivilegedMutationName,
  type RuntimeTriggers,
  type SequencingConfig,
  type SignedMutationName,
  type StorageConfig,
  type TypewriterConfig,
  validateConfig,
} from "./config";
import { layerDatabase } from "./db";
import { loggerLayer } from "./logger";
import { layerRpc } from "./rpc";
import { makeHttpTransport } from "./rpc-transport";
import {
  loadSolidityApp,
  type TypewriterSolidityEntrypoint,
} from "./sol-build";
import {
  createTypewriterEffect,
  type PrivilegedMutationParamsInput,
  type TypewriterEffect,
  type TypewriterTriggers,
} from "./typewriter";
import type {
  BatchListener,
  BlockListener,
  MutationListener,
  On,
  TypewriterMutationInput,
} from "./typewriter-types";

/** A `TypewriterEffect` with Promise and callback APIs, already running. */
export type Typewriter<
  storageConfig extends StorageConfig = StorageConfig,
  mutationsConfig extends MutationsConfig = MutationsConfig,
  sequencingConfig extends SequencingConfig = SequencingConfig,
> = Omit<
  TypewriterEffect<storageConfig, mutationsConfig, sequencingConfig>,
  "execute" | "executePrivileged" | "on" | "program"
> & {
  execute: <const name extends SignedMutationName<mutationsConfig>>(
    submitted: TypewriterMutationInput<mutationsConfig, name>,
  ) => Promise<void>;
  /**
   * Executes a privileged mutation as the scheduler, with no account or
   * signature: the scheduler's authority over the app. Only call it from your
   * own trusted code, never with input a client chose.
   */
  executePrivileged: <
    const name extends PrivilegedMutationName<mutationsConfig>,
  >(
    name: name,
    params: PrivilegedMutationParamsInput<storageConfig, mutationsConfig, name>,
  ) => Promise<void>;
  on: On<sequencingConfig, mutationsConfig, () => void>;
};

export type { EvmError, Spec } from "typewriter-evm";
export { AnvilError } from "./anvil";
export type {
  ResolvedTypewriterMutationConfig,
  TypewriterConfig,
  TypewriterManifest,
} from "./config";
export { MigrationError } from "./db-migrate";
export type { TypewriterMutationSchema } from "./db-schema";
export { DbError } from "./db-transport";
export { DeploymentError } from "./deploy";
export {
  schedulerAddCredentialTypedData,
  schedulerCredentialCalldata,
  schedulerRemoveCredentialTypedData,
  secp256k1SchedulerCredential,
} from "./encoding";
export { BlockNotFoundError, type RpcError, RpcTimeoutError } from "./rpc";
export { NoDataReturnedError } from "./rpc-request";
export {
  RpcHttpError,
  RpcNetworkError,
  RpcResponseError,
  type RpcTransportError,
} from "./rpc-transport";
export type { TypewriterSolidityEntrypoint } from "./sol-build";
export type {
  PrivilegedMutationParamsInput,
  TriggeredMutation,
  TypewriterTriggers,
} from "./typewriter";
export {
  SCHEDULER_ADD_CREDENTIAL_EIP712_TYPES,
  SCHEDULER_REMOVE_CREDENTIAL_EIP712_TYPES,
  SchedulerRole,
  TYPEWRITER_ABI,
  TYPEWRITER_EIP712_DOMAIN,
} from "./typewriter-constants";
export {
  ChainIdMismatchError,
  type CreateTypewriterError,
  EncodeMutationError,
  type ExecuteError,
  type ExecuteMutationError,
  InvalidMutationError,
  MutationHaltedError,
  MutationRevertedError,
  MutationTooLargeError,
  PrivilegedParamsError,
  type ProgramError,
  ProgramStoppedError,
  RelayerBalanceError,
  RestartRequiredError,
  SchedulerCredentialError,
  SignTransactionError,
  TypewriterStoppedError,
  UnknownMutationError,
} from "./typewriter-errors";
export type {
  Account,
  AddCredentialParams,
  Authorization,
  BatchEvent,
  BatchStatus,
  BlockEvent,
  BlockStatus,
  CreateAccountParams,
  Credential,
  ExecuteInput,
  KeyType,
  MutationEvent,
  MutationStatus,
  RemoveCredentialParams,
  SchedulerCredential,
  TypewriterMutation,
  TypewriterMutationInput,
} from "./typewriter-types";
export {
  UnrecoverableReorgError,
  type WatchError,
} from "./watch";

type EntrypointMetadata<entrypoint> =
  entrypoint extends TypewriterSolidityEntrypoint<infer metadata>
    ? metadata
    : unknown;

type EntrypointStorageConfig<entrypoint> =
  EntrypointMetadata<entrypoint> extends {
    readonly storageLayout: infer storage extends StorageConfig;
  }
    ? storage
    : StorageConfig;

type EntrypointMutationsConfig<entrypoint> =
  EntrypointMetadata<entrypoint> extends {
    readonly mutations: infer mutations extends Record<string, MutationConfig>;
  }
    ? mutations
    : MutationsConfig;

export function createTypewriter<
  const entrypoint extends TypewriterSolidityEntrypoint,
  const sequencingConfig extends SequencingConfig = SequencingConfig,
  const dev extends boolean = false,
>(
  entrypoint: entrypoint,
  config: TypewriterConfig<sequencingConfig, dev> & {
    triggers?: TypewriterTriggers<
      EntrypointStorageConfig<entrypoint>,
      EntrypointMutationsConfig<entrypoint>
    >;
  },
): Promise<
  Typewriter<
    EntrypointStorageConfig<entrypoint>,
    EntrypointMutationsConfig<entrypoint>,
    sequencingConfig
  >
> {
  // The runtime calls each trigger with what its type promises.
  const runtimeConfig = config as TypewriterConfig<sequencingConfig, dev> & {
    triggers?: RuntimeTriggers;
  };
  type Result = Typewriter<
    EntrypointStorageConfig<entrypoint>,
    EntrypointMutationsConfig<entrypoint>,
    sequencingConfig
  >;

  const started = Deferred.makeUnsafe<Result>();

  // The typewriter runs as the process's main fiber. SIGINT and SIGTERM
  // interrupt it, so its scope's finalizers stop the program, release the
  // deployment lock and the database, and in `dev` mode drop the schema and
  // stop Anvil, before the process exits. A typewriter that fails to start or
  // stops can't accept mutations, so the process exits rather than serve
  // stale state.
  BunRuntime.runMain(
    Effect.gen(function* () {
      // Check the config before `dev` mode starts Anvil for it.
      yield* Effect.try({
        try: () => validateConfig(runtimeConfig),
        catch: (error) => error,
      });
      const solidityApp = yield* Effect.tryPromise({
        try: () => loadSolidityApp(entrypoint),
        catch: (error) => error,
      });
      const devChain = config.dev === true ? yield* startDevChain() : undefined;
      const app = yield* Effect.try({
        try: () =>
          createTypewriterApp({
            config: runtimeConfig,
            ...solidityApp,
            devChain,
          }),
        catch: (error) => error,
      });
      const [rpcUrl, ...rpcUrls] = app.rpcUrls;
      const services = yield* Layer.build(
        Layer.mergeAll(
          loggerLayer,
          layerRpc([
            makeHttpTransport(rpcUrl),
            ...rpcUrls.map(makeHttpTransport),
          ]),
          layerDatabase(app.database),
        ),
      );
      const typewriter = yield* createTypewriterEffect<
        EntrypointStorageConfig<entrypoint>,
        EntrypointMutationsConfig<entrypoint>,
        sequencingConfig
      >(app).pipe(Effect.provide(services));

      const execute = ((
        submitted: TypewriterMutationInput<
          EntrypointMutationsConfig<entrypoint>
        >,
      ) =>
        Effect.runPromise(
          typewriter.execute(submitted).pipe(Effect.provide(services)),
        )) as Result["execute"];

      const executePrivileged = ((name: string, params: unknown) =>
        Effect.runPromise(
          typewriter
            .executePrivileged(name as never, params as never)
            .pipe(Effect.provide(services)),
        )) as Result["executePrivileged"];

      const on = ((
        event: "mutation" | "batch" | "block",
        cb:
          | MutationListener<EntrypointMutationsConfig<entrypoint>>
          | BatchListener<EntrypointMutationsConfig<entrypoint>>
          | BlockListener<
              sequencingConfig,
              EntrypointMutationsConfig<entrypoint>
            >,
      ) =>
        Effect.runSync(
          // @ts-expect-error `on` is overloaded per event, and this forwards whichever event and listener the caller passed.
          typewriter.on(event, cb),
        )) as Result["on"];

      yield* Deferred.succeed(started, {
        state: typewriter.state,
        accounts: typewriter.accounts,
        schema: typewriter.schema,
        manifest: typewriter.manifest,
        address: typewriter.address,
        isNewDeployment: typewriter.isNewDeployment,
        execute,
        executePrivileged,
        on,
      } as Result);

      return yield* typewriter.program.pipe(Effect.provide(services));
    }).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.flatMap(Deferred.isDone(started), (isStarted) =>
              Effect.logError(
                isStarted ? "Stopped typewriter" : "Failed to start typewriter",
                cause,
              ),
            ),
      ),
      Effect.scoped,
      Effect.provide([loggerLayer, BunServices.layer]),
    ),
    // The log above reports the failure with typewriter's logger.
    { disableErrorReporting: true },
  );

  return Effect.runPromise(Deferred.await(started));
}
