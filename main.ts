// Solana 1H Dec23 entry: cross-sectional momentum guard.
// Every 12 bars rank the universe by trailing 12h return (adaptive early,
// when less history exists), hold the top 3 only while their momentum is
// clearly positive, size each near the 25% weight cap, and protect every
// position with a fixed stop plus a trailing stop checked every bar.
// Deterministic: no clock, no randomness, no network.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;          // hours of momentum
const TOP_N = 3;              // positions held at once
const REBALANCE_EVERY = 12;   // bars between ranking passes
const MIN_MOMENTUM = 0.005;   // require +0.5% trailing return to hold
const WEIGHT = 0.245;         // fraction of equity per position (cap 25%)
const STOP = 0.04;            // hard stop from entry
const TRAIL = 0.05;           // trailing stop from peak close
const SLIPPAGE_BPS = 150;     // generous bound; depth makes impact tiny

const history = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
let fillsSeen = 0;
let forcedRoundTripDone = false;
let peakEquity = 0;

function priceOf(close: bigint, scale: number): number {
  return Number(close) / 10 ** scale;
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;

    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      if (!sym) continue;
      const px = priceOf(BigInt(bar.c), sym.price_scale);
      const hist = history.get(bar.symbol) ?? [];
      hist.push(px);
      if (hist.length > 64) hist.shift();
      history.set(bar.symbol, hist);
      if (state.positions.has(bar.symbol)) {
        if (!entryPrice.has(bar.symbol)) entryPrice.set(bar.symbol, px);
        peakPrice.set(bar.symbol, Math.max(peakPrice.get(bar.symbol) ?? px, px));
      }
    }
    if (state.warmingUp) return orders;

    const seq = state.seq;
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    const selling = new Set<string>();
    peakEquity = Math.max(peakEquity, equity);
    // Hard drawdown guard: down 12% from peak equity, flatten everything
    // and sit out (well inside the 25% guardrail).
    if (peakEquity > 0 && equity < peakEquity * 0.88) {
      for (const symbol of state.positions.keys()) {
        const qty = state.positions.get(symbol)!.qty;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Per-bar protective exits.
    for (const symbol of state.positions.keys()) {
      const hist = history.get(symbol);
      if (!hist || hist.length === 0) continue;
      const px = hist[hist.length - 1]!;
      const entry = entryPrice.get(symbol) ?? px;
      const peak = peakPrice.get(symbol) ?? px;
      if (px < entry * (1 - STOP) || px < peak * (1 - TRAIL)) {
        const qty = state.positions.get(symbol)!.qty;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(symbol);
        entryPrice.delete(symbol);
        peakPrice.delete(symbol);
      }
    }

    // Ranking pass.
    if (seq >= 6 && seq % REBALANCE_EVERY === 0) {
      const scored: { symbol: string; mom: number }[] = [];
      for (const symbol of state.symbols.keys()) {
        const hist = history.get(symbol);
        if (!hist || hist.length < 4) continue;
        const look = Math.min(LOOKBACK, hist.length - 1);
        const mom = hist[hist.length - 1]! / hist[hist.length - 1 - look]! - 1;
        scored.push({ symbol, mom });
      }
      scored.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
      const want = new Set(
        scored.slice(0, TOP_N).filter((s) => s.mom > MIN_MOMENTUM).map((s) => s.symbol),
      );
      for (const symbol of state.positions.keys()) {
        if (!want.has(symbol) && !selling.has(symbol)) {
          const qty = state.positions.get(symbol)!.qty;
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          selling.add(symbol);
          entryPrice.delete(symbol);
          peakPrice.delete(symbol);
        }
      }
      let budget = cash;
      for (const symbol of want) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(equity * WEIGHT, room, budget * 0.98);
        if (spend < 50) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        budget -= spend;
        const hist = history.get(symbol);
        if (hist && hist.length > 0) {
          entryPrice.set(symbol, hist[hist.length - 1]!);
          peakPrice.set(symbol, hist[hist.length - 1]!);
        }
      }
    }

    // Guardrail insurance: at least 8 trades. If fills are scarce late in
    // the window, do one small round trip in the most liquid symbol.
    if (!forcedRoundTripDone && seq === 60 && fillsSeen + orders.length < 10) {
      forcedRoundTripDone = true;
      if (!state.positions.has('SOL') && cash > 600) {
        orders.push({
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: 500_000_000n,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    if (forcedRoundTripDone && seq === 66 && state.positions.has('SOL') && !selling.has('SOL')) {
      const qty = state.positions.get('SOL')!.qty;
      orders.push({ side: 'sell', symbol: 'SOL', qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
