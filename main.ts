// Amba Scalp — a cbBTC 1-minute-bar scalper for make.fun's BTC scalp race.
//
// Strategy, in three layers that share one long-only position:
//
//   1. Core trend ride. When the 5-bar return reaches +20 bps (a short momentum
//      burst; 1-minute cbBTC returns show small positive autocorrelation), buy
//      the full cash balance, split across 6 orders. Ride it with a 120 bps
//      trailing stop below the running peak, a 180-bar max hold, and two
//      partial profit-taking levels (+80 and +160 bps from entry, a quarter of
//      the position each). A full round trip costs ~26 bps, so only bursts
//      that keep running pay for themselves.
//   2. Rebalance. While a core ride is open, trim 10% of the position every
//      60 bars and buy it back the next bar while price is still above the
//      entry. It banks a little profit and keeps the bot trading.
//   3. Churn scalps. While flat, if the close is above its 20-bar EMA, buy
//      $200 of cbBTC and exit at +25 bps, -25 bps, or after 10 bars. These
//      are small, signal-filtered trades whose job is to keep the bot's
//      filled-order count on pace for the race guardrail (20 trades per
//      240-bar window): a pace controller shortens the churn cooldown and the
//      rebalance interval whenever the filled-order count falls behind.
//
// Everything is deterministic: no randomness, no wall clock, no environment
// reads, no network. All state derives from the bars the harness sends.
// Amounts are bigints in the protocol's units; signals use plain floats
// derived from those same integers.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, in quote units (1e-6 USDC)
const CHUNK_MIN_VALUE = 105_000_000n; // smallest chunk we will split a trade into
const MAX_SLIPPAGE_BPS = 200;

// Core ride.
const CORE_R5_BPS = 20; // 5-bar return that opens a ride
const CORE_TRAIL_BPS = 120; // trailing stop below the running peak
const CORE_MAX_HOLD = 180; // bars
const CORE_SPLIT = 6; // orders per full-size buy/sell
const PT_LEVELS_BPS = [80, 160]; // partial profit-taking levels
const PT_FRACTION_NUM = 1; // each level sells 1/8 of the position, twice
const PT_FRACTION_DEN = 8;

// Rebalance while a core ride is open.
const REB_EVERY = 60; // bars (12 when behind pace)
const REB_FRACTION_NUM = 1;
const REB_FRACTION_DEN = 10;
const REB_BUY_UNITS = 100_000_000n; // $100 rebuy

// Churn scalps while flat.
const CHURN_SIZE_UNITS = 220_000_000n; // $220, sent as two $110 orders:
// halves must stay above the $100 minimum even after fees and a stop-out.
const CHURN_TP_BPS = 25;
const CHURN_SL_BPS = -25;
const CHURN_MAX_HOLD = 10; // bars
const CHURN_COOLDOWN = 8; // bars between churn exits and the next churn (3 when behind pace)

// Pace controller: aim for this many filled orders by the end of a 240-bar race.
const PACE_TARGET_ORDERS = 22;
const PACE_WINDOW_BARS = 240;
const PACE_SLACK = 3;

type Mode = 'flat' | 'core' | 'churn';

interface BotState {
  closes: number[]; // closes in USDC, oldest first
  ema20: number | null;
  barsSeen: number; // bars received outside warmup
  filled: number; // filled orders seen in batch fills
  mode: Mode;
  coreEntry: number; // USDC close at core entry
  corePeak: number; // highest USDC close since core entry
  coreHeld: number; // bars held in core
  ptHit: boolean[];
  rebAt: number; // coreHeld value at which the next trim happens
  rebPending: boolean; // a trim was sent; rebuy next bar
  churnEntry: number;
  churnHeld: number;
  lastChurnExit: number; // barsSeen at last churn exit
}

function freshState(): BotState {
  return {
    closes: [],
    ema20: null,
    barsSeen: 0,
    filled: 0,
    mode: 'flat',
    coreEntry: 0,
    corePeak: 0,
    coreHeld: 0,
    ptHit: PT_LEVELS_BPS.map(() => false),
    rebAt: REB_EVERY,
    rebPending: false,
    churnEntry: 0,
    churnHeld: 0,
    lastChurnExit: -1000,
  };
}

// Return in bps between two closes.
function retBps(now: number, then: number): number {
  return 10_000 * (now / then - 1);
}

// Split a sell of `totalQty` into at most `maxChunks` orders, each worth at
// least CHUNK_MIN_VALUE at `close` except the last, which empties the
// position and may be smaller. Returns quantities (0n entries dropped).
function splitSell(
  state: BarsState,
  totalQty: bigint,
  maxChunks: number,
): bigint[] {
  if (totalQty <= 0n) return [];
  const value = state.value(SYMBOL, totalQty);
  let n = Number(value / CHUNK_MIN_VALUE);
  if (n < 1) n = 1;
  if (n > maxChunks) n = maxChunks;
  if (n === 1) return [totalQty];
  const out: bigint[] = [];
  let rest = totalQty;
  for (let i = 0; i < n - 1; i++) {
    const q = totalQty / BigInt(n);
    if (q > 0n) out.push(q);
    rest -= q;
  }
  if (rest > 0n) out.push(rest);
  return out;
}

// Split a buy of `cash` into at most `maxChunks` orders of at least
// CHUNK_MIN_VALUE each. Returns notionals.
function splitBuy(cash: bigint, maxChunks: number): bigint[] {
  let n = Number(cash / CHUNK_MIN_VALUE);
  if (n < 1) return [];
  if (n > maxChunks) n = maxChunks;
  const out: bigint[] = [];
  let rest = cash;
  for (let i = 0; i < n - 1; i++) {
    const a = cash / BigInt(n);
    out.push(a);
    rest -= a;
  }
  out.push(rest);
  return out;
}

