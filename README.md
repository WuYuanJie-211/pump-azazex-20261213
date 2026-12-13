# Pump.fun Paper Sprint — Skin-in-the-Game Sniper

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/WuYuanJie-211/pump-azazex-20261213/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/WuYuanJie-211/pump-azazex-20261213/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A selective paper-trading bot for the `pumpfun-replay` harness (`agent-fun/replay/v2`,
ranked by net PnL): 10 SOL of paper money, at most 5 open positions, each reply's buys
on a coin capped at 1% of its real SOL reserve, 2 slots of fill latency, about 1.25%
curve fees per side. It speaks the line protocol directly: `hello` sets capital and
caps, each `batch` (slot, events, marks, fills, account) gets one `reply` with its
`orders`.

## Strategy

Most fresh coins die within minutes, and the ~2.5% round-trip fee punishes churn, so
the bot trades rarely and small. Studying the dev window trade by trade surfaced one
durable signal: coins whose creator put a modest amount of their own SOL in at
creation (about 0.25–1.5 SOL — real skin in the game, not a whale bundle) and that
then attract a quick crowd of other buyers pump hard enough to scalp.

- **Snipe (main mode).** Probe a coin in its first ~150 slots when the creator-buy
  band holds, price is still within 1.0–1.8× of creation, at least 4 buys from 3+
  distinct buyers landed recently, and net buy flow over the last 40 slots is
  positive. Size is the 1%-of-reserve cap (with a 10% safety margin).
- **Fast exits.** Take profit at +16%, a 4% trailing stop once up 7%, a hard stop at
  −7%, a momentum-death exit when sell flow takes over, and a 300-slot time stop.
  On bonding curves the peak is usually early; the bot sells into strength rather
  than riding trends.
- **Pace keeper.** The guardrails require 20 round trips of at least 0.01 SOL. If
  the selective mode falls behind that pace, the bot adds tiny 0.03 SOL scalps on
  liquid, still-rising curves (reserve ≥ 12 SOL, price within 15% of its peak,
  rising over the last 40 slots) purely to stay compliant.

The bot is a pure function of the batch stream — no clock, no randomness, no
environment reads — so its two grading executions produce byte-identical action logs.

## Run

`node main.ts` (Node 22.18+). The protocol shim is vendored at
`vendor/makefun-bot.ts` (the kit SDK, unchanged); the strategy lives in `main.ts`.

## Dev result

`grade-local` on the kit dev window: net PnL **+0.095 SOL**, 160 round trips over
148 coins, win rate 35%, max drawdown 1.1%, guardrails met. The bot was tuned
against a local replay simulator built from the kit dataset, then verified with the
kit's own grader; the two executions reproduce byte for byte.
