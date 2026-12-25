// Solana 1H bar paper-trading bot (agent-fun/bars-replay/v1).
// Speaks the hello / batch / orders wire protocol directly: one JSON line in,
// one reply line out per batch, orders decided on a bar fill at the next open.
//
// Strategy: cross-sectional momentum rotation with a regime-scaled exposure.
// Each bar, every symbol is scored by volatility-normalised multi-horizon
// momentum (2h..32h log returns per sqrt-hour). Capital rotates into the
// strongest few symbols (capped per symbol), total exposure rises when the
// median symbol is trending up and shrinks toward a small defensive stake
// when the whole board is falling, so a down window is mostly sat out in
// cash instead of riding buy-and-hold down. Rebalancing only happens when a
// position drifts far enough from its target to be worth the fee, which
// keeps turnover (and fee/slippage drag) low. A drawdown brake halves
// exposure after a 10% peak-to-trough fall. Deterministic: no clock, no
// environment, no randomness.

import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Hello = {
  type: 'hello'; protocol: string; seed: string;
  symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
};
type Batch = { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// --- tunables -------------------------------------------------------------
const HORIZONS: [number, number][] = [[4, 0.18], [8, 0.27], [16, 0.27], [32, 0.18], [48, 0.1]];
const TOP_N = 4;              // symbols held at once
const MAX_WEIGHT = 0.24;      // per-symbol cap (harness cap is 0.25)
const MIN_EXPOSURE = 0.12;    // defensive stake when everything falls
const MAX_EXPOSURE = 0.97;
const DRIFT_BAND = 0.07;      // rebalance when a weight is this far off target
const SCHEDULED_BAND = 0.03;  // tighter band on the periodic check
const CHECK_EVERY = 12;       // bars between periodic checks
const MIN_HISTORY = 8;        // closes needed before the first orders
const SLIPPAGE_BPS = 150;     // bound on next-open move + impact we accept
const DEFENSIVE_BONUS: Record<string, number> = { WETH: 0.00035, JITOSOL: 0.0003, SOL: 0.0002 };

const closes = new Map<string, number[]>();
const latestBar = new Map<string, Bar>();
let hello: Hello | null = null;
let peakEquity = 0;
let orderSeq = 0;
let lastOrderBar = -10;

function logReturn(series: number[], hours: number): number | null {
  if (series.length <= hours) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - hours]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(varSum);
}

/** Momentum score: weighted log return per sqrt-hour, lightly vol-penalised. */
function scoreSymbol(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length < MIN_HISTORY) return null;
  let weighted = 0;
  let weightSum = 0;
  for (const [hours, weight] of HORIZONS) {
    const r = logReturn(series, hours);
    if (r === null) continue;
    weighted += weight * (r / Math.sqrt(hours));
    weightSum += weight;
  }
  if (weightSum === 0) return null;
  const momentum = weighted / weightSum;
  const vol = hourlyVol(series);
  // Prefer steady trends over one-bar spikes: shave a slice of volatility,
  // and fade a symbol whose last bar alone ran far ahead of its own vol.
  const lastHour = logReturn(series, 1) ?? 0;
  const chasePenalty = Math.max(0, lastHour - 2.2 * vol) * 0.35;
  return momentum - 0.06 * vol - chasePenalty + (DEFENSIVE_BONUS[symbol] ?? 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** Target weight (fraction of equity) per symbol for this bar. */
function targetWeights(equity: number, account: Account): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const s of hello!.symbols) {
    const score = scoreSymbol(s.symbol);
    if (score !== null) scored.push({ symbol: s.symbol, score });
  }
  const targets = new Map<string, number>();
  if (scored.length === 0 || equity <= 0) return targets;
  scored.sort((a, b) => b.score - a.score);

  const regime = median(scored.map((s) => s.score));
  const topScore = scored[0]!.score;
  let exposure = clamp(0.3 + 70 * regime + 30 * Math.max(0, topScore), MIN_EXPOSURE, MAX_EXPOSURE);
  if (topScore <= 0) exposure = MIN_EXPOSURE;

  // Drawdown brake: protect the guardrail (max drawdown 25%).
  if (peakEquity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.16) exposure = Math.min(exposure, 0.05);
    else if (drawdown > 0.1) exposure *= 0.5;
  }

  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  const picks = scored.slice(0, TOP_N).filter((s, i) => i === 0 || s.score > -0.0012);
  // Softmax over scores so the strongest trend carries the most weight.
  const raw = picks.map((p) => Math.exp(clamp(p.score, -0.01, 0.01) / 0.006));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  picks.forEach((pick, i) => {
    let weight = (exposure * raw[i]!) / rawSum;
    // Stop-loss: a holding deep under water with no momentum goes to zero.
    const pos = held.get(pick.symbol);
    if (pos) {
      const bar = latestBar.get(pick.symbol);
      const sym = hello!.symbols.find((s) => s.symbol === pick.symbol)!;
      if (bar) {
        const value = (Number(pos.qty) * Number(bar.c)) / 10 ** (sym.qty_scale + sym.price_scale - hello!.capital.quote_scale);
        const cost = Number(pos.cost_quote_units);
        if (cost > 0 && value < 0.93 * cost && pick.score < 0) weight = 0;
      }
    }
    targets.set(pick.symbol, Math.min(weight, MAX_WEIGHT));
  });
  return targets;
}

