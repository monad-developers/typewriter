import { AbiFunction, AbiParameters, type Address, Hex } from "ox";
import {
  AUTHORIZATION_ABI_PARAMS,
  KeyType,
  SCHEDULER_ADD_CREDENTIAL_EIP712_TYPES,
  SCHEDULER_CREDENTIAL_ABI_PARAMS,
  SCHEDULER_REMOVE_CREDENTIAL_EIP712_TYPES,
  type SchedulerRole,
  SECP256K1_PUBLIC_KEY_PARAMS,
  TYPEWRITER_ABI,
  TYPEWRITER_EIP712_DOMAIN,
} from "./typewriter-constants";
import type {
  Authorization,
  RuntimeMutation,
  SchedulerCredential,
} from "./typewriter-types";

/** The parts of a mutation that its calldata encodes. */
type EncodableMutation = Pick<
  RuntimeMutation,
  "config" | "params" | "authorization"
>;

const EXECUTE_FUNCTION = AbiFunction.fromAbi(TYPEWRITER_ABI, "execute");
const ENQUEUE_FUNCTION = AbiFunction.fromAbi(TYPEWRITER_ABI, "enqueue");

function calldataStructParams<
  const params extends readonly AbiParameters.Parameter[],
>(params: params) {
  return [{ type: "tuple", components: params }] as const;
}

export function encodeMutationCalldata(mutation: EncodableMutation): Hex.Hex {
  // `config.params` is only known at runtime, so its value type is too.
  return AbiParameters.encode(calldataStructParams(mutation.config.params), [
    mutation.params,
  ] as never);
}

export function decodeMutationCalldata(
  mutationConfig: {
    params: readonly AbiParameters.Parameter[];
  },
  calldata: Hex.Hex,
): { params: unknown } {
  const [decodedParams] = AbiParameters.decode(
    calldataStructParams(mutationConfig.params),
    calldata,
    { checksumAddress: false },
  );
  return { params: decodedParams };
}

export function encodeAuthorizationCalldata(
  authorization: Authorization,
): Hex.Hex {
  return AbiParameters.encode(calldataStructParams(AUTHORIZATION_ABI_PARAMS), [
    authorization,
  ]);
}

export function decodeAuthorizationCalldata(calldata: Hex.Hex): Authorization {
  const [authorization] = AbiParameters.decode(
    calldataStructParams(AUTHORIZATION_ABI_PARAMS),
    calldata,
    { checksumAddress: false },
  );
  return authorization;
}

export type BatchArg = {
  mutations: readonly number[];
  mutationData: readonly Hex.Hex[];
  authorizationData: readonly Hex.Hex[];
};

export const EMPTY_BATCH: BatchArg = {
  mutations: [],
  mutationData: [],
  authorizationData: [],
};

/** `struct SchedulerAuthorization`. An empty signature works only when the credential's address sends the call. */
export type SchedulerAuthorization = {
  credentialID: bigint;
  signature: Hex.Hex;
};

/** `timestamp` is the one the settlement executes at, which the contract checks against its block's. */
export function encodeExecuteCalldata(
  fromExecutionHash: Hex.Hex,
  timestamp: bigint,
  batch: BatchArg,
  forceExecuteIndexes: readonly bigint[],
  authorization: SchedulerAuthorization,
): Hex.Hex {
  return AbiFunction.encodeData(EXECUTE_FUNCTION, [
    fromExecutionHash,
    Number(timestamp),
    batch,
    forceExecuteIndexes,
    authorization,
  ]);
}

/** The `publicKey` of a `KeyType.Secp256k1` credential for `address`. */
export function encodeSecp256k1PublicKey(address: Address.Address): Hex.Hex {
  return AbiParameters.encode(SECP256K1_PUBLIC_KEY_PARAMS, [address]);
}

/**
 * A secp256k1 signature as `verifySecp256k1` takes it: the standard 65 bytes
 * `r ‖ s ‖ v`, with `v` 27 or 28, as wallets, viem and `cast wallet sign` return it.
 */
export function encodeSecp256k1Signature(
  r: bigint,
  s: bigint,
  yParity: number,
): Hex.Hex {
  return Hex.concat(
    Hex.fromNumber(r, { size: 32 }),
    Hex.fromNumber(s, { size: 32 }),
    Hex.fromNumber(yParity + 27, { size: 1 }),
  );
}

/**
 * The app constructor's arguments: the scheduler's credentials, as
 * `constructor(SchedulerCredential[] memory schedulerCredentials)` takes
 * them. Append them to the app's bytecode to deploy it.
 */
export function encodeSchedulerCredentials(
  credentials: readonly SchedulerCredential[],
): Hex.Hex {
  return AbiParameters.encode(
    [{ type: "tuple[]", components: SCHEDULER_CREDENTIAL_ABI_PARAMS }],
    [credentials],
  );
}

/**
 * A scheduler credential for the secp256k1 key of `address`, with `role` and
 * no expiration unless `expiration` is set.
 */
export function secp256k1SchedulerCredential(
  address: Address.Address,
  role: SchedulerRole,
  expiration = 0,
): SchedulerCredential {
  return {
    expiration,
    keyType: KeyType.Secp256k1,
    role,
    publicKey: encodeSecp256k1PublicKey(address),
  };
}

/** The deployment and scheduler nonce that a scheduler credential change is signed for. */
type SchedulerChange = {
  /** The deployment's contract. */
  address: Address.Address;
  chainId: number;
  /**
   * Any nonce that no other scheduler credential change has used. A random
   * 32-byte one by default.
   */
  nonce?: bigint;
  /** When the signature expires, in seconds, or 0 if never. */
  deadline?: number;
};

