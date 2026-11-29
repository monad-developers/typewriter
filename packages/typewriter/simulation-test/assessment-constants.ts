import type { TypewriterSolidityEntrypoint } from "../src";

export const STORAGE_LAYOUT = {
  storage: [
    {
      astId: 856,
      contract: "src/Assessment.sol:Assessment",
      label: "accounts",
      offset: 0,
      slot: "0",
      type: "t_mapping(t_bytes32,t_struct(Account)26_storage)",
    },
    {
      astId: 860,
      contract: "src/Assessment.sol:Assessment",
      label: "queue",
      offset: 0,
      slot: "1",
      type: "t_array(t_struct(QueuedMutation)803_storage)dyn_storage",
    },
    {
      astId: 862,
      contract: "src/Assessment.sol:Assessment",
      label: "executionIndex",
      offset: 0,
      slot: "2",
      type: "t_uint256",
    },
    {
      astId: 864,
      contract: "src/Assessment.sol:Assessment",
      label: "executionHash",
      offset: 0,
      slot: "3",
      type: "t_bytes32",
    },
    {
      astId: 867,
      contract: "src/Assessment.sol:Assessment",
      label: "scheduler",
      offset: 0,
      slot: "4",
      type: "t_struct(Scheduler)159_storage",
    },
    {
      astId: 2488,
      contract: "src/Assessment.sol:Assessment",
      label: "state",
      offset: 0,
      slot: "7",
      type: "t_struct(State)2356_storage",
    },
  ],
  types: {
    "t_array(t_struct(Credential)15_storage)dyn_storage": {
      encoding: "dynamic_array",
      label: "struct Credential[]",
      numberOfBytes: "32",
      base: "t_struct(Credential)15_storage",
    },
    "t_array(t_struct(QueuedMutation)803_storage)dyn_storage": {
      encoding: "dynamic_array",
      label: "struct Typewriter.QueuedMutation[]",
      numberOfBytes: "32",
      base: "t_struct(QueuedMutation)803_storage",
    },
    "t_array(t_struct(SchedulerCredential)148_storage)dyn_storage": {
      encoding: "dynamic_array",
      label: "struct SchedulerCredential[]",
      numberOfBytes: "32",
      base: "t_struct(SchedulerCredential)148_storage",
    },
    t_bool: {
      encoding: "inplace",
      label: "bool",
      numberOfBytes: "1",
    },
    t_bytes32: {
      encoding: "inplace",
      label: "bytes32",
      numberOfBytes: "32",
    },
    t_bytes_storage: {
      encoding: "bytes",
      label: "bytes",
      numberOfBytes: "32",
    },
    "t_enum(KeyType)5": {
      encoding: "inplace",
      label: "enum KeyType",
      numberOfBytes: "1",
    },
    "t_enum(SchedulerRole)137": {
      encoding: "inplace",
      label: "enum SchedulerRole",
      numberOfBytes: "1",
    },
    "t_mapping(t_bytes32,t_struct(Account)26_storage)": {
      encoding: "mapping",
      key: "t_bytes32",
      label: "mapping(bytes32 => struct Account)",
      numberOfBytes: "32",
      value: "t_struct(Account)26_storage",
    },
    "t_mapping(t_uint192,t_uint64)": {
      encoding: "mapping",
      key: "t_uint192",
      label: "mapping(uint192 => uint64)",
      numberOfBytes: "32",
      value: "t_uint64",
    },
    "t_mapping(t_uint256,t_bool)": {
      encoding: "mapping",
      key: "t_uint256",
      label: "mapping(uint256 => bool)",
      numberOfBytes: "32",
      value: "t_bool",
    },
    "t_mapping(t_uint256,t_bytes32)": {
      encoding: "mapping",
      key: "t_uint256",
      label: "mapping(uint256 => bytes32)",
      numberOfBytes: "32",
      value: "t_bytes32",
    },
    "t_struct(Account)26_storage": {
      encoding: "inplace",
      label: "struct Account",
      numberOfBytes: "96",
      members: [
        {
          astId: 19,
          contract: "src/Assessment.sol:Assessment",
          label: "credentials",
          offset: 0,
          slot: "0",
          type: "t_array(t_struct(Credential)15_storage)dyn_storage",
        },
        {
          astId: 21,
          contract: "src/Assessment.sol:Assessment",
          label: "rootCredentials",
          offset: 0,
          slot: "1",
          type: "t_uint256",
        },
        {
          astId: 25,
          contract: "src/Assessment.sol:Assessment",
          label: "nonces",
          offset: 0,
          slot: "2",
          type: "t_mapping(t_uint192,t_uint64)",
        },
      ],
    },
    "t_struct(Credential)15_storage": {
      encoding: "inplace",
      label: "struct Credential",
      numberOfBytes: "96",
      members: [
        {
          astId: 7,
          contract: "src/Assessment.sol:Assessment",
          label: "expiration",
          offset: 0,
          slot: "0",
          type: "t_uint40",
        },
        {
          astId: 10,
          contract: "src/Assessment.sol:Assessment",
          label: "keyType",
          offset: 5,
          slot: "0",
          type: "t_enum(KeyType)5",
        },
        {
          astId: 12,
          contract: "src/Assessment.sol:Assessment",
          label: "permissions",
          offset: 0,
          slot: "1",
          type: "t_uint256",
        },
        {
          astId: 14,
          contract: "src/Assessment.sol:Assessment",
          label: "publicKey",
          offset: 0,
          slot: "2",
          type: "t_bytes_storage",
        },
      ],
    },
    "t_struct(QueuedMutation)803_storage": {
      encoding: "inplace",
      label: "struct Typewriter.QueuedMutation",
      numberOfBytes: "96",
      members: [
        {
          astId: 796,
          contract: "src/Assessment.sol:Assessment",
          label: "mutation",
          offset: 0,
          slot: "0",
          type: "t_uint8",
        },
        {
          astId: 798,
          contract: "src/Assessment.sol:Assessment",
          label: "enqueuedTimestamp",
          offset: 1,
          slot: "0",
          type: "t_uint40",
        },
        {
          astId: 800,
          contract: "src/Assessment.sol:Assessment",
          label: "mutationData",
          offset: 0,
          slot: "1",
          type: "t_bytes_storage",
        },
        {
          astId: 802,
          contract: "src/Assessment.sol:Assessment",
          label: "authorizationData",
          offset: 0,
          slot: "2",
          type: "t_bytes_storage",
        },
      ],
    },
    "t_struct(Scheduler)159_storage": {
      encoding: "inplace",
      label: "struct Scheduler",
      numberOfBytes: "96",
      members: [
        {
          astId: 152,
          contract: "src/Assessment.sol:Assessment",
          label: "credentials",
          offset: 0,
          slot: "0",
          type: "t_array(t_struct(SchedulerCredential)148_storage)dyn_storage",
        },
        {
          astId: 154,
          contract: "src/Assessment.sol:Assessment",
          label: "rootCredentials",
          offset: 0,
          slot: "1",
          type: "t_uint256",
        },
        {
          astId: 158,
          contract: "src/Assessment.sol:Assessment",
          label: "usedNonces",
          offset: 0,
          slot: "2",
          type: "t_mapping(t_uint256,t_bool)",
        },
      ],
    },
    "t_struct(SchedulerCredential)148_storage": {
      encoding: "inplace",
      label: "struct SchedulerCredential",
      numberOfBytes: "64",
      members: [
        {
          astId: 139,
          contract: "src/Assessment.sol:Assessment",
          label: "expiration",
          offset: 0,
          slot: "0",
          type: "t_uint40",
        },
        {
          astId: 142,
          contract: "src/Assessment.sol:Assessment",
          label: "keyType",
          offset: 5,
          slot: "0",
          type: "t_enum(KeyType)5",
        },
        {
          astId: 145,
          contract: "src/Assessment.sol:Assessment",
          label: "role",
          offset: 6,
          slot: "0",
          type: "t_enum(SchedulerRole)137",
        },
        {
          astId: 147,
          contract: "src/Assessment.sol:Assessment",
          label: "publicKey",
          offset: 0,
          slot: "1",
          type: "t_bytes_storage",
        },
      ],
    },
    "t_struct(State)2356_storage": {
      encoding: "inplace",
      label: "struct State",
      numberOfBytes: "64",
      members: [
        {
          astId: 2351,
          contract: "src/Assessment.sol:Assessment",
          label: "accumulator",
          offset: 0,
          slot: "0",
          type: "t_bytes32",
        },
        {
          astId: 2355,
          contract: "src/Assessment.sol:Assessment",
          label: "slots",
          offset: 0,
          slot: "1",
          type: "t_mapping(t_uint256,t_bytes32)",
        },
      ],
    },
    t_uint192: {
      encoding: "inplace",
      label: "uint192",
      numberOfBytes: "24",
    },
    t_uint256: {
      encoding: "inplace",
      label: "uint256",
      numberOfBytes: "32",
    },
    t_uint40: {
      encoding: "inplace",
      label: "uint40",
      numberOfBytes: "5",
    },
    t_uint64: {
      encoding: "inplace",
      label: "uint64",
      numberOfBytes: "8",
    },
    t_uint8: {
      encoding: "inplace",
      label: "uint8",
      numberOfBytes: "1",
    },
  },
} as const;

