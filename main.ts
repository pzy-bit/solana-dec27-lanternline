// Lanternline — an original deterministic paper-trading bot for hourly Solana bars.
//
// The name is the idea: a row of lanterns along a path. Each symbol is a lantern;
// we only walk toward the ones that are lit (positive multi-horizon momentum),
// we walk faster when many lanterns agree (market breadth scales the budget),
// and we dim our pace when the path gets rough (volatility damping and a
// drawdown brake). A lantern that suddenly goes dark — a sharp fall from its
// recent peak while held — is left behind for a cooldown period.
//
// Protocol notes (agent-fun/bars-replay/v1, via the vendored shim):
//   * hello  — one message up front: universe, capital, caps, fees.
//   * batch  — one message per bar: that bar's OHLC/depth, fills of orders
//              decided on the previous bar, and the account snapshot.
//   * orders — our reply to each batch; they fill at the next bar's open
//              (1-bar latency), so every decision uses only closed bars.
//   * bar    — prices arrive scaled per symbol; ratios of closes of the same
//              symbol are scale-free, which is all the signals below need.
// No clock, no randomness, no network, no environment: same bars, same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (chosen for a 72-bar forward window, hourly bars) ----
const REBALANCE_EVERY = 8;      // bars between scheduled rebalances
const FIRST_TRADE_SEQ = 1;      // need at least two closes for a return
const TOP_K = 4;                // most symbols held at once
const MAX_WEIGHT = 0.24;        // per-symbol target cap (house cap: 25%)
const MIN_BUDGET = 0.12;        // exposure floor when at least one name is lit
const MAX_BUDGET = 0.96;        // never quite all-in; fees/slippage need room
const SCORE_FLOOR = 0.0035;     // minimum score to be considered "lit"
const DEADBAND = 0.025;         // ignore target drift under 2.5% of equity
const TRAIL_STOP = 0.08;        // exit if close falls 8% below held peak
const HARD_STOP = 0.12;         // exit if position is down 12% vs cost
const COOLDOWN_BARS = 12;       // bars a stopped-out symbol stays dark
const HELD_BONUS = 1.35;        // hysteresis: a held lantern must dim a lot to be swapped

interface Lantern {
  closes: number[];             // raw closes, oldest first (ratios are enough)
  peakWhileHeld: number;        // highest close seen while we hold it
  darkUntilSeq: number;         // cooldown expiry after a stop-out
}

const lanterns = new Map<string, Lantern>();
let peakEquity = 0;
let forceRebalance = false;     // set after sells, so buys can use the proceeds

function lantern(symbol: string): Lantern {
  let l = lanterns.get(symbol);
  if (!l) {
    l = { closes: [], peakWhileHeld: 0, darkUntilSeq: -1 };
    lanterns.set(symbol, l);
  }
  return l;
}

/** Log return over the last `h` bars (or as many as exist), per sqrt(hour). */
function horizonReturn(closes: number[], h: number): number {
  const n = closes.length;
  const span = Math.min(h, n - 1);
  if (span <= 0) return 0;
  return Math.log(closes[n - 1] / closes[n - 1 - span]) / Math.sqrt(span);
}

