// Hourly Solana trading bot for the make.fun bars-replay/v1 harness.
//
// Strategy, in one breath: rank the seven hourly tokens by 24-bar
// momentum divided by realised volatility, keep only names in an
// uptrend (EMA12 above EMA48, price above EMA48), hold the best three
// at inverse-volatility weights under the harness weight cap, and
// rebalance every six bars. A held name is sold early if its trend
// breaks or it falls more than 12% from its peak close while held.
// Buys are shrunk until their modelled pool impact is at most 150 bps.
//
// Deterministic: no clock, no environment, no randomness; every
// decision is a pure function of the bars received so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const MAX_HOLDINGS = 3;
const MAX_IMPACT_BPS = 150n;
const SLIPPAGE_BPS = 500;
const TRAILING_STOP = 0.88;

const closes = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  trendOk: boolean;
  price: number;
}

function signal(symbol: string): Signal | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 25) return null;
  const price = hist[hist.length - 1];
  const lookback = Math.min(24, hist.length - 1);
  const momentum = price / hist[hist.length - 1 - lookback] - 1;
  let sq = 0;
  for (let i = hist.length - lookback; i < hist.length; i++) {
    const r = Math.log(hist[i] / hist[i - 1]);
    sq += r * r;
  }
  const vol = Math.sqrt(sq / lookback) || 1e-9;
  const fast = ema(hist, 12);
  const slow = ema(hist, Math.min(48, hist.length));
  return {
    symbol,
    score: momentum / (vol * Math.sqrt(lookback)),
    vol,
    trendOk: fast > slow && price > slow,
    price,
  };
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      if (hist.length > 240) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const signals = [...state.symbols.keys()]
      .map(signal)
      .filter((s): s is Signal => s !== null);
    if (signals.length === 0) return [];
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Early exits first: broken trend or trailing stop, any bar.
    for (const [symbol, pos] of state.positions) {
      const sig = bySymbol.get(symbol);
      if (!sig || pos.qty === 0n) continue;
      const peak = Math.max(peakWhileHeld.get(symbol) ?? sig.price, sig.price);
      peakWhileHeld.set(symbol, peak);
      if (!sig.trendOk || sig.price < peak * TRAILING_STOP) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        peakWhileHeld.delete(symbol);
      }
    }
    if (orders.length > 0) return orders.slice(0, maxOrders);

    // Scheduled rebalance into the strongest uptrends.
    if (state.seq % REBALANCE_EVERY !== 0) return [];
    const ranked = signals
      .filter((s) => s.trendOk && s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(MAX_HOLDINGS, state.hello.caps.max_open_positions));

    const weightCap = (state.hello.caps.max_weight_bps / 10_000) * 0.95;
    const invVolSum = ranked.reduce((sum, s) => sum + 1 / s.vol, 0);
    const targets = new Map<string, number>();
    for (const s of ranked) {
      targets.set(s.symbol, Math.min(weightCap, (0.95 * (1 / s.vol)) / invVolSum));
    }

    // Sell anything no longer targeted (proceeds fund buys next bar).
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && !targets.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        peakWhileHeld.delete(symbol);
      }
    }

    // Buy up to target weight with the cash actually on hand.
    const equity = Number(state.equity);
    if (!(equity > 0) || state.cash === 0n) return orders.slice(0, maxOrders);
    let cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const s of ranked) {
      if (orders.length >= maxOrders) break;
      const held = state.positions.get(s.symbol);
      const heldValue = held ? Number(state.value(s.symbol, held.qty)) : 0;
      const want = BigInt(Math.floor(equity * (targets.get(s.symbol) ?? 0) - heldValue));
      if (want <= minNotional) continue;
      let amount = want < cash ? want : cash;
      while (amount > minNotional) {
        const impact = state.impactBps(s.symbol, amount);
        if (impact === null || impact <= MAX_IMPACT_BPS) break;
        amount /= 2n;
      }
      if (amount <= minNotional) continue;
      orders.push({
        side: 'buy',
        symbol: s.symbol,
        notional_quote_units: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= amount;
      if (!peakWhileHeld.has(s.symbol)) peakWhileHeld.set(s.symbol, s.price);
    }
    return orders.slice(0, maxOrders);
  },
});
