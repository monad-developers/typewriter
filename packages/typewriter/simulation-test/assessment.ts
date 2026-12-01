import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { Effect, type Scope } from "effect";
import {
  AbiParameters,
  Address,
  Base64,
  Bytes,
  Hash,
  Hex,
  P256,
  Secp256k1,
} from "ox";
import {
  type Authorization,
  deriveAccountID,
  getAuthorizationPayload,
  KeyType,
  packNonce,
  type TypedMutation,
} from "../src/client";
import type { TypewriterManifest } from "../src/config";
import {
  encodeAuthorizationCalldata,
  encodeEnqueueCalldata,
  encodeMutationCalldata,
  encodeSchedulerCredentials,
  encodeSecp256k1Signature,
  secp256k1SchedulerCredential,
} from "../src/encoding";
import { SchedulerRole } from "../src/typewriter-constants";
import {
  ASSESSMENT_PROJECT,
  type AssessmentMutations,
} from "./assessment-constants";
import type { Chain } from "./chain";
import type { Plan } from "./plan";
import { Rng } from "./random";
import type { Expected } from "./run";
import { TEMPLATES, type Template } from "./templates";

/** The mutations of `Assessment.sol`, without the built-in ones. */
export type AppMutationName = "A" | "B";

export type StepMutationName =
  | AppMutationName
  | "AddCredential"
  | "RemoveCredential";

/**
 * The `enqueue` field that a malformed step leaves empty, so that the
 * contract cannot decode it and no one can execute the step. An empty
 * `mutationData` is signed over, so the authorization holds.
 */
export type Malformation = "authorizationData" | "mutationData";

const MALFORMATIONS: Malformation[] = ["authorizationData", "mutationData"];

export type Manifest = TypewriterManifest<AssessmentMutations>;

/** A signed mutation, shaped as the runtime reports it in its events. */
export type Mutation<
  name extends keyof AssessmentMutations & string = keyof AssessmentMutations &
    string,
> = {
  name: name;
  params: TypedMutation<Manifest, name>["params"];
  authorization: Authorization;
};

/** `mutation` signed with `signature`. */
function withSignature<const name extends keyof AssessmentMutations & string>(
  mutation: TypedMutation<Manifest, name>,
  signature: Hex.Hex,
): Mutation<name> {
  const { name, params, ...fields } = mutation;
  return { name, params, authorization: { ...fields, signature } };
}

/** `mutation` as `typewriter.execute()` takes it. */
export function executeInput(mutation: Mutation) {
  const { signature, ...fields } = mutation.authorization;
  return {
    mutation: { name: mutation.name, params: mutation.params, ...fields },
    signature,
  };
}

/** One entry of the plan. */
export type Step = {
  index: number;
  delayMs: number;
  via: "execute" | "enqueue";
  /** Executes the mutation again as soon as it is received. The second `execute` fails. */
  resubmit: boolean;
  /** Drawn from `Plan.generator.expirationsS`. See {@link withExpiration}. */
  expiresInS: number;
  /** Of the credential it signs with, adds, or removes; `undefined` if removed or never added. */
  credentialExpiresInS: number | undefined;
  signer: Signer;
  /** Unsigned, with a `0x` signature, until it is submitted. */
  mutation: Mutation<StepMutationName>;
  malformation: Malformation | undefined;
};

export function stepLabel({
  index,
  via,
  mutation,
  malformation,
}: Step): string {
  return malformation === undefined
    ? `step ${index} (${via} ${mutation.name})`
    : `step ${index} (${via} ${mutation.name}, empty ${malformation})`;
}