export const MUTATIONS = {
  A: {
    id: 0,
    params: [
      {
        name: "slot",
        type: "uint256",
      },
      {
        name: "value",
        type: "uint256",
      },
      {
        name: "shouldRevert",
        type: "bool",
      },
    ],
  },
  B: {
    id: 1,
    params: [
      {
        name: "slot",
        type: "uint256",
      },
      {
        name: "value",
        type: "uint256",
      },
      {
        name: "shouldRevert",
        type: "bool",
      },
    ],
  },
  CreateAccount: {
    id: 253,
    params: [
      {
        name: "keyType",
        type: "uint8",
      },
      {
        name: "publicKey",
        type: "bytes",
      },
    ],
  },
  AddCredential: {
    id: 254,
    params: [
      {
        name: "expiration",
        type: "uint40",
      },
      {
        name: "keyType",
        type: "uint8",
      },
      {
        name: "permissions",
        type: "uint256",
      },
      {
        name: "publicKey",
        type: "bytes",
      },
    ],
  },
  RemoveCredential: {
    id: 255,
    params: [
      {
        name: "credentialID",
        type: "uint64",
      },
    ],
  },
} as const;

export type AssessmentStorage = typeof STORAGE_LAYOUT;
export type AssessmentMutations = typeof MUTATIONS;

export const ASSESSMENT_PROJECT = `${import.meta.dir}/assessment`;

/** The Solidity entrypoint of the assessment app. */
export const ASSESSMENT_ENTRYPOINT =
  `${ASSESSMENT_PROJECT}/src/Assessment.sol` as TypewriterSolidityEntrypoint<{
    storageLayout: AssessmentStorage;
    mutations: AssessmentMutations;
  }>;
