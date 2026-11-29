// Banteng — a BTC scalp bot for make.fun `btc-race-4h-20261129-1500`.
//
// Trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars, long only,
// one open position at a time, under the agent-fun/bars-replay/v1 protocol.
// Node 22, erasable TypeScript, standard library only; the wire protocol is
// handled by the kit's TypeScript SDK shim, copied byte-for-byte into
// vendor/makefun-bars.ts.
//
// What the dev window taught us (see README.md for the numbers):
//   - One-minute bars are mostly noise: the mean absolute 1-minute move is
//     ~2.4 bps while a full-size round trip costs ~43 bps (4 bps fee +
//     2 bps slippage + ~16 bps of pool impact per side at $1,000). Fast
//     crossovers whipsaw themselves to death, and buying short-term
//     weakness (RSI dips, Bollinger bounces) loses on every 4-hour block:
//     at this horizon weakness keeps falling, it does not bounce.
//   - The money sits in multi-hour trends: the dev window drifts only
//     +104 bps in 24 hours, but its last 4 hours rise +222 bps while an
//     earlier 4-hour block falls -157 bps. The bot therefore has two
//     gears and nothing else:
//       TREND (50% of cash): a fast EMA(4) crossing above EMA(14) while
//         the close sits above EMA(60) — a fresh upturn inside an
//         uptrend, never a buy into a sustained slide. It rides the move
//         to +100 bps, or bails at -45 bps, or after 150 bars.
//       MICRO ($100, the minimum): while flat and above EMA(60), a
//         1-minute uptick of more than 2 bps — a new burst starting —
//         buys the minimum size, where the round trip costs only ~15 bps.
//         It takes +20 bps, or stops at -25 bps, or after 30 bars.
//     Both gears are gated by the close being above EMA(60), the one
//     filter that kept the bot out of the dev window's big down-leg.
//   - Sizing is the cost control: the trend gear spends 50% of cash so
//     its impact stays near 8 bps a side; the micro gear spends the
//     $100 minimum so its impact is ~1.6 bps a side.
//
// Everything is deterministic: EMAs run in float64 on + - * / alone, the
// only state is the bars seen so far, and the bot never reads the clock,
// the environment, or any randomness.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- indicators ------------------------------------------------------------
const FAST_BARS = 4;
const SLOW_BARS = 14;
const TREND_BARS = 60;
/** A cross counts when the fast-minus-slow gap in bps moves past this. */
const CROSS_GAP_BPS = 2;
/** The micro gear fires on a 1-minute uptick bigger than this, in bps. */
const MICRO_JUMP_BPS = 2;

// --- sizing ----------------------------------------------------------------
/** The trend gear spends this share of cash, in bps (40%). */
const TREND_SIZE_BPS = 5000;
/** The micro gear always spends exactly this: the $100 minimum buy. */
const MICRO_NOTIONAL = 100_000_000n; // quote units (USDC, 6 decimals)

// --- exits, in bps of the position's cost ----------------------------------
const TREND_TP_BPS = 100;
const TREND_SL_BPS = 45;
const TREND_MAX_HOLD_BARS = 150;
const MICRO_TP_BPS = 20;
const MICRO_SL_BPS = 25;
const MICRO_MAX_HOLD_BARS = 30;

/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

type Gear = 'trend' | 'micro';

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  trend: Ema;
  /** fast-minus-slow gap in bps after this bar's close, once both are set. */
  gapBps: number | null;
  /** The same after the previous bar. */
  prevGapBps: number | null;
  /** The 1-minute return in bps ending at this bar's close, or null. */
  lastReturnBps: number | null;
  /** The close of the previous bar. */
  prevClose: number | null;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Fold a bar into its symbol's indicators. */
function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      trend: { span: TREND_BARS, warm: [], value: null },
      gapBps: null,
      prevGapBps: null,
      lastReturnBps: null,
      prevClose: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  if (s.prevClose !== null) s.lastReturnBps = ((c - s.prevClose) / s.prevClose) * 10000;
  s.prevClose = c;
  s.prevGapBps = s.gapBps;
  step(s.fast, c);
  step(s.slow, c);
  step(s.trend, c);
  s.gapBps = s.fast.value !== null && s.slow.value !== null ? ((s.fast.value - s.slow.value) / c) * 10000 : null;
  return s;
}

/** Whether the close sits above the 60-bar trend EMA. */
function aboveTrend(s: Series, close: number): boolean {
  return s.trend.value !== null && close > s.trend.value;
}

// --- position bookkeeping ---------------------------------------------------
/** Which gear opened the position currently held (set when its buy fills). */
let gear: Gear | null = null;
/** The gear of the buy order sent on the previous batch, awaiting its fill. */
let pendingGear: Gear | null = null;
/** Bars the current position has been held (batches where it was present). */
let holdBars = 0;

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    // A buy that filled on this batch opens a position in its gear.
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy' && pendingGear !== null) {
        gear = pendingGear;
        pendingGear = null;
        holdBars = 0;
      }
    }

    const { caps, fees } = state.hello;
    const symbol = state.hello.symbols[0]!.symbol;
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      if (!fresh.has(symbol)) return [];
      holdBars++;
      const value = state.value(symbol, held.qty);
      // PnL in bps of cost, in integers: (value - cost) * 10000 / cost.
      const pnlBps = Number(((value - held.cost) * 10000n) / held.cost);
      const tp = gear === 'trend' ? TREND_TP_BPS : MICRO_TP_BPS;
      const sl = gear === 'trend' ? TREND_SL_BPS : MICRO_SL_BPS;
      const maxHold = gear === 'trend' ? TREND_MAX_HOLD_BARS : MICRO_MAX_HOLD_BARS;
      if (pnlBps >= tp || pnlBps <= -sl || holdBars >= maxHold) {
        // The gear and hold count are cleared when the position is actually
        // gone (the flat branch below), so a sell the market refuses keeps
        // the position's own exits instead of falling back to the other gear.
        return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput].slice(
          0,
          caps.max_orders_per_bar,
        );
      }
      return [];
    }

    // Flat: no open position. A stale pending gear (a buy the market
    // refused) is forgotten so the next buy is judged on its own.
    pendingGear = null;
    gear = null;
    holdBars = 0;
    if (!fresh.has(symbol)) return [];
    const s = series.get(symbol)!;
    const close = Number(state.latest.get(symbol)!.c);
    if (!aboveTrend(s, close)) return [];

    // Trend gear: fast EMA crossing above slow EMA, inside an uptrend.
    if (s.gapBps !== null && s.prevGapBps !== null && s.gapBps > CROSS_GAP_BPS && s.prevGapBps <= CROSS_GAP_BPS) {
      let size = (state.cash * BigInt(TREND_SIZE_BPS)) / 10000n;
      const room = state.weightRoom(symbol);
      if (size > room) size = room;
      if (size >= BigInt(fees.min_notional_quote_units) && size <= state.cash) {
        pendingGear = 'trend';
        return [{ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }

    // Micro gear: a fresh 1-minute uptick while above the trend EMA.
    if (s.lastReturnBps !== null && s.lastReturnBps > MICRO_JUMP_BPS && state.cash >= MICRO_NOTIONAL) {
      pendingGear = 'micro';
      return [
        { side: 'buy', symbol, notional_quote_units: MICRO_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput,
      ];
    }
    return [];
  },
});