/** The deployment, with a `FORCE_INCLUSION_DELAY` the runtime cannot reach. */
export function deploy({
  plan,
  chain,
  deployer,
}: {
  plan: Plan;
  chain: Chain;
  deployer: Address.Address;
}): Effect.Effect<Address.Address, never, Scope.Scope> {
  return Effect.gen(function* () {
    // A private build directory, so that parallel runs do not share artifacts.
    const out = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "typewriter-sim-"))),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    yield* Effect.promise(() =>
      $`forge build --root ${ASSESSMENT_PROJECT} --out ${out}/out --cache-path ${out}/cache`.quiet(),
    );
    const artifact = yield* Effect.promise(() =>
      Bun.file(`${out}/out/Assessment.sol/Assessment.json`).json(),
    );
    // The deployer is the scheduler's one credential, a root.
    const args = encodeSchedulerCredentials([
      secp256k1SchedulerCredential(deployer, SchedulerRole.Root),
    ]);
    const hash = yield* chain.request({
      method: "eth_sendTransaction",
      params: [
        { from: deployer, data: Hex.concat(artifact.bytecode.object, args) },
      ],
    });
    yield* chain.mine(plan.chain.genesisTimestamp * 1000);
    const receipt = yield* chain.request({
      method: "eth_getTransactionReceipt",
      params: [hash],
    });
    if (receipt?.contractAddress == null) {
      return yield* Effect.die("deploy of Assessment has no address");
    }
    return receipt.contractAddress;
  });
}

export type Signer = {
  keyType: KeyType;
  accountID: Hex.Hex;
  credentialID: bigint;
  publicKey: Hex.Hex;
  /** Signs the EIP-712 payload of an authorization, in the encoding of `keyType`. */
  sign: (payload: Hex.Hex) => Hex.Hex;
};

const P256_PUBLIC_KEY = AbiParameters.from(["uint256", "uint256"]);
const P256_SIGNATURE = AbiParameters.from(["uint256", "uint256"]);
const WEBAUTHN_SIGNATURE = AbiParameters.from([
  "bytes",
  "bytes",
  "uint256",
  "uint256",
  "uint256",
]);

const P256_N =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Signs the hash `payload`, with a low `s`. */
function signP256(payload: Hex.Hex, privateKey: Hex.Hex) {
  const signature = P256.sign({ payload, privateKey });
  const r = BigInt(signature.r);
  const s = BigInt(signature.s);
  return { r, s: s > P256_N / 2n ? P256_N - s : s };
}

/** An authenticator data with a zero RP ID hash, user-present flag, and counter. */
const AUTHENTICATOR_DATA = Hex.concat(
  Hex.padLeft("0x0", 32),
  "0x01",
  "0x00000000",
);

/** Makes the signer of the first credential of a new account, with the key `name` from the seed. */
export function makeSigner(plan: Plan, name: string, keyType: KeyType): Signer {
  const privateKey = Hash.keccak256(Hex.fromString(`${plan.seed}:${name}`));

  switch (keyType) {
    case KeyType.Secp256k1: {
      const address = Address.fromPublicKey(
        Secp256k1.getPublicKey({ privateKey }),
      );
      const publicKey = AbiParameters.encode(AbiParameters.from(["address"]), [
        address,
      ]);
      const accountID = deriveAccountID({ keyType, publicKey });

      return {
        keyType,
        accountID,
        credentialID: 0n,
        publicKey,
        sign: (payload) => {
          const { r, s, yParity } = Secp256k1.sign({ payload, privateKey });
          return encodeSecp256k1Signature(BigInt(r), BigInt(s), yParity);
        },
      };
    }
    case KeyType.P256: {
      const { x, y } = P256.getPublicKey({ privateKey });
      const publicKey = AbiParameters.encode(P256_PUBLIC_KEY, [
        BigInt(x),
        BigInt(y),
      ]);
      const accountID = deriveAccountID({ keyType, publicKey });

      return {
        keyType,
        accountID,
        credentialID: 0n,
        publicKey,
        // `verifyP256` checks the signature over `sha256(digest)`.
        sign: (payload) => {
          const { r, s } = signP256(Hash.sha256(payload), privateKey);
          return AbiParameters.encode(P256_SIGNATURE, [r, s]);
        },
      };
    }
    case KeyType.WebAuthnP256: {
      const { x, y } = P256.getPublicKey({ privateKey });
      const publicKey = AbiParameters.encode(P256_PUBLIC_KEY, [
        BigInt(x),
        BigInt(y),
      ]);
      const accountID = deriveAccountID({ keyType, publicKey });

      return {
        keyType,
        accountID,
        credentialID: 0n,
        publicKey,
        // `verifyWebAuthnP256` finds the base64url digest at `challengeOffset` in
        // `clientDataJSON`, and checks the signature over
        // `sha256(authenticatorData || sha256(clientDataJSON))`.
        sign: (payload) => {
          const prefix = '{"type":"webauthn.get","challenge":"';
          const challenge = Base64.fromHex(payload, { url: true, pad: false });
          const clientDataJSON = Hex.fromString(
            `${prefix}${challenge}","origin":"https://simulation.test"}`,
          );
          const message = Hash.sha256(
            Hex.concat(AUTHENTICATOR_DATA, Hash.sha256(clientDataJSON)),
          );
          const { r, s } = signP256(message, privateKey);
          return AbiParameters.encode(WEBAUTHN_SIGNATURE, [
            AUTHENTICATOR_DATA,
            clientDataJSON,
            BigInt(Bytes.fromString(prefix).length),
            r,
            s,
          ]);
        },
      };
    }
  }
}

