import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Base64, Bytes, Hash, Hex, P256, PublicKey, Secp256k1 } from "ox";
import solc from "solc";
import { createEVM } from "typewriter-evm";
import { privateKeyToAccount } from "viem/accounts";
import {
  createAccountMutation,
  createSigner,
  KeyType,
  packNonce,
  type SignerOptions,
} from "./client";
import type { TypewriterManifest } from "./config";
import {
  CREATE2_DEPLOYER,
  deploymentAddress,
  deploymentInitcode,
  deploymentSalt,
  genesisCredentials,
} from "./deploy";
import { encodeBatchArg, encodeExecuteCalldata } from "./encoding";
import {
  authorizationDigestParams,
  signedAuthorization,
} from "./signature-prefetch";
import { parseSolidity, type SolcOutput } from "./sol-parse";
import { decodeRevert } from "./typewriter-errors";

/** The runtime code of `CREATE2_DEPLOYER`. */
const CREATE2_DEPLOYER_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

const SCHEDULER = privateKeyToAccount(`0x${"72".repeat(32)}`);
const CHAIN_ID = 10143;
const BLOCK = { number: 1n, timestamp: 1_800_000_000n };

const APP = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.21;
import "Typewriter.sol";

struct State { uint256 total; }

library AddMutation {
    struct Add { uint256 amount; }

    function execute(State storage state, Add memory add, bytes32) internal {
        state.total += add.amount;
    }
}

