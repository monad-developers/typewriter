import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Hex } from "ox";
import {
  type AccessList,
  createEVM,
  type ExecuteResult,
  type Spec,
} from "typewriter-evm";
import { encodeExecuteCalldata, executeCalldataShare } from "./encoding";
import {
  accessList,
  gasLimit,
  groupByGas,
  HARDFORKS,
  SCHEDULER_AUTHORIZATION_GAS,
  SIGNATURE_CALLDATA_TOKENS,
  settlementGas,
} from "./gas";

/** What an execution's own run in revm spends on the scheduler check, warm. */
const senderGas = (spec: Spec) => SCHEDULER_AUTHORIZATION_GAS[spec].sender.warm;

const CALLER = "0x00000000000000000000000000000000000000ca";
const WRITER = "0x00000000000000000000000000000000000000a1";
// Stores 1 at each 32-byte calldata word, as a slot.
const WRITER_CODE = "0x60005b803611156016578035600190556020016002565b00";

const word = (slot: number) => slot.toString(16).padStart(64, "0");

const success = (result: ExecuteResult) => {
  if (result.status !== "success") throw new Error(result.status);
  return result;
};

/** Runs each of `calldatas` in turn on one EVM, each with `list`. */
const run = (
  spec: Spec,
  code: Hex.Hex,
  calldatas: Hex.Hex[],
  list: AccessList = [],
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const evm = yield* createEVM({
          spec,
          accounts: { [WRITER]: { code } },
        });
        return yield* Effect.forEach(calldatas, (data) =>
          evm
            .execute({ from: CALLER, to: WRITER, data, access_list: list })
            .pipe(
              Effect.map(success),
              Effect.map((executeResult) => ({
                executeResult,
                calldata: data,
              })),
            ),
        );
      }),
    ),
  );

/**
 * `executions` as if each run alone had also checked the scheduler
 * credential of its sender, as `execute` does in revm. These contracts don't,
 * so a settlement of them checks it once on top of their joined gas.
 */
const checked = <execution extends { executeResult: { gas_used: number } }>(
  spec: Spec,
  executions: readonly execution[],
) =>
  executions.map((execution) => ({
    ...execution,
    executeResult: {
      ...execution.executeResult,
      gas_used: execution.executeResult.gas_used + senderGas(spec),
    },
  }));

/**
 * Runs `calldatas` alone, then joined as one transaction with the access list
 * of the runs alone. Returns the runs alone and the joined run's gas.
 */
const settle = async (spec: Spec, code: Hex.Hex, calldatas: Hex.Hex[]) => {
  const alone = await run(spec, code, calldatas);
  const list = accessList(spec, alone);
  const joined =
    `0x${calldatas.map((data) => data.slice(2)).join("")}` as const;
  const [together] = await run(spec, code, [joined], list);
  return { alone, list, gasUsed: together!.executeResult.gas_used };
};

// Pages 0, 1 and 7.
const slots = [
  ...Array.from({ length: 20 }, (_, slot) => slot),
  ...Array.from({ length: 20 }, (_, slot) => 128 + slot),
  1_000,
];
const writes = slots.map((slot) => `0x${word(slot)}` as const);

for (const spec of ["MonadEight", "MonadNine", "MonadTen"] as const) {
  test(`a settlement's gas limit covers writes to several pages under ${spec}`, async () => {
    const { alone, gasUsed } = await settle(spec, WRITER_CODE, writes);

    expect(gasLimit(spec, checked(spec, alone), false)).toBeGreaterThanOrEqual(
      gasUsed + senderGas(spec),
    );
  });
}

test("a settlement lists one key per page it touches under MonadTen", async () => {
  const { list, gasUsed } = await settle("MonadTen", WRITER_CODE, writes);
  const joined = `0x${slots.map(word).join("")}` as const;
  const [unlisted] = await run("MonadTen", WRITER_CODE, [joined]);

  expect(list).toEqual([
    {
      address: WRITER,
      storageKeys: [0, 128, 1_000].map((slot) => `0x${word(slot)}` as const),
    },
  ]);
  // Each page's first touch is warm for a key, and the address costs once.
  expect(unlisted!.executeResult.gas_used - gasUsed).toBe(
    3 * (8_000 - 1_900) - 2_400,
  );
});

for (const spec of ["MonadEight", "MonadNine"] as const) {
  test(`a settlement lists each slot it touches under ${spec}`, async () => {
    const { list, gasUsed } = await settle(spec, WRITER_CODE, writes);
    const joined = `0x${slots.map(word).join("")}` as const;
    const [unlisted] = await run(spec, WRITER_CODE, [joined]);

    expect(list).toEqual([{ address: WRITER, storageKeys: writes }]);
    // Each cold SSTORE (8,100) is warm for a key, and the address costs once.
    expect(unlisted!.executeResult.gas_used - gasUsed).toBe(
      slots.length * (8_100 - 1_900) - 2_400,
    );
  });
}

