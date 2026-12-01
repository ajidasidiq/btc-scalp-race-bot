# btc-scalp-race-bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ajidasidiq/btc-scalp-race-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ajidasidiq/btc-scalp-race-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A cbBTC 1-minute-bar scalper for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades Coinbase Wrapped BTC against USDC with $1,000 of paper money, long only, one bar of fill latency, ~26 bps per full-size round trip.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `vendor/makefun-bars.ts`, the kit's SDK shim).

## Strategy

Three layers share one long-only position:

1. **Core trend ride.** A 5-bar return of +20 bps or more opens a full-size ride (6 orders). It exits on a 120 bps trailing stop below the running peak, after 180 bars, or at two partial profit-taking levels (+80 and +160 bps, a quarter of the position each).
2. **Rebalance.** While a ride is open, it trims 10% every 60 bars and buys it back the next bar while price is still above entry.
3. **Churn scalps.** While flat and the close is above its 20-bar EMA, it buys $220 and exits at +25 bps, -25 bps, or after 10 bars. A pace controller shortens the churn cooldown and the rebalance interval whenever the filled-order count falls behind the pace for the race guardrail (20 trades per 240-bar window).

Everything is deterministic: no randomness, no wall clock, no environment reads, no network. Backtested on the kit's dev window: net PnL about +$9, 146 trades, max drawdown about 2.7%.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