contract Counter is Typewriter {
    State internal state;

    enum Mutation { Add }

    constructor(SchedulerCredential[] memory schedulerCredentials) Typewriter(schedulerCredentials) {}

    function dispatch(uint8 mutation, bytes memory mutationData, bytes32 accountID) internal override {
        if (mutation == uint8(Mutation.Add)) {
            AddMutation.execute(state, abi.decode(mutationData, (AddMutation.Add)), accountID);
        } else {
            revert UnknownMutation(mutation);
        }
    }
}`;

const TYPEWRITER = await Bun.file(
  new URL("./Typewriter.sol", import.meta.url),
).text();

const app = (() => {
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: "Solidity",
        sources: {
          "Typewriter.sol": { content: TYPEWRITER },
          "App.sol": { content: APP },
        },
        settings: {
          outputSelection: {
            "*": {
              "": ["ast"],
              "*": ["abi", "storageLayout", "evm.bytecode.object"],
            },
          },
        },
      }),
    ),
  );
  const errors = (
    output.errors as { severity: string; formattedMessage: string }[]
  )?.filter(({ severity }) => severity === "error");
  if (errors?.length) {
    throw new Error(errors.map((error) => error.formattedMessage).join("\n"));
  }
  return parseSolidity(output as SolcOutput, "App.sol");
})();

/** An authenticator data with a zero RP ID hash, user-present flag, and counter. */
const AUTHENTICATOR_DATA = Hex.concat(
  Hex.padLeft("0x0", 32),
  "0x01",
  "0x00000000",
);

/** The `createSigner` options of a key of each type. */
function signerOptions(keyType: KeyType): SignerOptions {
  const privateKey = Hash.keccak256(Hex.fromString(`key:${keyType}`));
  switch (keyType) {
    case KeyType.Secp256k1:
      return {
        keyType,
        address: privateKeyToAccount(privateKey).address,
        sign: async (payload) => Secp256k1.sign({ payload, privateKey }),
      };
    case KeyType.P256:
      return {
        keyType,
        publicKey: PublicKey.toHex(P256.getPublicKey({ privateKey })),
        sign: async (payload) =>
          P256.sign({ payload: Hash.sha256(payload), privateKey }),
      };
    case KeyType.WebAuthnP256: {
      return {
        keyType,
        publicKey: PublicKey.toHex(P256.getPublicKey({ privateKey })),
        sign: async (payload) => {
          const challenge = Base64.fromHex(payload, { url: true, pad: false });
          const clientDataJSON = `{"type":"webauthn.get","challenge":"${challenge}","origin":"https://typewriter.test"}`;
          const message = Hash.sha256(
            Hex.concat(
              AUTHENTICATOR_DATA,
              Hash.sha256(Bytes.fromString(clientDataJSON), { as: "Hex" }),
            ),
          );
          return {
            ...P256.sign({ payload: message, privateKey }),
            authenticatorData: AUTHENTICATOR_DATA,
            clientDataJSON,
          };
        },
      };
    }
  }
}

test("revm finds every signature check of each key type prefetched", async () => {
  const program = Effect.gen(function* () {
    const evm = yield* createEVM({
      spec: "MonadTen",
      chain_id: CHAIN_ID,
      block: {
        number: Hex.fromNumber(BLOCK.number),
        timestamp: Hex.fromNumber(BLOCK.timestamp),
      },
      accounts: {
        [CREATE2_DEPLOYER]: { code: CREATE2_DEPLOYER_CODE },
        [SCHEDULER.address]: { balance: Hex.fromNumber(10n ** 24n) },
      },
    });
    const credentials = genesisCredentials(
      SCHEDULER.address,
      SCHEDULER.address,
    );
    const salt = deploymentSalt("signature_prefetch");
    const initcode = deploymentInitcode(app.bytecode, credentials);
    const address = deploymentAddress(salt, initcode);
    const deployed = yield* evm.execute({
      from: SCHEDULER.address,
      to: CREATE2_DEPLOYER,
      data: Hex.concat(salt, initcode),
    });
    expect(deployed.status).toBe("success");

    // For each key type, a `CreateAccount`, whose key is in its params, and
    // an app mutation, whose key is the stored credential.
    const manifest = {
      chainId: CHAIN_ID,
      address,
      mutations: app.mutations,
    } as unknown as TypewriterManifest;
    const mutations = [];
    for (const keyType of [
      KeyType.Secp256k1,
      KeyType.P256,
      KeyType.WebAuthnP256,
    ]) {
      const signer = createSigner(manifest, signerOptions(keyType));
      const createAccount = createAccountMutation(signer);
      const credential = { keyType, publicKey: signer.publicKey };
      for (const signable of [
        createAccount,
        {
          name: "Add",
          params: { amount: 1n },
          accountID: createAccount.accountID,
          credentialID: 0n,
          // Nonzero, distinct fields, so a digest that mixes them up misses.
          nonce: packNonce(7n, 0n),
          expiration: 2_000_000_000,
        },
      ]) {
        const { mutation, signature } = yield* Effect.promise(() =>
          signer.signMutation(signable as never),
        );
        const { name, params, accountID, credentialID, nonce, expiration } =
          mutation as typeof signable;
        mutations.push({
          mutation: {
            name,
            params,
            authorization: {
              accountID,
              credentialID,
              nonce,
              expiration,
              signature,
            },
            config: app.mutations[name]!,
          },
          credential,
        });
      }
    }

    // As the runtime does: prefetch the group, then execute each mutation.
    const before = evm.signatureCacheStats();
    yield* evm.prefetchSignatures({
      ...authorizationDigestParams(CHAIN_ID, address),
      signatures: mutations.map(({ mutation, credential }) =>
        signedAuthorization(mutation, credential),
      ),
    });
    const executionHashSlot = Hex.padLeft(
      Hex.fromNumber(
        BigInt(
          app.storageLayout.storage.find(
            ({ label }) => label === "executionHash",
          )!.slot,
        ),
      ),
      32,
    );
    for (const { mutation } of mutations) {
      const stored = yield* evm.readStorage({
        address,
        slots: [executionHashSlot],
      });
      const result = yield* evm.execute({
        from: SCHEDULER.address,
        to: address,
        data: encodeExecuteCalldata(
          Hex.padLeft(Object.values(stored)[0]!, 32),
          BLOCK.timestamp,
          encodeBatchArg([mutation]),
          [],
          { credentialID: BigInt(credentials.length - 1), signature: "0x" },
        ),
        block: {
          number: Hex.fromNumber(BLOCK.number),
          timestamp: Hex.fromNumber(BLOCK.timestamp),
        },
      });
      expect({
        mutation: mutation.name,
        status: result.status,
        revert:
          result.status === "revert"
            ? decodeRevert(app.abi, result.data).errorName
            : undefined,
      }).toEqual({
        mutation: mutation.name,
        status: "success",
        revert: undefined,
      });
    }
    const after = evm.signatureCacheStats();
    return {
      prefetched: after.prefetched - before.prefetched,
      hits: after.hits - before.hits,
      misses: after.misses - before.misses,
    };
  });

  // A miss means the Rust prediction no longer matches what Typewriter.sol's
  // `verifySignature` passes the precompile: its digest or signature decoding
  // drifted from the contract's.
  expect(await Effect.runPromise(program)).toEqual({
    prefetched: 6,
    hits: 6,
    misses: 0,
  });
});