for (const spec of ["MonadNine", "MonadTen"] as const) {
  test(`a settlement's gas limit covers executions that touch the same slot under ${spec}`, async () => {
    const { alone, gasUsed } = await settle(spec, WRITER_CODE, [
      `0x${word(0)}`,
      `0x${word(0)}`,
    ]);

    expect(gasLimit(spec, checked(spec, alone), false)).toBeGreaterThanOrEqual(
      gasUsed + senderGas(spec),
    );
  });
}

// Writes slot 0, whatever its calldata.
const FIXED_WRITER_CODE = "0x600160005500";

test("a settlement's gas limit covers the calldata floor of executions that share a page", async () => {
  const data = `0x${"ab".repeat(1_024)}` as const;
  const { alone, gasUsed } = await settle("MonadTen", FIXED_WRITER_CODE, [
    data,
    data,
  ]);

  // Floor-bound joined, with the check's gas well under the floor that binds.
  expect(gasUsed).toBe(21_000 + 10 * 4 * 2_048);
  expect(
    gasLimit("MonadTen", checked("MonadTen", alone), false),
  ).toBeGreaterThanOrEqual(gasUsed);
});

// Reads slots 0 and 128, whatever its calldata.
const READER_CODE = "0x600054506080545000";

test("a settlement's gas limit covers the calldata floor of an execution whose pages are listed", async () => {
  const data = `0x${"ff".repeat(2_048)}` as const;
  const { alone, gasUsed } = await settle("MonadTen", READER_CODE, [data]);

  // Floor-bound alone and with the list.
  expect(alone[0]!.executeResult.gas_used).toBe(21_000 + 40 * 2_048);
  expect(gasUsed).toBe(21_000 + 40 * 2_048);
  expect(
    gasLimit("MonadTen", checked("MonadTen", alone), false),
  ).toBeGreaterThanOrEqual(gasUsed + senderGas("MonadTen"));
});

test("groupByGas fills each group until its gas limit would pass the cap", () => {
  const execution = {
    executeResult: {
      gas_used: 1_021_000,
      access_list: [
        {
          address: WRITER as Hex.Hex,
          storageKeys: slots.map((slot) => `0x${word(slot * 128)}` as const),
        },
      ],
      slot_writes: [],
    },
    calldata: "0x" as const,
  };
  const groups = groupByGas(
    "MonadTen",
    Array.from({ length: 100 }, () => execution),
    false,
  );

  expect(groups.flat()).toHaveLength(100);
  // The plain sum of their gas alone would close each group at 29.
  expect(groups[0]!.length).toBeGreaterThan(29);
  for (const [i, group] of groups.entries()) {
    expect(gasLimit("MonadTen", group, false)).toBeLessThanOrEqual(30_000_000);
    if (i < groups.length - 1) {
      expect(
        gasLimit("MonadTen", [...group, execution], false),
      ).toBeGreaterThan(30_000_000);
    }
  }
});

test("a settlement checks its scheduler credential once, with a signature if signed", () => {
  const execution = {
    executeResult: {
      gas_used: 50_000 + senderGas("MonadTen"),
      access_list: [],
      slot_writes: [],
    },
    calldata: "0x" as const,
  };
  const unsigned = gasLimit("MonadTen", [execution, execution], false);
  const signed = gasLimit("MonadTen", [execution, execution], true);

  // Two executions' gas, less their base gas and check but one, and what
  // the larger's calls keep back.
  const margin = Math.ceil((50_000 + senderGas("MonadTen")) / 63) + 1;
  expect(unsigned).toBe(
    21_000 + 2 * 29_000 + senderGas("MonadTen") + margin + 2_300,
  );
  const signedGas =
    21_000 +
    2 * 29_000 +
    SCHEDULER_AUTHORIZATION_GAS.MonadTen.signature.warm +
    4 * SIGNATURE_CALLDATA_TOKENS;
  expect(signed).toBe(signedGas + margin + 2_300);
});

test("a signed settlement's gas limit covers the calldata floor of its signature", () => {
  // Floor-bound alone, and its listed pages save more than the signature
  // costs, so the signature's tokens raise the floor that binds.
  const data = `0x${"ff".repeat(2_048)}` as const;
  const execution = {
    executeResult: {
      gas_used: 21_000 + 40 * 2_048,
      access_list: [
        {
          address: WRITER as Hex.Hex,
          storageKeys: [`0x${word(0)}`, `0x${word(128)}`] as Hex.Hex[],
        },
      ],
      slot_writes: [],
    },
    calldata: data,
  };
  const unsignedFloor = 21_000 + 10 * 4 * 2_048;
  const margin = Math.ceil(unsignedFloor / 63) + 1;
  expect(gasLimit("MonadTen", [execution], false)).toBe(
    unsignedFloor + margin + 2_300,
  );
  const floor = unsignedFloor + 10 * SIGNATURE_CALLDATA_TOKENS;

  expect(gasLimit("MonadTen", [execution], true)).toBe(floor + margin + 2_300);
});