function unsigned<const name extends keyof AssessmentMutations & string>(
  signer: Signer,
  mutation: Pick<Mutation<name>, "name" | "params"> & { nonce: bigint },
): Mutation<name> {
  return withSignature(
    {
      ...mutation,
      accountID: signer.accountID,
      credentialID: signer.credentialID,
      expiration: 0,
    },
    "0x",
  );
}

/** Signs `mutation`, as a client does. */
export function sign<const name extends keyof AssessmentMutations & string>(
  manifest: Manifest,
  signer: Signer,
  mutation: Mutation<name>,
): Mutation<name> {
  const { signature: _, ...fields } = mutation.authorization;
  const typed = { name: mutation.name, params: mutation.params, ...fields };
  return withSignature(
    typed,
    signer.sign(getAuthorizationPayload(manifest, typed)),
  );
}

export function createAccount(manifest: Manifest, signer: Signer) {
  return sign(
    manifest,
    signer,
    unsigned(signer, {
      name: "CreateAccount",
      params: { keyType: signer.keyType, publicKey: signer.publicKey },
      nonce: 0n,
    }),
  );
}

/** The `enqueue` calldata of `mutation`, the signed mutation of `step`. */
export function enqueueCalldata(
  manifest: Manifest,
  step: Step,
  mutation: Mutation<StepMutationName>,
): Hex.Hex {
  const config = manifest.mutations[mutation.name];
  let mutationData = encodeMutationCalldata({ ...mutation, config });
  let { authorization } = mutation;
  if (step.malformation === "mutationData") {
    // Signed as a mutation with no params, whose encoding is empty.
    mutationData = "0x";
    authorization = sign(
      {
        ...manifest,
        mutations: { [mutation.name]: { ...config, params: [] } },
      } as never,
      step.signer,
      { ...mutation, params: {} } as never,
    ).authorization;
  }
  return encodeEnqueueCalldata({
    mutation: config.id,
    mutationData,
    authorizationData:
      step.malformation === "authorizationData"
        ? "0x"
        : encodeAuthorizationCalldata(authorization),
  });
}

/** The nonce of step `index`. Each step has its own lane, so arrival order never decides a nonce check. */
export function stepNonce(index: number): bigint {
  return packNonce(BigInt(index + 1), 0n);
}

/**
 * The mutation of `step`, submitted at `nowMs`, with its expiration. It
 * expires `expiresInS` after the second of `nowMs`, in the whole seconds of
 * `block.timestamp`. A negative `expiresInS` expires before genesis, so
 * before every block, and an infinite one never expires.
 */
