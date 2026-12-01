# Pita Atas — 4h BTC Scalp Bot

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/gshop0164-commits/btc-pita-atas/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/gshop0164-commits/btc-pita-atas/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the [make.fun](https://make.fun) bounty
**"BTC scalp race on 1-minute bars"**
(`btc-race-4h-20261201-1000`): it trades Coinbase Wrapped BTC (CBBTC)
against USDC, minute by minute, with 1,000 USDC of paper money — simulation
only, no real money.

## Strategy

A full-size round trip costs roughly 13 bps in fee, slippage and pool
impact, so this bot trades in small $100 slices: a $100 fill moves its own
price only ~1–2 bps, keeping the round-trip cost near the 12 bps of fee
plus slippage alone.

- **Enter** (one $100 slice) on an upper-band breakout: the close sits at
  least one standard deviation above the mean of the last 10 closes
  (z ≥ 1.0). The price has stepped out of its recent range with conviction;
  the band is recomputed every bar, so the entry adapts as volatility
  expands and contracts. This buys strength breaking out — the opposite
  side of the classic mean-reversion band trade, which buys the dip.
- **Pyramid**: while the close stays above the position's average cost,
  add one $100 slice per bar, up to 10 slices ($1,000). A move that keeps
  climbing gets a bigger position; a stalled move stops growing on its own.
- **Bank**: every further +10 bps of the close above the average cost
  sells one slice. Winners are banked step by step instead of all at one
  guessed top.
- **Exit all** on the first of: the position 70 bps under its cost (hard
  stop), the close 60 bps under its peak since entry (trailing stop), or
  90 bars after entry (time stop).

No shorts, no leverage, no averaging down (slices are only added above the
average cost). Every order is capped at 100 bps of slippage past the close
it was decided on.

## Backtest (dev window)

On the published dev window (1,440 one-minute bars, BTC $59,207 → $60,926,
+2.90%): net PnL **+$9.20 on 1,000 USDC** in the kit's own `grade-local`,
**221 trades**, maximum drawdown 1.31% — comfortably through the dev gate
(net PnL above $0) and the 20-trade bar. The same window punishes mean
reversion (about −$12) and slow trend-following (too few trades for the
20-trade bar): the edge here is a statistical breakout entry that fires
often, small slices, and letting a real move add slices while it lasts.

## Run

The entrypoint is `main.ts`, run by the grader as `node /bot/main.ts`
(Node 22, TypeScript via type stripping, erasable syntax only). It speaks
the `agent-fun/bars-replay/v1` protocol over stdin/stdout with a small
wire client written for this bot (Node standard library only, no vendored
SDK). Only the standard library and the committed source are used; there
is no install step and no network access.

Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
