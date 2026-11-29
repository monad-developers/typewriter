import { type Address, Hex, TypedData } from "ox";
import type {
  PrefetchSignaturesParams,
  SignedAuthorization,
} from "typewriter-evm";
import { encodeMutationCalldata } from "./encoding";
import {
  AUTHORIZATION_EIP712_TYPES,
  TYPEWRITER_EIP712_DOMAIN,
} from "./typewriter-constants";
import type { RuntimeMutation } from "./typewriter-types";

/** What `_authorizationDigest` hashes with, for the deployment at `address`. */
export function authorizationDigestParams(
  chainId: number,
  address: Address.Address,
): Pick<PrefetchSignaturesParams, "domain_separator" | "typehash"> {
  return {
    domain_separator: TypedData.hashDomain({
      domain: {
        ...TYPEWRITER_EIP712_DOMAIN,
        chainId,
        verifyingContract: address,
      },
    }),
    typehash: TypedData.hashType({
      primaryType: "Authorization",
      types: AUTHORIZATION_EIP712_TYPES,
    }),
  };
}

/**
 * `mutation`'s authorization, with the credential it is predicted to be
 * verified with, for `prefetchSignatures`. Throws if a field is malformed.
 */
export function signedAuthorization(
  mutation: Pick<RuntimeMutation, "config" | "params" | "authorization">,
  credential: { keyType: number; publicKey: Hex.Hex },
): SignedAuthorization {
  const { authorization } = mutation;
  return {
    key_type: credential.keyType,
    public_key: credential.publicKey,
    signature: authorization.signature,
    account_id: authorization.accountID,
    credential_id: Hex.fromNumber(authorization.credentialID),
    nonce: Hex.fromNumber(authorization.nonce),
    expiration: Hex.fromNumber(authorization.expiration),
    mutation: mutation.config.id,
    mutation_data: encodeMutationCalldata(mutation),
  };
}