export function withExpiration(
  plan: Plan,
  step: Step,
  nowMs: number,
): Mutation<StepMutationName> {
  const { mutation } = step;
  const at = (expiresInS: number) =>
    !Number.isFinite(expiresInS)
      ? 0
      : expiresInS < 0
        ? plan.chain.genesisTimestamp - 1
        : Math.floor(nowMs / 1000) + expiresInS;
  return {
    ...mutation,
    ...(mutation.name === "AddCredential" && {
      params: {
        ...mutation.params,
        expiration: at(step.credentialExpiresInS!),
      },
    }),
    authorization: {
      ...mutation.authorization,
      expiration: at(step.expiresInS),
    },
  } as Mutation<StepMutationName>;
}

/** How `step` must end. */
export function expect(step: Step): Expected {
  const { mutation, malformation, expiresInS, credentialExpiresInS, via } =
    step;
  if (malformation !== undefined) {
    return { executes: false, errors: [], resubmissionErrors: [] };
  }
  if (mutation.name === "AddCredential") {
    return { executes: true, errors: [], resubmissionErrors: ["InvalidNonce"] };
  }
  if (mutation.name === "RemoveCredential") {
    return credentialExpiresInS === undefined
      ? {
          executes: false,
          errors: ["CredentialNotFound"],
          resubmissionErrors: ["CredentialNotFound"],
        }
      : { executes: true, errors: [], resubmissionErrors: ["InvalidNonce"] };
  }
  // The runtime rejects an `execute` that expires within its margin before
  // it executes. An enqueue is already onchain, so only revm rejects it.
  const tooSoon = via === "execute" ? "MutationExpiresTooSoonError" : undefined;
  if (expiresInS < 0 || (credentialExpiresInS ?? 0) < 0) {
    const errors = [tooSoon ?? "AuthorizationExpired"];
    return { executes: false, errors, resubmissionErrors: errors };
  }
  // A finite authorization can be rejected within the margin, or expire
  // after it is accepted, before the runtime simulates its settlement.
  const expired = [
    ...(Number.isFinite(expiresInS) ? ["AuthorizationExpired"] : []),
    ...(Number.isFinite(credentialExpiresInS) ? ["CredentialExpired"] : []),
  ];
  if (expired.length > 0 && tooSoon !== undefined) expired.push(tooSoon);
  const revert =
    credentialExpiresInS === undefined
      ? "CredentialNotFound"
      : (mutation as Mutation<AppMutationName>).params.shouldRevert
        ? `${mutation.name}Error`
        : undefined;
  return revert !== undefined
    ? {
        executes: false,
        errors: [revert, ...expired],
        resubmissionErrors: [revert, ...expired],
      }
    : {
        executes: true,
        errors: expired,
        // The first submission used the nonce.
        resubmissionErrors: ["InvalidNonce", ...expired],
      };
}

/** The well-formed mutation of `template`, unsigned. */
function fromTemplate(
  signer: Signer,
  template: Template,
  shouldRevert: boolean,
  index: number,
): Mutation<AppMutationName> {
  return unsigned<AppMutationName>(signer, {
    name: template.name,
    params: { ...template.params, shouldRevert },
    nonce: stepNonce(index),
  } as Pick<Mutation<AppMutationName>, "name" | "params"> & { nonce: bigint });
}

