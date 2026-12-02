// Asta Volatility-Adaptive Swing — stocks race 24h bot.
//
// Rides intraday uptrends on the two volatile names (NVDAX, TSLAX) only:
//   - entry T1 (60% of a 45%-of-equity target) when the 60-bar return first
//     crosses +0.6% with price above its 34-bar EMA (a real move, not noise),
//   - pyramid T2 (the rest of the target) when the 60-bar return crosses +1.0%,
//   - exit a third on a 0.6% trailing stop from the peak, a third on a
//     1.0% trailing stop, the rest on a 1.2% trailing stop, or everything
//     at +4% from the average entry cost,
//   - one ride per trend episode: no new entry until the 60-bar return has
//     gone negative since the last exit; a position lives at most 600 bars.
// QQQX/SPYX are left alone: their 1-minute moves are smaller than the ~35 bps
// a round trip costs, so trading them only pays fees.
//
// All price comparisons are exact bigint cross-multiplication; no floats, no
// clock, no randomness, no environment: the two graded runs match byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** The only symbols this bot trades: the two names with real intraday range. */
const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
/** Target position size, in bps of equity (caps.max_weight_bps is 5000). */
const TARGET_BPS = 4500n;
/** Share of the target bought as the first tranche, in percent. */
const T1_SHARE_PCT = 60n;
/** Entry: 60-bar return above 6/1000 (+0.6%). */
const ENTRY_NUM = 6n;
const ENTRY_DEN = 1000n;
/** Pyramid: 60-bar return above 10/1000 (+1.0%). */
const PYR_NUM = 10n;
const PYR_DEN = 1000n;
/** First trailing stop: 6/1000 (0.6%) below the peak. */
const TRAIL1_NUM = 6n;
/** Middle trailing stop: 10/1000 (1.0%) below the peak. */
const TRAILM_NUM = 10n;
/** Second trailing stop: 12/1000 (1.2%) below the peak. */
const TRAIL2_NUM = 12n;
const TRAIL_DEN = 1000n;
/** Take profit: 40/1000 (+4.0%) above the average entry cost. */
const TP_NUM = 40n;
const TP_DEN = 1000n;
/** A position is closed at the latest after this many bars. */
const MAX_HOLD_BARS = 600;
/** Bars of history needed before the first trade (60 for the return, 34 for the EMA, plus margin). */
const MIN_HISTORY = 130;
/** max_slippage_bps left wide open, like the kit baselines. */
const MAX_SLIPPAGE_BPS = 10_000;

interface SymState {
  /** Latest close per batch (carried forward when a bar is missing), by batch index. */
  closes: (bigint | null)[];
  /** 34-bar EMA of the closes, integer-truncated (deterministic). */
  ema34: bigint | null;
  /** Highest close since the current position opened. */
  peak: bigint;
  /** Bars since the current position opened. */
  age: number;
  /** A new episode may start only after the 60-bar return went negative. */
  armed: boolean;
  /** The pyramid tranche was already bought for this ride. */
  pyramided: boolean;
  /** A third of the position already left on the first trailing stop. */
  out1: boolean;
  /** A second third already left on the middle trailing stop. */
  out2: boolean;
}

const states = new Map<string, SymState>();

function freshState(): SymState {
  return { closes: [], ema34: null, peak: 0n, age: 0, armed: true, pyramided: false, out1: false, out2: false };
}

/** close[k] / close[k-60] - 1 compared against num/den, exactly (null when history is short). */
function ret60Above(closes: (bigint | null)[], num: bigint, den: bigint): boolean | null {
  const n = closes.length;
  if (n < 61) return null;
  const now = closes[n - 1];
  const then = closes[n - 61];
  if (now === null || then === null || then === 0n) return null;
  return now * den > then * (den + num);
}

/** True when close[k] is below close[k-60] (the 60-bar return went negative). */
function ret60Negative(closes: (bigint | null)[], ): boolean | null {
  const n = closes.length;
  if (n < 61) return null;
  const now = closes[n - 1];
  const then = closes[n - 61];
  if (now === null || then === null) return null;
  return now < then;
}