/** A nonce that no other change uses, since 32 random bytes don't repeat. */
const randomNonce = () => Hex.toBigInt(Hex.random(32));

/** The deployment's EIP-712 domain. */
const typewriterDomain = (address: Address.Address, chainId: number) => ({
  ...TYPEWRITER_EIP712_DOMAIN,
  chainId: BigInt(chainId),
  verifyingContract: address,
});

/**
 * The domain's own type, which typed data needs to keep the domain when it is
 * serialized, as `cast wallet sign --data` reads it.
 */
const EIP712_DOMAIN_TYPES = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ],
} as const;

/**
 * The EIP-712 typed data that a scheduler credential signs to add
 * `credential`, for viem's `signTypedData`, or for `cast wallet sign --data`
 * through viem's `serializeTypedData`.
 */
export function schedulerAddCredentialTypedData({
  address,
  chainId,
  credential,
  nonce = randomNonce(),
  deadline = 0,
}: SchedulerChange & { credential: SchedulerCredential }) {
  return {
    domain: typewriterDomain(address, chainId),
    types: { ...EIP712_DOMAIN_TYPES, ...SCHEDULER_ADD_CREDENTIAL_EIP712_TYPES },
    primaryType: "SchedulerAddCredential",
    message: { ...credential, nonce, deadline },
  } as const;
}

/**
 * The EIP-712 typed data that a scheduler credential signs to remove the
 * credential `credentialID`, like `schedulerAddCredentialTypedData`.
 */
export function schedulerRemoveCredentialTypedData({
  address,
  chainId,
  credentialID,
  nonce = randomNonce(),
  deadline = 0,
}: SchedulerChange & { credentialID: bigint }) {
  return {
    domain: typewriterDomain(address, chainId),
    types: {
      ...EIP712_DOMAIN_TYPES,
      ...SCHEDULER_REMOVE_CREDENTIAL_EIP712_TYPES,
    },
    primaryType: "SchedulerRemoveCredential",
    message: { credentialID, nonce, deadline },
  } as const;
}

/**
 * The message of a scheduler credential change's typed data, whose numbers are
 * strings once it's serialized.
 */
type SchedulerChangeMessage = {
  nonce: bigint | string;
  deadline: number | string;
  expiration?: number | string;
  keyType?: number | string;
  role?: number | string;
  publicKey?: Hex.Hex;
  credentialID?: bigint | string;
};

const SCHEDULER_ADD_CREDENTIAL_FUNCTION = AbiFunction.fromAbi(
  TYPEWRITER_ABI,
  "schedulerAddCredential",
);
const SCHEDULER_REMOVE_CREDENTIAL_FUNCTION = AbiFunction.fromAbi(
  TYPEWRITER_ABI,
  "schedulerRemoveCredential",
);

/**
 * The calldata of the transaction that makes the scheduler credential change
 * `typedData` describes, authorized by `authorization`: the credential that
 * signed it, and its signature. `typedData` is what
 * `schedulerAddCredentialTypedData` or `schedulerRemoveCredentialTypedData`
 * returns, or that serialized and parsed again, as from a file.
 */
export function schedulerCredentialCalldata(
  typedData: {
    primaryType: "SchedulerAddCredential" | "SchedulerRemoveCredential";
    message: SchedulerChangeMessage;
  },
  authorization: SchedulerAuthorization,
): Hex.Hex {
  const { message } = typedData;
  const nonce = BigInt(message.nonce);
  const deadline = Number(message.deadline);
  if (typedData.primaryType === "SchedulerAddCredential") {
    return AbiFunction.encodeData(SCHEDULER_ADD_CREDENTIAL_FUNCTION, [
      {
        expiration: Number(message.expiration),
        keyType: Number(message.keyType),
        role: Number(message.role),
        publicKey: message.publicKey!,
      },
      nonce,
      deadline,
      authorization,
    ]);
  }
  return AbiFunction.encodeData(SCHEDULER_REMOVE_CREDENTIAL_FUNCTION, [
    BigInt(message.credentialID!),
    nonce,
    deadline,
    authorization,
  ]);
}

export function encodeEnqueueCalldata(args: {
  mutation: number;
  mutationData: Hex.Hex;
  authorizationData: Hex.Hex;
}): Hex.Hex {
  return AbiFunction.encodeData(ENQUEUE_FUNCTION, [
    args.mutation,
    args.mutationData,
    args.authorizationData,
  ]);
}

/**
 * A batch entry's authorization data: the encoded authorization, or none for a
 * privileged mutation, which the contract reads as `PrivilegedMutation` ID
 * `config.id` that the settlement's scheduler authorization authorizes.
 */
export function encodeMutationAuthorization(
  mutation: EncodableMutation,
): Hex.Hex {
  if (mutation.config.privileged === true) return "0x";
  if (mutation.authorization === undefined) {
    throw new Error("A mutation that isn't privileged needs an authorization");
  }
  return encodeAuthorizationCalldata(mutation.authorization);
}

export function encodeBatchArg(
  mutations: readonly EncodableMutation[],
): BatchArg {
  return {
    mutations: mutations.map((mutation) => mutation.config.id),
    mutationData: mutations.map((m) => encodeMutationCalldata(m)),
    authorizationData: mutations.map(encodeMutationAuthorization),
  };
}