for (const spec of HARDFORKS) {
  test(`an execution of the most gas still settles alone under the cap under ${spec}`, () => {
    const largest = {
      executeResult: {
        gas_used: settlementGas(spec),
        access_list: [],
        slot_writes: [],
      },
      calldata: "0x" as const,
      shared: { gas: 0, tokens: 0 },
    };

    for (const signed of [false, true]) {
      expect(gasLimit(spec, [largest], signed)).toBeLessThanOrEqual(30_000_000);
      expect(groupByGas(spec, [largest, largest], signed)).toHaveLength(2);
    }
    const larger = {
      ...largest,
      executeResult: {
        ...largest.executeResult,
        gas_used: settlementGas(spec) + 2,
      },
    };
    expect(gasLimit(spec, [larger], true)).toBeGreaterThan(30_000_000);
  });
}

test("the signed check covers its signature's calldata floor under every hardfork", () => {
  for (const spec of HARDFORKS) {
    const { sender, signature } = SCHEDULER_AUTHORIZATION_GAS[spec];
    expect(
      signature.warm - sender.warm + 4 * SIGNATURE_CALLDATA_TOKENS,
    ).toBeGreaterThanOrEqual(10 * SIGNATURE_CALLDATA_TOKENS);
  }
});

/** Calldata gas and EIP-7623 tokens of `data`. */
const calldataCost = (data: Hex.Hex) => {
  let gas = 0;
  let tokens = 0;
  for (const byte of Buffer.from(data.slice(2), "hex")) {
    gas += byte === 0 ? 4 : 16;
    tokens += byte === 0 ? 1 : 4;
  }
  return { gas, tokens };
};

for (const signed of [false, true]) {
  test(`a settlement's gas limit covers the execute calldata its executions share${signed ? ", signed" : ""}`, () => {
    const spec = "MonadTen";
    const hash = `0x${"ab".repeat(32)}` as const;
    const timestamp = 1_700_000_000n;
    const credentialID = 1n;
    const work = 50_000;
    const items = Array.from({ length: 300 }, (_, i) => ({
      mutations: [i % 2],
      mutationData: [`0x${word(i).repeat(3)}` as const],
      authorizationData: [`0x${"cd".repeat(64 + (i % 70))}` as const],
    }));
    // Each execution alone does `work` besides its calldata and its own
    // check, every tenth a force-execute.
    const executions = items.map((batch, i) => {
      const calldata =
        i % 10 === 9
          ? encodeExecuteCalldata(
              hash,
              timestamp,
              { mutations: [], mutationData: [], authorizationData: [] },
              [BigInt(i)],
              { credentialID, signature: "0x" },
            )
          : encodeExecuteCalldata(hash, timestamp, batch, [], {
              credentialID,
              signature: "0x",
            });
      return {
        executeResult: {
          gas_used:
            21_000 + calldataCost(calldata).gas + work + senderGas(spec),
          access_list: [],
          slot_writes: [],
        },
        calldata,
        shared: executeCalldataShare(calldata),
      };
    });
    const batched = items.filter((_, i) => i % 10 !== 9);
    const settlement = calldataCost(
      encodeExecuteCalldata(
        hash,
        timestamp + 1n,
        {
          mutations: batched.flatMap((batch) => batch.mutations),
          mutationData: batched.flatMap((batch) => batch.mutationData),
          authorizationData: batched.flatMap(
            (batch) => batch.authorizationData,
          ),
        },
        items.flatMap((_, i) => (i % 10 === 9 ? [BigInt(i)] : [])),
        { credentialID, signature: signed ? `0x${"ee".repeat(65)}` : "0x" },
      ),
    );
    const check = signed
      ? SCHEDULER_AUTHORIZATION_GAS[spec].signature.warm
      : senderGas(spec);
    const limit = gasLimit(spec, executions, signed);
    const largest = Math.max(
      ...executions.map(({ executeResult }) => executeResult.gas_used),
    );
    const unshared = gasLimit(
      spec,
      executions.map(({ shared: _, ...execution }) => execution),
      signed,
    );
    const charged = limit - Math.ceil(largest / 63) - 1 - 2_300;

    expect(charged).toBeGreaterThanOrEqual(
      21_000 + settlement.gas + items.length * work + check,
    );
    expect(charged).toBeGreaterThanOrEqual(21_000 + 10 * settlement.tokens);
    // Each execution after the first leaves out its head of 260 bytes and its
    // empty authorization of 96.
    expect(limit).toBeLessThan(unshared - 299 * 1_300);
  });
}

test("an execution's share of execute calldata is its head and its empty authorization", () => {
  const calldata = encodeExecuteCalldata(
    `0x${"ab".repeat(32)}`,
    1_700_000_000n,
    {
      mutations: [1],
      mutationData: [`0x${"cd".repeat(40)}`],
      authorizationData: [`0x${"ef".repeat(100)}`],
    },
    [],
    { credentialID: 1n, signature: "0x" },
  );
  const bytes = Buffer.from(calldata.slice(2), "hex");
  const shared = calldataCost(
    `0x${Buffer.concat([bytes.subarray(0, 260), bytes.subarray(-96)]).toString("hex")}`,
  );

  // Less its two offsets' growth.
  expect(executeCalldataShare(calldata)).toEqual({
    gas: shared.gas - 48,
    tokens: shared.tokens - 12,
  });
});
