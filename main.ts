// Six-Hour Pump.fun Paper Trading Sprint bot.
//
// Momentum scalp on fresh bonding curves: buy a small fixed size when a young
// coin has real liquidity, enough trades, and a clear rise from its first
// seen price; exit on take-profit, stop-loss, a stall, or a time cap.
// Deterministic: no clock, no environment, no randomness. Plain JS syntax.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per entry
const MIN_REAL_QUOTE = 8n * LAMPORTS_PER_SOL; // liquidity floor
const MIN_TRADES = 14;
const MIN_RISE = 1.5; // price at least +25% over first seen
const MAX_AGE_SLOTS = 2400; // only young coins (~16 min)
const TAKE_PROFIT = 1.35;
const STOP_LOSS = 0.75;
const MAX_HOLD_SLOTS = 600;
const STALL_SLOTS = 220;
const SLIPPAGE_BPS = 800;

const seen = new Map(); // mint -> { firstPrice, firstSlot }
const held = new Map(); // mint -> { entryPrice, entrySlot }

function priceOf(curve) {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (!(vt > 0) || !(vq > 0)) return 0;
  return vq / vt;
}

await runBot({
  onBatch(state, batch) {
    const orders = [];
    const slot = batch.slot;

    // record first-seen prices
    for (const curve of state.curves.values()) {
      if (!seen.has(curve.mint)) {
        const p = priceOf(curve);
        if (p > 0) seen.set(curve.mint, { firstPrice: p, firstSlot: slot });
      }
    }

    // exits first
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve);
      const meta = held.get(mint);
      if (!meta || !(p > 0)) continue;
      const ratio = p / meta.entryPrice;
      const age = slot - meta.entrySlot;
      const stall = age >= STALL_SLOTS && ratio < 1.02;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || age >= MAX_HOLD_SLOTS || stall) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.delete(mint);
      }
    }

    // entries: strongest young momentum first
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (room > 0) {
      const candidates = [];
      for (const curve of state.curves.values()) {
        if (curve.complete || state.positions.has(curve.mint)) continue;
        const s = seen.get(curve.mint);
        if (!s) continue;
        const born = curve.created_slot === null ? s.firstSlot : curve.created_slot;
        if (slot - born > MAX_AGE_SLOTS) continue;
        if (curve.trades < MIN_TRADES) continue;
        if (curve.real_quote_reserves < MIN_REAL_QUOTE) continue;
        const p = priceOf(curve);
        if (!(p > 0)) continue;
        const rise = p / s.firstPrice;
        if (rise < MIN_RISE) continue;
        candidates.push({ mint: curve.mint, rise, price: p });
      }
      candidates.sort((a, b) => b.rise - a.rise);
      let free = state.freeCashLamports();
      for (const c of candidates.slice(0, room)) {
        const cap = state.maxBuyLamports(c.mint);
        let amount = BUY_LAMPORTS;
        if (amount > cap) amount = cap;
        if (amount < LAMPORTS_PER_SOL / 100n) continue; // keep round trips >= 0.01 SOL
        if (amount + state.txFeeLamports() > free) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.set(c.mint, { entryPrice: c.price, entrySlot: slot });
        free -= amount + state.txFeeLamports();
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