function decide(batch: Batch): Order[] {
  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  if (batch.seq < (hello!.warmup_bars ?? 0)) return [];
  if (batch.seq - lastOrderBar < 6) return []; // let the last orders fill first

  const targets = targetWeights(equity, batch.account);
  if (targets.size === 0) return [];

  const heldQty = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  const currentValue = new Map<string, number>();
  for (const p of batch.account.positions) {
    const bar = latestBar.get(p.symbol);
    const sym = hello!.symbols.find((s) => s.symbol === p.symbol)!;
    if (!bar) continue;
    currentValue.set(p.symbol, (Number(p.qty) * Number(bar.c)) / 10 ** (sym.qty_scale + sym.price_scale - hello!.capital.quote_scale));
  }

  const symbols = new Set([...targets.keys(), ...currentValue.keys()]);
  let maxDrift = 0;
  for (const symbol of symbols) {
    const drift = Math.abs((targets.get(symbol) ?? 0) - (currentValue.get(symbol) ?? 0) / equity);
    if (drift > maxDrift) maxDrift = drift;
  }
  const scheduled = batch.seq % CHECK_EVERY === 0;
  if (maxDrift < DRIFT_BAND && !(scheduled && maxDrift >= SCHEDULED_BAND)) return [];

  const orders: Order[] = [];
  let cashLeft = cash * 0.995;
  // Sells first (they do not fund buys in the same reply, so buys are sized
  // against cash on hand; any shortfall is picked up on a later bar).
  for (const symbol of symbols) {
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const value = currentValue.get(symbol) ?? 0;
    const excess = value - targetValue;
    if (excess > 0.03 * equity && value > 0) {
      const qty = heldQty.get(symbol)!;
      const sellQty = excess >= 0.98 * value ? qty : (qty * BigInt(Math.floor((excess / value) * 1e6))) / 1_000_000n;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  const buys = [...symbols]
    .map((symbol) => ({ symbol, shortfall: (targets.get(symbol) ?? 0) * equity - (currentValue.get(symbol) ?? 0) }))
    .filter((b) => b.shortfall > 0.03 * equity)
    .sort((a, b) => b.shortfall - a.shortfall);
  for (const buy of buys) {
    const spend = Math.min(buy.shortfall, cashLeft);
    if (spend < Math.max(50 * 10 ** hello!.capital.quote_scale, Number(hello!.fees.min_notional_quote_units) * 2)) continue;
    // Keep price impact small against the latest close depth.
    const bar = latestBar.get(buy.symbol);
    let capped = spend;
    if (bar) {
      const minDepthUsd = Math.min(...bar.c_depth.map((d) => Number(d))) / 1e6;
      capped = Math.min(spend, minDepthUsd * 0.002 * 10 ** hello!.capital.quote_scale);
    }
    if (capped <= 0) continue;
    cashLeft -= capped;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: buy.symbol,
      notional_quote_units: BigInt(Math.floor(capped)).toString(), max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  const cappedOrders = orders.slice(0, hello!.caps.max_orders_per_bar);
  if (cappedOrders.length > 0) lastOrderBar = batch.seq;
  return cappedOrders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    peakEquity = Number(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    for (const bar of batch.bars) {
      latestBar.set(bar.symbol, bar);
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      if (series.length > 96) series.shift();
      closes.set(bar.symbol, series);
    }
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
