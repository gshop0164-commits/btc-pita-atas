// Pita Atas — an upper-band breakout ladder for the make.fun BTC scalp race
// (btc-race-4h-20261201-1000).
//
// The race is a 4-hour, one-minute-bar replay of Coinbase Wrapped BTC (CBBTC)
// against USDC, long only, starting from 1,000 USDC of paper money. The bot
// must clear two bars: make money on the 24-hour dev window (the dev gate),
// and make at least 20 trades on the 4-hour race window with a maximum
// drawdown of 25% or less. A full-size round trip costs roughly 13 bps in
// fee (4 bps a side), slippage (2 bps a side) and pool impact, so the bot
// trades in small $100 slices: a $100 fill moves its own price only ~1-2
// bps, which keeps the round-trip cost near the 12 bps of fee plus slippage
// alone. Slices are the only way to trade often enough for the 20-trade bar
// without the costs eating the edge.
//
// Entry — a statistical breakout, not a momentum return: the close sits at
// least one standard deviation above the mean of the last 10 closes
// (the upper Bollinger band, z >= 1.0). The price has stepped out of its
// recent range with conviction; the band is recomputed every bar from a
// rolling window, so the entry adapts as volatility expands and contracts.
// This is the opposite side of the classic mean-reversion band trade: the
// bot buys strength breaking out, never the dip.
//
// Position — built and unwound one $100 slice at a time, at most one order
// of each kind per bar, at most 10 slices ($1,000):
//   * pyramid: while the close stays above the position's average cost,
//     add one $100 slice per bar. A move that keeps climbing gets a bigger
//     position; a stalled move stops growing on its own.
//   * bank: every further +10 bps of the close above the average cost
//     sells one slice. Winners are banked step by step instead of all at
//     one guessed top.
//   * hard stop: the position's value 70 bps under its cost sells all.
//   * trailing stop: the close 60 bps under its highest close since entry
//     sells all, so a winner that turns is kept, not nursed back to zero.
//   * time stop: 90 bars after entry sells all, so no position is nursed
//     through a dead hour.
//
// Risk: at most one position, no shorts, no leverage, no averaging down
// (slices are only added above the average cost), and every order is capped
// at 100 bps of slippage past the close it was decided on. The hard and
// trailing stops bound any single position's loss to well under the 25%
// guardrail; the local grade reports the realised maximum drawdown.
//
// Determinism: every decision is a pure function of the bars seen so far
// and the fills the harness reports (float64 arithmetic only, no clock, no
// environment, no randomness, no Math.random), so two runs on the same
// window produce byte-identical action logs.
//
// Protocol: the bot speaks agent-fun/bars-replay/v1 directly over
// stdin/stdout (newline-delimited JSON): one hello, one batch per minute,
// one reply per batch echoing its seq, then done. The wire client below is
// written for this bot alone — no vendored SDK — and uses only the Node
// standard library. Amounts on the wire are integer decimal strings at
// their scales (price 1e5, quantity 1e8, quote 1e6 USDC); the strategy
// itself works in plain numbers, where the scales cancel in every ratio.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Wire shapes (agent-fun/bars-replay/v1, see the kit's protocol.schema.json)
// ---------------------------------------------------------------------------

type FillStatus = 'filled' | 'rejected';

