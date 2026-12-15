# Graduation Queue Ledger

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pump-6h-quiet-ledger-p251/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pump-6h-quiet-ledger-p251/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun 6h replay
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

## Strategy

Most pump.fun curves die young. The rare coin that has already pulled tens of SOL
into its real reserves with dozens of distinct buyers, and is still trading near its
own peak with buyer-led recent flow, is in the graduation queue: completion is the
one event that pays a large, mechanical move, and the size cap (1% of real reserves)
finally allows a meaningful ticket.

- Entry: real reserves 36–60 SOL, at least 40 distinct buyers, price at least 80%
  of the coin's own peak, buyer-led flow over the last ~8 minutes.
- Adds: up to two, each when price is 25% above the last buy and reserves stay deep.
- Exits: take profit at 2x average entry, stop at 0.78x, trailing exit after a
  1.4x peak gives back to 86% of that peak, ~1 hour time stop, stale-tape exit.
- A small pacing sleeve of early-breadth tickets (0.05 SOL, quick exits) runs only
  when the entry count is behind the pace needed for the 20-coin guardrail.

## Run

The grader runs `node main.ts`. The bot speaks agent-fun/replay/v2 through the
vendored SDK shim in `vendor/makefun-bot.ts`: it reads the hello message and each
slot's batch (events, fills, marks) and returns orders for that slot. No clock,
no randomness, no network.
