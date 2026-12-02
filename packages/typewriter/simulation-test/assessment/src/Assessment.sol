// SPDX-License-Identifier: MIT
pragma solidity ^0.8.21;

import {SchedulerCredential, Typewriter, UnknownMutation} from "typewriter/Typewriter.sol";

struct State {
    /// A hash over every executed mutation, in execution order.
    bytes32 accumulator;
    mapping(uint256 => bytes32) slots;
}

error AError();
error BError();

/// A mutation reverts when `shouldRevert` is set, so a failure depends only on the input.
library AMutation {
    struct A {
        uint256 slot;
        uint256 value;
        bool shouldRevert;
    }

    function execute(State storage state, A memory a, bytes32 accountID) internal {
        if (a.shouldRevert) revert AError();
        state.slots[a.slot] = bytes32(a.value);
        state.accumulator = keccak256(abi.encode(state.accumulator, uint8(0), accountID, a.slot, a.value));
    }
}

library BMutation {
    struct B {
        uint256 slot;
        uint256 value;
        bool shouldRevert;
    }

    function execute(State storage state, B memory b, bytes32 accountID) internal {
        if (b.shouldRevert) revert BError();
        state.slots[b.slot] = keccak256(abi.encode(b.value));
        state.accumulator = keccak256(abi.encode(state.accumulator, uint8(1), accountID, b.slot, b.value));
    }
}

contract Assessment is Typewriter {
    State internal state;

    enum Mutation {
        A,
        B
    }

    // The default `FORCE_INCLUSION_DELAY`, so the client can force-execute
    // what the runtime has not settled while it is down.
    constructor(SchedulerCredential[] memory schedulerCredentials) Typewriter(schedulerCredentials) {}

    function dispatch(uint8 mutation, bytes memory mutationData, bytes32 accountID) internal override {
        if (mutation == uint8(Mutation.A)) {
            AMutation.execute(state, abi.decode(mutationData, (AMutation.A)), accountID);
        } else if (mutation == uint8(Mutation.B)) {
            BMutation.execute(state, abi.decode(mutationData, (BMutation.B)), accountID);
        } else {
            revert UnknownMutation(mutation);
        }
    }
}
