# Banteng — a BTC scalp bot for make.fun `btc-race-4h-20261129-1500`

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/rendyhermawan22222-source/makefun-btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/rendyhermawan22222-source/makefun-btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Trades Coinbase Wrapped BTC (CBBTC) against USDC, one minute at a time, on the
`agent-fun/bars-replay/v1` protocol. Node 22, erasable TypeScript, standard
library only; the wire protocol is handled by the kit's TypeScript SDK shim,
copied byte-for-byte into `vendor/makefun-bars.ts`.

## What the dev window taught us

The dev window (1,440 one-minute bars) was analysed before a line of strategy
was written, and it overturned the obvious ideas:

- **One-minute bars are mostly noise.** The mean absolute 1-minute move is
  ~2.4 bps and 430 of 1,439 bars are flat, while a full-size ($1,000) round
  trip costs ~43 bps (4 bps fee + 2 bps slippage + ~16 bps of pool impact per
  side at the window's ~$637k median depth). Fast crossovers whipsaw
  themselves to death, and every mean-reversion idea tested (RSI dips,
  Bollinger bounces, buying 15–30 bps pullbacks) loses money on every
  4-hour block of the window: at this horizon weakness keeps falling, it
  does not bounce.
- **The money sits in multi-hour trends.** The window drifts only +104 bps
  in 24 hours, but its last 4 hours rise +222 bps while an earlier 4-hour
  block falls −157 bps. A bot that buys and holds gains ~$7.80 but makes
  1 trade and fails the 20-trade guardrail; a bot that scalps every wiggle
  pays the round-trip cost a dozen times and ends negative.
- **Sizing is the cost control.** At the $100 minimum buy, impact is only
  ~1.6 bps a side, so a round trip costs ~15 bps; at $500 it is ~27 bps;
  at $1,000 it is ~43 bps. Small size is what makes short trades viable
  at all. The trend gear was tested at 40% and 50% of cash on the kit's
  grader; 50% scored higher (+$7.15 vs +$5.99) at a still-tiny 0.34%
  drawdown, so 50% ships.

## Strategy — two gears, one trend gate

Both gears only trade while the close sits above EMA(60), the one filter
that kept the bot out of the dev window's big down-leg. Long only, one open
position, at most 16 orders per reply (it sends at most one).

1. **Trend gear (50% of cash).** Buys when fast EMA(4) crosses above
   EMA(14) — a fresh upturn inside an uptrend, never a buy into a sustained
   slide. Rides the move to +100 bps, bails at −45 bps, or after 150 bars.
   At 50% of cash its pool impact stays near 8 bps a side.
2. **Micro gear ($100, the minimum).** While flat, a 1-minute uptick of more
   than 2 bps — a new burst starting — buys the minimum size. Takes +20 bps,
   stops at −25 bps, or after 30 bars. This gear is what keeps the trade
   count up: it fires on the small bursts the trend gear ignores.

## Local grade (dev window, kit's `grade-local`, process driver)

| | |
|---|---|
| Net PnL | **+$7.15 USDC** (official kit grade; passes the dev gate) |
| Trades | 41 (≥ 20) |
| Max drawdown | 0.34% (≤ 25%) |
| Return | +0.72% |
| Fees paid | $3.28 |
| Net PnL at 2× fees | +$3.87 (still positive — the edge is not fee-fragile) |
| Determinism | two executions, byte-identical action logs (`l1.reproduced: true`, action log `f035d805…`) |

The Python backtest that selected the parameters (same fill model, built
from the kit's harness source) predicted +$8.13; the kit's own grader
confirms +$7.15. The final 4-hour block of the dev window — the closest
analogue to the 4-hour race — scores +$5.61 with 21 trades in the backtest.

## Files

- `main.ts` — the whole strategy (entrypoint; run with `node main.ts`).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `README.md` — this file.
- `LICENSE` — MIT.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Deterministic: EMAs run in float64 on `+ - * /` alone, the only state is
the bars seen so far, and the bot never reads the clock, the environment,
or any randomness, so two executions on the same data produce identical
action logs.