/** Hourly log-return volatility over the recent window. */
function volatility(closes: number[], window: number): number {
  const n = closes.length;
  const span = Math.min(window, n - 1);
  if (span < 2) return 0.01;
  const rets: number[] = [];
  for (let i = n - span; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

/** Exponential moving average of closes with the given span (seeded at bar 0). */
function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e += k * (closes[i] - e);
  return e;
}

/**
 * Lantern score: short/medium/long momentum, a trend tilt (close vs EMA),
 * all damped by volatility so a wild name must shine proportionally brighter.
 */
function score(l: Lantern): number {
  const c = l.closes;
  if (c.length < 2) return -Infinity;
  const mom = 0.34 * horizonReturn(c, 6) + 0.38 * horizonReturn(c, 18) + 0.28 * horizonReturn(c, 48);
  const trend = Math.log(c[c.length - 1] / ema(c, 24));
  const vol = volatility(c, 24);
  return (mom + 0.45 * trend) / (1 + 18 * vol);
}

/** Slippage allowance: modelled impact plus headroom, clamped to sane bounds. */
function slippageBps(state: BarsState, symbol: string, notional: bigint): number {
  const impact = state.impactBps(symbol, notional);
  const est = impact === null ? 60 : Number(impact);
  return Math.max(120, Math.min(600, est + 90));
}

await runBars({
  onHello(state) {
    peakEquity = Number(state.equity);
    for (const s of state.hello.symbols) lantern(s.symbol);
  },

  onBatch(state, batch) {
    // Fold this bar into each lantern's history before deciding anything.
    for (const bar of batch.bars) {
      const l = lantern(bar.symbol);
      l.closes.push(Number(bar.c));
      if (l.closes.length > 96) l.closes.shift();
      if (state.positions.has(bar.symbol)) {
        l.peakWhileHeld = Math.max(l.peakWhileHeld, Number(bar.c));
      }
    }
    if (state.warmingUp || state.seq < FIRST_TRADE_SEQ) return [];

    const equity = Number(state.equity);
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // ---- stops first: a darkened lantern is sold whatever the schedule ----
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const l = lantern(symbol);
      const close = l.closes[l.closes.length - 1];
      const value = Number(state.value(symbol, pos.qty));
      const trailHit = l.peakWhileHeld > 0 && close < l.peakWhileHeld * (1 - TRAIL_STOP);
      const hardHit = Number(pos.cost) > 0 && value < Number(pos.cost) * (1 - HARD_STOP);
      if (trailHit || hardHit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: slippageBps(state, symbol, BigInt(Math.floor(value))) });
        l.darkUntilSeq = state.seq + COOLDOWN_BARS;
        l.peakWhileHeld = 0;
        stopped.add(symbol);
      }
    }
    if (orders.length > 0) forceRebalance = true;

    const scheduled = (state.seq - FIRST_TRADE_SEQ) % REBALANCE_EVERY === 0;
    if (!scheduled && !forceRebalance) return orders;
    forceRebalance = false;

    // ---- rank the lit lanterns ----
    const ranked = [...lanterns.entries()]
      .filter(([symbol, l]) => state.seq > l.darkUntilSeq && !stopped.has(symbol) && l.closes.length >= 2)
      .map(([symbol, l]) => ({
        symbol,
        s: score(l) * (state.positions.has(symbol) ? HELD_BONUS : 1),
        aboveTrend: l.closes[l.closes.length - 1] > ema(l.closes, 24),
      }))
      .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
    // A lantern counts as lit only if it is bright *and* above its own
    // trend line; momentum inside a downtrend is usually just a bounce.
    let lit = ranked.filter((r) => r.s > SCORE_FLOOR && r.aboveTrend).slice(0, TOP_K);
    // Early on, history is too short for the floor to mean much, and the
    // guardrail needs trades: hold the two least-dim names at floor budget.
    // Later, an unlit market means cash — buying a downtrend to stay busy
    // is how fees eat the account.
    let earlyFallback = false;
    if (lit.length === 0 && state.seq < 24) {
      lit = ranked.slice(0, 2);
      earlyFallback = true;
    }

    // Breadth: share of the universe trending up (close above its EMA).
    let up = 0;
    let counted = 0;
    for (const l of lanterns.values()) {
      if (l.closes.length < 3) continue;
      counted++;
      if (l.closes[l.closes.length - 1] > ema(l.closes, 12)) up++;
    }
    const breadth = counted > 0 ? up / counted : 0.5;

    // Budget: breadth-scaled superlinearly (a lone lit lantern in a dark
    // market earns only a toehold; a fully lit path earns near-full size),
    // then braked by our own drawdown.
    let budget = MIN_BUDGET + (MAX_BUDGET - MIN_BUDGET) * Math.pow(breadth, 1.6);
    if (earlyFallback) budget = Math.min(budget, 0.3);
    if (drawdown > 0.15) budget *= 0.35;
    else if (drawdown > 0.10) budget *= 0.55;
    else if (drawdown > 0.06) budget *= 0.75;

    // Target weights proportional to score (floored so dimmer lit names
    // still get a meaningful slice), capped per symbol, renormalised once.
    const raw = lit.map((r) => Math.max(r.s, SCORE_FLOOR));
    const rawSum = raw.reduce((a, b) => a + b, 0);
    const targets = new Map<string, number>();
    lit.forEach((r, i) => targets.set(r.symbol, Math.min(MAX_WEIGHT, (budget * raw[i]) / rawSum)));

    // ---- sells: trim anything above target (or no longer lit) ----
    let soldAny = false;
    for (const [symbol, pos] of state.positions) {
      if (stopped.has(symbol)) continue;
      const value = Number(state.value(symbol, pos.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      if (value - targetValue > DEADBAND * equity && value > 0) {
        const frac = Math.min(1, (value - targetValue) / value);
        const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: slippageBps(state, symbol, BigInt(Math.floor(value * frac))) });
          soldAny = true;
          if (frac >= 0.999) lantern(symbol).peakWhileHeld = 0;
        }
      }
    }
    // Sell proceeds do not fund buys in the same reply; if we sold, come
    // back next bar with the cash actually in hand.
    if (soldAny) {
      forceRebalance = true;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // ---- buys: top up lit names toward target, within cash and caps ----
    let cashLeft = (state.cash * 995n) / 1000n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const r of lit) {
      const held = state.positions.get(r.symbol);
      const heldValue = held ? Number(state.value(r.symbol, held.qty)) : 0;
      const want = (targets.get(r.symbol) ?? 0) * equity - heldValue;
      if (want <= DEADBAND * equity) continue;
      let notional = BigInt(Math.floor(want));
      const room = state.weightRoom(r.symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < minNotional * 2n) continue;
      orders.push({ side: 'buy', symbol: r.symbol, notional_quote_units: notional, max_slippage_bps: slippageBps(state, r.symbol, notional) });
      cashLeft -= notional;
      const l = lantern(r.symbol);
      if (l.peakWhileHeld === 0) l.peakWhileHeld = l.closes[l.closes.length - 1];
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
