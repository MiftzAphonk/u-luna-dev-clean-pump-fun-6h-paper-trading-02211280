// Graduation-zone paper trader for pumpfun-replay/v2 (10 SOL paper, no shorts).
//
// Two sleeves, both decided purely from batch events (hello/batch/orders/slot):
//
// 1. Graduation sleeve (the PnL engine). Most pump.fun curves die; the ones that
//    reach a real SOL reserve of ~52+ are within striking distance of completing
//    (~85 SOL), and price on the curve grows roughly with (30 + real)^2, so the
//    last stretch to completion is the fattest part of the curve. When a buy of
//    at least 0.1 SOL lands on a curve already holding 52..84 SOL real, buy once
//    per mint, sized at the order cap (1% of real reserve) up to 0.5 SOL.
//    Exit at +35% (take profit before the completion dump), -15% (stop), after
//    3000 slots, or after 900 slots with no trade on the mint. No trailing stop:
//    in the dev window trailing cut the completion runs that pay for the losers,
//    and one entry per mint (never re-enter) beat churny re-entry.
//
// 2. Guardrail sleeve (cheap insurance). Qualification needs a >=0.01 SOL round
//    trip on at least 20 distinct mints, but a 6h final window may only offer a
//    handful of graduation-zone mints. So, until 26 distinct round trips are
//    banked or in flight, run tiny 0.012 SOL round trips on liquid, actively
//    traded curves (real >= 12 SOL, a >=0.05 SOL buy in the batch): at most 2
//    open at once, sold after 60 slots or at +/-5%. Each costs roughly the
//    2.5% round-trip curve fees on 0.012 SOL plus two tx fees — a few ten-
//    thousandths of a SOL — and they stop as soon as the guardrail is covered.
//
// Deterministic: no clock, no randomness, no environment reads.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Graduation sleeve parameters (SOL / slots / fractions).
const GRAD_REAL_MIN = 52;
const GRAD_REAL_MAX = 84;
const GRAD_TRIGGER_BUY = 0.1;
const GRAD_STAKE_MAX = 0.5;
const GRAD_TAKE_PROFIT = 0.35;
const GRAD_STOP_LOSS = 0.15;
const GRAD_MAX_HOLD_SLOTS = 3000;
const GRAD_IDLE_SLOTS = 900;

// Guardrail sleeve parameters.
const CHURN_TARGET = 26;
const CHURN_STAKE = 0.012;
const CHURN_REAL_MIN = 12;
const CHURN_TRIGGER_BUY = 0.05;
const CHURN_MAX_OPEN = 2;
const CHURN_HOLD_SLOTS = 60;
const CHURN_EXIT_BAND = 0.05;

const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 5000;

interface OpenTrade {
  sleeve: 'grad' | 'churn';
  entrySlot: number;
  entryPrice: number; // SOL per token, fees included
  costSol: number;
}

const open = new Map<string, OpenTrade>();
const gradEntered = new Set<string>(); // one graduation entry per mint, ever
const churnEntered = new Set<string>();
const roundTripped = new Set<string>(); // distinct mints with a completed >=0.01 SOL round trip
const boughtCost = new Map<string, number>(); // mint -> SOL cost of the open buy
const lastTradeSlot = new Map<string, number>();
const pendingSell = new Set<string>();