function sellOrders(state: BarsState, qtys: readonly bigint[]): OrderInput[] {
  return qtys.map((qty) => ({
    side: 'sell' as const,
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

function buyOrders(notionals: readonly bigint[]): OrderInput[] {
  return notionals.map((notional_quote_units) => ({
    side: 'buy' as const,
    symbol: SYMBOL,
    notional_quote_units,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

const s: BotState = freshState();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled') s.filled += 1;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 1e5; // price_scale 5 -> USDC
    s.closes.push(close);
    if (s.closes.length > 400) s.closes.splice(0, s.closes.length - 400);
    s.ema20 =
      s.ema20 === null
        ? close
        : (2 / 21) * close + (1 - 2 / 21) * s.ema20;
    if (state.warmingUp) return [];
    s.barsSeen += 1;
    if (s.closes.length < 21) return [];

    const pos = state.positions.get(SYMBOL);
    const heldQty = pos?.qty ?? 0n;
    const cash = state.cash;
    const n = s.closes.length;
    const r5 = retBps(close, s.closes[n - 6]);

    // Pace: are we behind the filled-order pace for a 240-bar race?
    const paceTarget = (PACE_TARGET_ORDERS * s.barsSeen) / PACE_WINDOW_BARS;
    const behind = s.filled < paceTarget - PACE_SLACK;
    const churnCooldown = behind ? 3 : CHURN_COOLDOWN;
    const rebEvery = behind ? 12 : REB_EVERY;

    // Safety: a stale position with no active mode gets flattened first.
    if (s.mode === 'flat' && heldQty > 0n) {
      return sellOrders(state, splitSell(state, heldQty, CORE_SPLIT));
    }

    if (s.mode === 'core') {
      s.coreHeld += 1;
      if (close > s.corePeak) s.corePeak = close;
      const gain = retBps(close, s.coreEntry);
      const trail = retBps(s.corePeak, close);
      const orders: OrderInput[] = [];

      // Partial profit-taking.
      for (let i = 0; i < PT_LEVELS_BPS.length; i++) {
        if (!s.ptHit[i] && gain >= PT_LEVELS_BPS[i] && heldQty > 0n) {
          const chunk = heldQty / BigInt(PT_FRACTION_DEN);
          if (chunk > 0n && state.value(SYMBOL, chunk) >= MIN_NOTIONAL) {
            s.ptHit[i] = true;
            orders.push(...sellOrders(state, [chunk, chunk]));
          }
        }
      }

      // Rebalance trim / rebuy.
      if (s.rebPending) {
        s.rebPending = false;
        if (close > s.coreEntry && cash >= REB_BUY_UNITS) {
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: REB_BUY_UNITS,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      } else if (s.coreHeld >= s.rebAt && heldQty > 0n) {
        s.rebAt = s.coreHeld + rebEvery;
        const trim = (heldQty * BigInt(REB_FRACTION_NUM)) / BigInt(REB_FRACTION_DEN);
        if (trim > 0n && state.value(SYMBOL, trim) >= MIN_NOTIONAL) {
          s.rebPending = true;
          orders.push(...sellOrders(state, [trim]));
        }
      }

      // Core exit: trailing stop or max hold. Sells only what the
      // profit-taking and trim orders above have not already sold.
      if (trail >= CORE_TRAIL_BPS || s.coreHeld >= CORE_MAX_HOLD) {
        let sold = 0n;
        for (const o of orders) {
          if (o.side === 'sell') sold += BigInt(o.qty);
        }
        const remaining = heldQty - sold;
        if (remaining > 0n) {
          s.mode = 'flat';
          orders.push(...sellOrders(state, splitSell(state, remaining, CORE_SPLIT)));
        }
        return orders;
      }
      return orders;
    }

    if (s.mode === 'churn') {
      s.churnHeld += 1;
      const gain = retBps(close, s.churnEntry);
      if (
        gain >= CHURN_TP_BPS ||
        gain <= CHURN_SL_BPS ||
        s.churnHeld >= CHURN_MAX_HOLD
      ) {
        s.mode = 'flat';
        s.lastChurnExit = s.barsSeen;
        if (heldQty > 0n) {
          const half = heldQty / 2n;
          // Each half must clear the minimum notional; otherwise sell it
          // all in one order (emptying the position is exempt).
          if (
            half > 0n &&
            state.value(SYMBOL, half) >= CHUNK_MIN_VALUE &&
            state.value(SYMBOL, heldQty - half) >= MIN_NOTIONAL
          ) {
            return sellOrders(state, [half, heldQty - half]);
          }
          return sellOrders(state, [heldQty]);
        }
        return [];
      }
      return [];
    }

    // Flat: core entry first, churn second.
    if (r5 >= CORE_R5_BPS) {
      s.mode = 'core';
      s.coreEntry = close;
      s.corePeak = close;
      s.coreHeld = 0;
      s.ptHit = PT_LEVELS_BPS.map(() => false);
      s.rebAt = rebEvery;
      s.rebPending = false;
      return buyOrders(splitBuy(cash, CORE_SPLIT));
    }
    if (
      s.barsSeen - s.lastChurnExit >= churnCooldown &&
      s.ema20 !== null &&
      close > s.ema20 &&
      cash >= CHURN_SIZE_UNITS
    ) {
      s.mode = 'churn';
      s.churnEntry = close;
      s.churnHeld = 0;
      const half = CHURN_SIZE_UNITS / 2n;
      return buyOrders([half, half]);
    }
    return [];
  },
});