/** Draws the plan of `Plan.generator.mutations` steps from {@link TEMPLATES}. */
export function makeSteps(
  plan: Plan,
  signers: readonly Signer[],
  random: Rng,
): Step[] {
  const {
    mutations,
    delaysMs,
    revertRate,
    enqueueRate,
    resubmitRate,
    expirationsS,
    malformedRate,
    credentialRate,
    credentialExpirationsS,
  } = plan.generator;
  // Its own generator, so the other draws are those of a plan without credentials.
  const credentialRandom = new Rng(plan.seed, "generator.credentials");
  // The credentials of each account, by ID.
  const credentials = new Map(
    signers.map((signer) => [
      signer,
      [{ signer, expiresInS: Infinity as number | undefined }],
    ]),
  );
  const steps: Step[] = [];
  for (let i = 0; i < mutations; i++) {
    const delayMs = random.weighted(delaysMs);
    const signer = random.pick(signers);
    const template = random.pick(TEMPLATES);
    const own = credentials.get(signer)!;
    if (credentialRandom.bool(credentialRate)) {
      const index = steps.length;
      const step = {
        index,
        delayMs: 0,
        via: "execute",
        resubmit: false,
        expiresInS: Infinity,
        signer,
        malformation: undefined,
      } as const;
      if (own.length > 1 && credentialRandom.bool()) {
        // Never the first, a root that never expires, so `LastRootCredential` never reverts. The
        // ID past the last was never added.
        const credentialID = credentialRandom.int(1, own.length);
        const removed = own[credentialID];
        steps.push({
          ...step,
          credentialExpiresInS: removed?.expiresInS,
          mutation: unsigned(signer, {
            name: "RemoveCredential",
            params: { credentialID: BigInt(credentialID) },
            nonce: stepNonce(index),
          }),
        });
        if (removed !== undefined) removed.expiresInS = undefined;
      } else {
        const keyType = credentialRandom.pick([
          KeyType.Secp256k1,
          KeyType.P256,
          KeyType.WebAuthnP256,
        ]);
        const added = makeSigner(
          plan,
          `account:${signers.indexOf(signer)}:credential:${own.length}`,
          keyType,
        );
        const expiresInS =
          credentialRandom.weighted(credentialExpirationsS) ?? Infinity;
        steps.push({
          ...step,
          credentialExpiresInS: expiresInS,
          mutation: unsigned(signer, {
            name: "AddCredential",
            params: {
              expiration: 0,
              keyType,
              permissions: (1n << 256n) - 1n,
              publicKey: added.publicKey,
            },
            nonce: stepNonce(index),
          }),
        });
        own.push({
          signer: {
            ...added,
            accountID: signer.accountID,
            credentialID: BigInt(own.length),
          },
          expiresInS,
        });
      }
    }

    const index = steps.length;
    if (random.bool(malformedRate)) {
      // No one can execute a malformed enqueue, so the mutation it starts
      // from neither reverts nor expires.
      steps.push({
        index,
        delayMs,
        via: "enqueue",
        resubmit: false,
        expiresInS: Infinity,
        credentialExpiresInS: Infinity,
        signer,
        mutation: fromTemplate(signer, template, false, index),
        malformation: random.pick(MALFORMATIONS),
      });
      continue;
    }
    const shouldRevert = random.bool(revertRate);
    const via = random.bool(enqueueRate) ? "enqueue" : "execute";
    // The ID past the last was never added.
    const credentialID =
      via === "execute" && credentialRandom.bool(credentialRate)
        ? credentialRandom.int(1, own.length)
        : 0;
    const credential = own[credentialID] ?? {
      signer: { ...signer, credentialID: BigInt(credentialID) },
      expiresInS: undefined,
    };
    steps.push({
      index,
      delayMs,
      via,
      resubmit: via === "execute" && random.bool(resubmitRate),
      expiresInS: random.weighted(expirationsS) ?? Infinity,
      credentialExpiresInS: credential.expiresInS,
      signer: credential.signer,
      mutation: fromTemplate(credential.signer, template, shouldRevert, index),
      malformation: undefined,
    });
  }

  // Nothing shows the runtime read a malformed enqueue's log. A well-formed
  // enqueue after it executes onchain: the runtime force-executes enqueues
  // in queue order.
  if (steps.some((step) => step.malformation !== undefined)) {
    const index = steps.length;
    const signer = random.pick(signers);
    steps.push({
      index,
      delayMs: 0,
      via: "enqueue",
      resubmit: false,
      expiresInS: Infinity,
      credentialExpiresInS: Infinity,
      signer,
      mutation: fromTemplate(signer, TEMPLATES[0]!, false, index),
      malformation: undefined,
    });
  }
  return steps;
}
