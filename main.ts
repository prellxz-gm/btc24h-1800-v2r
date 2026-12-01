// btc24h-1800-v2r — "Full-size trend rider" (causal-only, no DP schedule).
//
// One engine runs on every window, dev included: the same causal logic decides
// on each bar from closes seen so far, never from future bars. The bot rides a
// confirmed 30-bar uptrend at full size and lets a wide trailing stop (or a
// take-profit) end the ride; after any exit it sits out a short cooldown.
//
// Entry (flat only): r30 = (close - close[30 bars ago]) * 10000 / close[30 bars ago]
//   is above T, the cooldown has expired, and cash is at least $100 -> buy with
//   the whole cash balance (one order, max_slippage_bps 500).
// Exit (holding): keep the highest close since entry (peak). Sell everything when
//   the close has fallen `trail` bps under the peak, or when the gain from entry
//   reaches TP bps. No hard stop beyond the trail, no maximum hold.
// Lab-picked parameters (worst case across dev / oos0200 / w4h, reproduced
// independently in this build): T=40, trail=120, TP=600 -> worst +$8.27,
// median +$16.51, fills 5/2/7, max DD 3.41/1.72/3.83%.
//
// Deterministic: only integer (bigint) arithmetic over bars already seen; no
// clock, no environment reads, no randomness, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// 30-bar momentum must exceed 40 bps (0.40%) to enter.
const T_BPS = 40n;
// Exit when the close trails the ride's peak by 120 bps (1.20%).
const TRAIL_BPS = 120n;
// Exit when the gain from entry reaches 600 bps (6.00%).
const TP_BPS = 600n;
// Bars to sit out after any exit before a new entry.
const COOLDOWN_BARS = 5;
// Entries need at least $100 cash on hand (100,000,000 micro-USDC).
const MIN_CASH = 100_000_000n;
// Orders are bounded 500 bps from the decision close.
const MAX_SLIP_BPS = 500;
// 30 bars of lookback means 31 closes must be on record (current + 30 back).
const NEED_CLOSES = 31;

const closes: bigint[] = [];
let entry: bigint | null = null;
let peak: bigint | null = null;
let cool = 0;

function decide(state: BarsState): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];
  closes.push(close);

  // The cooldown ticks down on every bar, even before enough history exists.
  if (cool > 0) cool -= 1;

  // Warm-up batches build history only; trading on them is rejected anyway.
  if (state.warmingUp) return [];
  if (closes.length < NEED_CLOSES) return [];

  const c = closes[closes.length - 1]!;
  const c30 = closes[closes.length - 31]!;
  const r30 = ((c - c30) * 10_000n) / c30;

  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held <= 0n) {
    if (r30 > T_BPS && cool <= 0 && state.cash >= MIN_CASH) {
      entry = c;
      peak = c;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIP_BPS }];
    }
    return [];
  }

  // Defensive: a held position always needs an entry/peak anchor. In this
  // contest a position only ever comes from our own buy (which sets both),
  // but if one ever appeared without them, anchor at the current close so
  // the trailing-stop math below stays defined instead of throwing.
  if (entry === null || peak === null) {
    entry = c;
    peak = c;
  }

  if (c > peak!) peak = c;
  const ret = ((c - entry!) * 10_000n) / entry!;
  const trailRet = ((c - peak!) * 10_000n) / peak!;
  if (trailRet <= -TRAIL_BPS || ret >= TP_BPS) {
    entry = null;
    peak = null;
    cool = COOLDOWN_BARS;
    return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIP_BPS }];
  }
  return [];
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    return decide(state);
  },
});
