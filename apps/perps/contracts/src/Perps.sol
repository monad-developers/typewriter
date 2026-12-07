// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {SchedulerCredential, Typewriter, UnknownMutation, UnknownPrivilegedMutation} from "typewriter/Typewriter.sol";

/// Perpetual markets traded at the oracle price, with one collateral balance per account across all of them. Amounts
/// and prices have 6 decimals: a `size` of 1e6 is one unit of the asset, and a `price` or `collateral` of 1e6 is one
/// dollar.
struct State {
    /// Each market's oracle price, which only the scheduler sets.
    mapping(uint256 market => int256) prices;
    /// Every account that has traded, for the runtime to find accounts to liquidate.
    bytes32[] traders;
    mapping(bytes32 => Account) accounts;
}

struct Account {
    /// Deposits plus realized profit and loss.
    int256 collateral;
    mapping(uint256 market => Position) positions;
    bool traded;
}

struct Position {
    /// Long if positive, short if negative.
    int256 size;
    /// The price that `size` was last settled at.
    int256 entryPrice;
}

uint256 constant MARKET_COUNT = 3;
int256 constant ONE = 1e6;
// A trade may leave positions worth at most 50x equity, and positions worth more than that are liquidated.
int256 constant MAX_LEVERAGE = 50;

error NoPrice();
error UnknownMarket();
error InsufficientMargin();

/// Collateral plus every position's profit or loss at the oracle prices.
function equity(State storage state, Account storage account) view returns (int256 total) {
    total = account.collateral;
    for (uint256 market; market < MARKET_COUNT; market++) {
        Position storage position = account.positions[market];
        total += position.size * (state.prices[market] - position.entryPrice) / ONE;
    }
}

/// The value of every position at the oracle prices.
function notional(State storage state, Account storage account) view returns (int256 total) {
    for (uint256 market; market < MARKET_COUNT; market++) {
        int256 size = account.positions[market].size;
        total += (size < 0 ? -size : size) * state.prices[market] / ONE;
    }
}

function isOverLeveraged(State storage state, Account storage account) view returns (bool) {
    return equity(state, account) * MAX_LEVERAGE < notional(state, account);
}

/// Realizes a position's profit or loss into collateral, so it reads as entered at the oracle price.
function settle(State storage state, Account storage account, uint256 market) {
    Position storage position = account.positions[market];
    int256 price = state.prices[market];
    account.collateral += position.size * (price - position.entryPrice) / ONE;
    position.entryPrice = price;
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
    /// Buys `size` in `market` at the oracle price if positive, or sells if negative.
    struct Trade {
        uint256 market;
        int256 size;
    }

    function execute(State storage state, Trade memory trade, bytes32 accountID) internal {
        if (trade.market >= MARKET_COUNT) revert UnknownMarket();
        if (state.prices[trade.market] <= 0) revert NoPrice();
        Account storage account = state.accounts[accountID];
        settle(state, account, trade.market);
        account.positions[trade.market].size += trade.size;
        if (isOverLeveraged(state, account)) revert InsufficientMargin();
        if (!account.traded) {
            account.traded = true;
            state.traders.push(accountID);
        }
    }
}

library SetPricesMutation {
    /// Every market's price, by market.
    struct SetPrices {
        int256[] prices;
    }

    function execute(State storage state, SetPrices memory setPrices) internal {
        if (setPrices.prices.length != MARKET_COUNT) revert UnknownMarket();
        for (uint256 market; market < MARKET_COUNT; market++) {
            state.prices[market] = setPrices.prices[market];
        }
    }
}

library LiquidateMutation {
    /// Closes every position of `account` at the oracle prices if they are worth more than 50x its equity, and does
    /// nothing otherwise. Losses beyond the account's collateral are written off.
    struct Liquidate {
        bytes32 account;
    }

    function execute(State storage state, Liquidate memory liquidate) internal {
        Account storage account = state.accounts[liquidate.account];
        if (!isOverLeveraged(state, account)) return;
        for (uint256 market; market < MARKET_COUNT; market++) {
            settle(state, account, market);
            account.positions[market].size = 0;
        }
        if (account.collateral < 0) account.collateral = 0;
    }
}

contract Perps is Typewriter {
    enum Mutation {
        Deposit,
        Trade
    }

    enum PrivilegedMutation {
        SetPrices,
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
        if (mutation == uint8(PrivilegedMutation.SetPrices)) {
            SetPricesMutation.execute(state, abi.decode(mutationData, (SetPricesMutation.SetPrices)));
        } else if (mutation == uint8(PrivilegedMutation.Liquidate)) {
            LiquidateMutation.execute(state, abi.decode(mutationData, (LiquidateMutation.Liquidate)));
        } else {
            revert UnknownPrivilegedMutation(mutation);
        }
    }
}