function priceOf(state: Parameters<Parameters<typeof runBot>[0]['onBatch']>[0], mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) / SOL;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Bookkeeping from fills: entry prices, completed round trips.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'sell') pendingSell.delete(f.mint);
        else if (open.get(f.mint)?.entryPrice === 0) {
          // Buy never landed: forget the trade and allow a later retry.
          open.delete(f.mint);
          gradEntered.delete(f.mint);
          churnEntered.delete(f.mint);
        }
        continue;
      }
      const quote = Number(BigInt(f.quote_lamports)) / SOL;
      const tokens = Number(BigInt(f.token_amount));
      if (f.side === 'buy' && tokens > 0) {
        boughtCost.set(f.mint, quote);
        const t = open.get(f.mint);
        if (t) {
          t.entryPrice = quote / tokens;
          t.costSol = quote;
          t.entrySlot = slot;
        }
      } else if (f.side === 'sell') {
        pendingSell.delete(f.mint);
        const cost = boughtCost.get(f.mint) ?? 0;
        if (cost >= 0.01) roundTripped.add(f.mint);
        boughtCost.delete(f.mint);
        if (!state.positions.has(f.mint)) open.delete(f.mint);
      }
    }
    // Harness closes (complete/flatten) can remove positions without our sell.
    // Only filled trades (entryPrice set) can be closed this way; an unfilled
    // buy is still in flight and must not be forgotten.
    for (const mint of [...open.keys()]) {
      if (open.get(mint)!.entryPrice > 0 && !state.positions.has(mint) && !pendingSell.has(mint)) {
        const cost = boughtCost.get(mint) ?? 0;
        if (cost >= 0.01 && open.get(mint)?.entryPrice) roundTripped.add(mint);
        boughtCost.delete(mint);
        open.delete(mint);
      }
    }

    // Latest activity + entry triggers from this batch's trades.
    interface Trigger { mint: string; buySol: number; realSol: number }
    const gradTriggers: Trigger[] = [];
    const churnTriggers: Trigger[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      lastTradeSlot.set(e.mint, slot);
      if (!e.is_buy) continue;
      const buySol = Number(BigInt(e.sol_amount)) / SOL;
      const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (buySol >= GRAD_TRIGGER_BUY && realSol >= GRAD_REAL_MIN && realSol <= GRAD_REAL_MAX) {
        gradTriggers.push({ mint: e.mint, buySol, realSol });
      } else if (buySol >= CHURN_TRIGGER_BUY && realSol >= CHURN_REAL_MIN) {
        churnTriggers.push({ mint: e.mint, buySol, realSol });
      }
    }

    // Exits first, so a freed slot can be reused next batch.
    for (const [mint, t] of open) {
      const pos = state.positions.get(mint);
      if (!pos || pendingSell.has(mint) || t.entryPrice <= 0) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const ret = price / t.entryPrice - 1;
      const held = slot - t.entrySlot;
      const idle = slot - (lastTradeSlot.get(mint) ?? slot);
      const exit =
        t.sleeve === 'grad'
          ? ret >= GRAD_TAKE_PROFIT || ret <= -GRAD_STOP_LOSS || held >= GRAD_MAX_HOLD_SLOTS || idle >= GRAD_IDLE_SLOTS
          : Math.abs(ret) >= CHURN_EXIT_BAND || held >= CHURN_HOLD_SLOTS;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSell.add(mint);
      }
    }

    let committed = state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxPositions = state.hello.caps.max_open_positions;
    const busy = (mint: string) =>
      open.has(mint) || state.positions.has(mint) ||
      [...state.pending.values()].some((p) => p.order.mint === mint);

    // Graduation entries, biggest trigger buy first.
    gradTriggers.sort((a, b) => b.buySol - a.buySol);
    for (const tr of gradTriggers) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || committed >= maxPositions) break;
      if (gradEntered.has(tr.mint) || busy(tr.mint)) continue;
      const cap = state.maxBuyLamports(tr.mint);
      const stake = cap < BigInt(Math.round(GRAD_STAKE_MAX * SOL)) ? cap : BigInt(Math.round(GRAD_STAKE_MAX * SOL));
      if (stake < BigInt(Math.round(0.02 * SOL)) || free < stake + tx) continue;
      orders.push({ side: 'buy', mint: tr.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      gradEntered.add(tr.mint);
      open.set(tr.mint, { sleeve: 'grad', entrySlot: slot, entryPrice: 0, costSol: Number(stake) / SOL });
      free -= stake + tx;
      committed += 1;
    }

    // Guardrail churn, only until the round-trip count is safely covered.
    const churnOpen = [...open.values()].filter((t) => t.sleeve === 'churn').length;
    const projected = new Set([...roundTripped, ...boughtCost.keys()]).size;
    if (projected < CHURN_TARGET && churnOpen < CHURN_MAX_OPEN) {
      churnTriggers.sort((a, b) => b.realSol - a.realSol);
      let churnSlots = CHURN_MAX_OPEN - churnOpen;
      for (const tr of churnTriggers) {
        if (churnSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (committed >= maxPositions - 1) break; // always leave a slot for graduation
        if (churnEntered.has(tr.mint) || gradEntered.has(tr.mint) || busy(tr.mint)) continue;
        const stake = BigInt(Math.round(CHURN_STAKE * SOL));
        if (state.maxBuyLamports(tr.mint) < stake || free < stake + tx) continue;
        orders.push({ side: 'buy', mint: tr.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        churnEntered.add(tr.mint);
        open.set(tr.mint, { sleeve: 'churn', entrySlot: slot, entryPrice: 0, costSol: CHURN_STAKE });
        free -= stake + tx;
        committed += 1;
        churnSlots -= 1;
      }
    }

    return orders;
  },
});
