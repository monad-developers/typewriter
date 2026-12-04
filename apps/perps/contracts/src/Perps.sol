// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SchedulerCredential, Typewriter, UnknownMutation, UnknownPrivilegedMutation} from "typewriter/Typewriter.sol";

/// One perpetual market, traded at the oracle price. Amounts and prices have 6 decimals: a `size` of 1e6 is one
/// unit of the asset, and a `price` or `collateral` of 1e6 is one dollar.
struct State {
    /// The oracle price, which only the scheduler sets.
    int256 price;
    /// Every account that has traded, for the runtime to find accounts to liquidate.
    bytes32[] traders;
    mapping(bytes32 => Account) accounts;
}

struct Account {
    /// Deposits plus realized profit and loss.
    int256 collateral;
    /// Long if positive, short if negative.
    int256 size;
    /// The price that `size` was last settled at.
    int256 entryPrice;
    bool traded;
}

int256 constant ONE = 1e6;
// A trade must leave equity of at least 10% of the position's value: 10x leverage at most.
int256 constant INITIAL_MARGIN_DIVISOR = 10;
// A position whose equity falls below 5% of its value is liquidated.
int256 constant MAINTENANCE_MARGIN_DIVISOR = 20;

error NoPrice();
error InsufficientMargin();

/// Collateral plus the position's profit or loss at `price`.
function equity(Account storage account, int256 price) view returns (int256) {
    return account.collateral + account.size * (price - account.entryPrice) / ONE;
}

/// The position's value at `price`.
function notional(Account storage account, int256 price) view returns (int256) {
    int256 size = account.size < 0 ? -account.size : account.size;
    return size * price / ONE;
}

function isLiquidatable(Account storage account, int256 price) view returns (bool) {
    return equity(account, price) * MAINTENANCE_MARGIN_DIVISOR < notional(account, price);
}

/// Realizes the position's profit or loss into collateral, so it reads as entered at `price`.
function settle(Account storage account, int256 price) {
    account.collateral = equity(account, price);
    account.entryPrice = price;
}

library DepositMutation {
    /// Demo funds, credited instantly.
    struct Deposit {
        uint256 amount;
    }

    function execute(State storage state, Deposit memory deposit, bytes32 accountID) internal {
        // casting to 'int256' is safe because demo deposits are far below 2^255
        // forge-lint: disable-next-line(unsafe-typecast)
        state.accounts[accountID].collateral += int256(deposit.amount);
    }
}

library TradeMutation {
    /// Buys `size` at the oracle price if positive, or sells if negative.
    struct Trade {
        int256 size;
    }

    function execute(State storage state, Trade memory trade, bytes32 accountID) internal {
        int256 price = state.price;
        if (price <= 0) revert NoPrice();
        Account storage account = state.accounts[accountID];
        settle(account, price);
        account.size += trade.size;
        if (equity(account, price) * INITIAL_MARGIN_DIVISOR < notional(account, price)) {
            revert InsufficientMargin();
        }
        if (!account.traded) {
            account.traded = true;
            state.traders.push(accountID);
        }
    }
}

library SetPriceMutation {
    struct SetPrice {
        int256 price;
    }

    function execute(State storage state, SetPrice memory setPrice) internal {
        state.price = setPrice.price;
    }
}

library LiquidateMutation {
    /// Closes `account`'s position at the oracle price if it is below maintenance margin, and does nothing
    /// otherwise. Losses beyond the account's collateral are written off.
    struct Liquidate {
        bytes32 account;
    }

    function execute(State storage state, Liquidate memory liquidate) internal {
        Account storage account = state.accounts[liquidate.account];
        if (!isLiquidatable(account, state.price)) return;
        settle(account, state.price);
        account.size = 0;
        if (account.collateral < 0) account.collateral = 0;
    }
}

contract Perps is Typewriter {
    enum Mutation {
        Deposit,
        Trade
    }

    enum PrivilegedMutation {
        SetPrice,
        Liquidate
    }

    State internal state;

    constructor(SchedulerCredential[] memory schedulerCredentials) Typewriter(schedulerCredentials) {}

    function dispatch(uint8 mutation, bytes memory mutationData, bytes32 accountID) internal override {
        if (mutation == uint8(Mutation.Deposit)) {
            DepositMutation.execute(state, abi.decode(mutationData, (DepositMutation.Deposit)), accountID);
        } else if (mutation == uint8(Mutation.Trade)) {
            TradeMutation.execute(state, abi.decode(mutationData, (TradeMutation.Trade)), accountID);
        } else {
            revert UnknownMutation(mutation);
        }
    }

    function dispatchPrivileged(uint8 mutation, bytes memory mutationData) internal override {
        if (mutation == uint8(PrivilegedMutation.SetPrice)) {
            SetPriceMutation.execute(state, abi.decode(mutationData, (SetPriceMutation.SetPrice)));
        } else if (mutation == uint8(PrivilegedMutation.Liquidate)) {
            LiquidateMutation.execute(state, abi.decode(mutationData, (LiquidateMutation.Liquidate)));
        } else {
            revert UnknownPrivilegedMutation(mutation);
        }
    }
}