/** Average entry price (price-scale units) of a held position from its cost basis. */
function avgEntryPx(state: BarsState, symbol: string): bigint | null {
  const p = state.positions.get(symbol);
  const sym = state.symbols.get(symbol);
  if (p === undefined || sym === undefined || p.qty === 0n) return null;
  const scale = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (p.cost * 10n ** scale) / p.qty;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) states.set(symbol, freshState());
  },
  onBatch(state, _batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    for (const symbol of TRADE_SYMBOLS) {
      const st = states.get(symbol) ?? freshState();
      states.set(symbol, st);
      // Record this batch's close (the shim carries the latest forward on a gap)
      // and roll the 34-bar EMA: ema = (2*close + 33*ema) / 35, truncated.
      const close = state.close(symbol);
      st.closes.push(close);
      if (close !== null) {
        st.ema34 = st.ema34 === null ? close : (2n * close + 33n * st.ema34) / 35n;
      }
      if (st.closes.length < MIN_HISTORY || close === null) continue;

      const r60neg = ret60Negative(st.closes);
      if (r60neg === true) st.armed = true;

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        st.age += 1;
        if (close > st.peak) st.peak = close;
        const entryPx = avgEntryPx(state, symbol);
        let exited = false;
        if (entryPx !== null && entryPx > 0n) {
          // Take profit: +4% above the average entry cost sells everything.
          if (close * TP_DEN >= entryPx * (TP_DEN + TP_NUM)) {
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            exited = true;
          }
        }
        if (!exited && !st.out1 && close * TRAIL_DEN <= st.peak * (TRAIL_DEN - TRAIL1_NUM)) {
          // First trailing stop: a third of the position out at -0.6% from the peak.
          const third = held.qty / 3n;
          orders.push({ side: 'sell', symbol, qty: third > 0n ? third : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.out1 = true;
        } else if (!exited && st.out1 && !st.out2 && close * TRAIL_DEN <= st.peak * (TRAIL_DEN - TRAILM_NUM)) {
          // Middle trailing stop: a third out at -1.0% from the peak.
          const half = held.qty / 2n;
          orders.push({ side: 'sell', symbol, qty: half > 0n ? half : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.out2 = true;
        } else if (!exited && st.out2 && close * TRAIL_DEN <= st.peak * (TRAIL_DEN - TRAIL2_NUM)) {
          // Second trailing stop: the rest out at -1.2% from the peak.
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exited = true;
        } else if (!exited && st.age >= MAX_HOLD_BARS) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exited = true;
        }
        if (exited) {
          st.armed = false;
          st.pyramided = false;
          st.out1 = false;
          st.out2 = false;
          st.age = 0;
          continue;
        }
        // Pyramid: top the position up to the full target once the 60-bar
        // return crosses +1.0% (never in the same reply as an exit above).
        if (!st.pyramided) {
          const pyr = ret60Above(st.closes, PYR_NUM, PYR_DEN);
          if (pyr === true) {
            const target = (TARGET_BPS * state.equity) / 10_000n;
            const room = target - state.value(symbol, held.qty);
            const amt = room < state.cash ? room : state.cash;
            if (amt >= minNotional) {
              orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
              st.pyramided = true;
            }
          }
        }
        continue;
      }

      // No position: enter T1 when a fresh episode's 60-bar return crosses
      // +0.6% with price above its 34-bar EMA.
      if (!st.armed) continue;
      const entry = ret60Above(st.closes, ENTRY_NUM, ENTRY_DEN);
      if (entry !== true) continue;
      if (st.ema34 === null || close <= st.ema34) continue;
      const target = (TARGET_BPS * state.equity) / 10_000n;
      let amt = (target * T1_SHARE_PCT) / 100n;
      const room = state.weightRoom(symbol);
      if (amt > room) amt = room;
      if (amt > state.cash) amt = state.cash;
      if (amt < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      st.peak = close;
      st.age = 0;
      st.pyramided = false;
      st.out1 = false;
      st.out2 = false;
    }
    return orders;
  },
});