interface WireFill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: FillStatus;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface WireBar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface WirePosition {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface WireAccount {
  cash_quote_units: string;
  positions: WirePosition[];
  equity_quote_units: string;
}

interface WireHello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: { symbol: string; mint: string; price_scale: number; qty_scale: number }[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface WireBatch {
  type: 'batch';
  seq: number;
  t: number;
  bars: WireBar[];
  fills: WireFill[];
  account: WireAccount;
}

interface WireDone {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: WireAccount;
}

type WireOrder =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------------------
// Strategy constants (all in basis points unless noted)
// ---------------------------------------------------------------------------

const SYMBOL = 'CBBTC';
/** One slice: 100 USDC, the minimum buy notional, in quote units (1e-6 USDC). */
const SLICE_QUOTE_UNITS = 100_000_000n;
/** Rolling band: mean and standard deviation of this many closes. */
const BAND_BARS = 10;
/** Entry: the close sits at least this many standard deviations above the band mean. */
const ENTRY_Z = 1.0;
/** At most this many $100 slices in one position. */
const MAX_SLICES = 10;
/** Bank: sell one slice per this many bps of the close above average cost. */
const STEP_BPS = 10;
/** Trailing stop: sell all when the close is this many bps under its peak since entry. */
const TRAIL_BPS = 60;
/** Hard stop: sell all when the position value is this many bps under its cost. */
const STOP_BPS = 70;
/** Time stop: sell all this many bars after the entry bar. */
const MAX_HOLD_BARS = 90;
/** Slippage cap per order: 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

// ---------------------------------------------------------------------------
// Rolling band: mean and population standard deviation of the last N closes,
// kept incrementally so each bar costs O(1), not O(N).
// ---------------------------------------------------------------------------

class RollingBand {
  readonly n: number;
  private readonly window: number[] = [];
  private sum = 0;
  private sumSq = 0;

  constructor(n: number) {
    this.n = n;
  }

  get size(): number {
    return this.window.length;
  }

  push(close: number): void {
    this.window.push(close);
    this.sum += close;
    this.sumSq += close * close;
    if (this.window.length > this.n) {
      const dropped = this.window.shift()!;
      this.sum -= dropped;
      this.sumSq -= dropped * dropped;
    }
  }

  mean(): number {
    return this.sum / this.window.length;
  }

  /** Population standard deviation of the window; 0 before the window fills. */
  stdev(): number {
    if (this.window.length < 2) return 0;
    const m = this.mean();
    const variance = this.sumSq / this.window.length - m * m;
    return Math.sqrt(variance > 0 ? variance : 0);
  }

  /** How many standard deviations the latest close sits above the mean. */
  z(): number {
    const sd = this.stdev();
    if (sd <= 0 || this.window.length === 0) return 0;
    return (this.window[this.window.length - 1]! - this.mean()) / sd;
  }
}

// ---------------------------------------------------------------------------
// Bot state
// ---------------------------------------------------------------------------

let hello: WireHello | null = null;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let minNotional = 0n;
/** Held quantity per the batch account (source of truth), in raw qty units, or 0n when flat. */
let heldQty = 0n;
/** Engine cost basis of the held position, in quote units, or 0n when flat. */
let heldCost = 0n;
/** Fill-derived running quantity, used only to weight the average fill price. */
let posQty = 0n;
/** Average fill price of the current position, in raw price units, or null flat. */
let avgCost: number | null = null;
/** Highest close since the entry bar, in raw price units. */
let peakClose = 0;
/** Seq of the bar the position was entered on, or -1 when flat. */
let entrySeq = -1;
/** Filled buy orders (one $100 slice each) in the current position. */
let slicesBought = 0;
/** Filled tranche sells in the current position. */
let slicesSold = 0;
/** Deterministic client-id counters, never reused in a run. */
let buyNo = 0;
let sellNo = 0;
let exitNo = 0;

const band = new RollingBand(BAND_BARS);

/** What `qty` of the symbol is worth at `price` (raw units), in quote units. */
function valueAt(qty: bigint, priceRaw: bigint, priceScale: number, qtyScale: number, quoteScale: number): bigint {
  if (qty === 0n) return 0n;
  return (qty * priceRaw * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

/** Fold the batch's fills into the derived position stats (average fill
 * price, slice counts, entry bar). The held quantity and cost basis
 * themselves come from the batch account, never from this fold, so a fill
 * is never counted twice. */
function applyFills(fills: WireFill[]): void {
  for (const fill of fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      const price = Number(fill.price);
      avgCost =
        posQty === 0n
          ? price
          : (avgCost! * Number(posQty) + price * Number(qty)) / Number(posQty + qty);
      posQty += qty;
      slicesBought++;
      if (entrySeq < 0) entrySeq = currentSeq;
    } else {
      posQty -= qty;
      slicesSold++;
      if (posQty === 0n) {
        slicesBought = 0;
        slicesSold = 0;
        avgCost = null;
        peakClose = 0;
        entrySeq = -1;
      }
    }
  }
}

let currentSeq = -1;

/** Decide the reply orders for one batch. The account snapshot is the one the batch carried. */
function decide(batch: WireBatch): WireOrder[] {
  const symbol = hello!.symbols.find((s) => s.symbol === SYMBOL)!;
  const priceScale = symbol.price_scale;
  const qtyScale = symbol.qty_scale;
  const quoteScale = hello!.capital.quote_scale;
  const closeRaw = batch.bars.length > 0 ? BigInt(batch.bars[batch.bars.length - 1]!.c) : 0n;
  const close = Number(closeRaw);

  // Flat: enter on the upper-band breakout.
  if (heldQty === 0n) {
    if (band.size < BAND_BARS || band.z() < ENTRY_Z) return [];
    const room =
      (BigInt(hello!.caps.max_weight_bps) * equity) / 10_000n -
      valueAt(heldQty, closeRaw, priceScale, qtyScale, quoteScale);
    let notional = cash < room ? cash : room;
    if (notional > SLICE_QUOTE_UNITS) notional = SLICE_QUOTE_UNITS;
    if (notional < minNotional) return [];
    buyNo++;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        client_id: `b${buyNo}`,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }

  // Holding: track the peak close, then decide sells, then a possible add.
  if (close > peakClose) peakClose = close;
  const avg = avgCost ?? close;

  // Whole-position exits first: hard stop on the engine's cost basis,
  // trailing stop off the peak close, time stop off the entry bar.
  const value = valueAt(heldQty, closeRaw, priceScale, qtyScale, quoteScale);
  const underCostBps = heldCost > 0n ? (Number(heldCost - value) / Number(heldCost)) * 10_000 : 0;
  const underPeakBps = peakClose > 0 ? ((peakClose - close) / peakClose) * 10_000 : 0;
  const barsHeld = entrySeq >= 0 ? currentSeq - entrySeq : 0;
  if (underCostBps >= STOP_BPS || underPeakBps >= TRAIL_BPS || barsHeld >= MAX_HOLD_BARS) {
    exitNo++;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        client_id: `x${exitNo}`,
        qty: heldQty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }

  const orders: WireOrder[] = [];

  // Bank: one slice per STEP_BPS the close sits above the average cost.
  // A buy and a tranche sell may share one reply (buy first, then the sell):
  // the sell is sized from the slices already held, so the position stays
  // alive and keeps pyramiding instead of being emptied by its own banking.
  const stepsTaken = Math.floor(((close - avg) / avg) * 10_000 / STEP_BPS);
  if (stepsTaken > slicesSold && slicesSold < slicesBought) {
    const remaining = slicesBought - slicesSold;
    let sliceQty = heldQty / BigInt(remaining);
    if (sliceQty === 0n) sliceQty = heldQty;
    // A slice worth under the minimum notional cannot be sold alone: empty the position.
    if (valueAt(sliceQty, closeRaw, priceScale, qtyScale, quoteScale) < minNotional) {
      sliceQty = heldQty;
    }
    sellNo++;
    orders.push({
      side: 'sell',
      symbol: SYMBOL,
      client_id: `s${sellNo}`,
      qty: sliceQty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  // Pyramid: one more slice per bar while the close stays above the average cost.
  if (slicesBought < MAX_SLICES && close > avg) {
    const room =
      (BigInt(hello!.caps.max_weight_bps) * equity) / 10_000n -
      valueAt(heldQty, closeRaw, priceScale, qtyScale, quoteScale);
    let notional = cash < room ? cash : room;
    if (notional > SLICE_QUOTE_UNITS) notional = SLICE_QUOTE_UNITS;
    if (notional >= minNotional) {
      buyNo++;
      orders.unshift({
        side: 'buy',
        symbol: SYMBOL,
        client_id: `b${buyNo}`,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Wire loop: one reply per batch, echoing its seq; exit on done.
// ---------------------------------------------------------------------------

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  const msg = JSON.parse(trimmed) as WireHello | WireBatch | WireDone;
  if (msg.type === 'hello') {
    hello = msg;
    warmupBars = msg.warmup_bars ?? 0;
    cash = BigInt(msg.capital.quote_units);
    equity = cash;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    return;
  }
  if (msg.type === 'done') {
    lines.close();
    return;
  }

  // Batch: refresh the account snapshot, fold in fills, record the close,
  // then answer exactly once.
  const batch = msg as WireBatch;
  currentSeq = batch.seq;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  heldQty = 0n;
  heldCost = 0n;
  for (const pos of batch.account.positions) {
    if (pos.symbol === SYMBOL) {
      heldQty = BigInt(pos.qty);
      heldCost = BigInt(pos.cost_quote_units);
    }
  }
  applyFills(batch.fills);
  // Reconcile: a position the account shows but no fill explains (it cannot
  // happen mid-run, but the first batch after a restart would) is treated as
  // flat-cost at the latest close, so the bot never divides by a stale avg.
  if (heldQty > 0n && avgCost === null) avgCost = Number(batch.bars[batch.bars.length - 1]!.c);
  if (heldQty === 0n) {
    avgCost = null;
    peakClose = 0;
    entrySeq = -1;
    slicesBought = 0;
    slicesSold = 0;
    posQty = 0n;
  }
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    band.push(Number(bar.c));
  }
  if (hello === null || batch.seq < warmupBars) {
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders: [] }) + '\n');
    return;
  }
  const orders = decide(batch);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
});
