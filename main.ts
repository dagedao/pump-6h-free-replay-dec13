// Organic-crossing momentum bot for the pump.fun 6h paper replay.
//
// Idea, from analysing the kit's dev window: most launches that spike to a
// large real SOL reserve in a handful of slots (one whale, a bundle) dump
// immediately, and a 2-slot execution latency means chasing that spike buys
// the top. The coins that kept running were the ones that crossed a large
// reserve threshold (30 SOL of real quote reserves) organically: at least
// ~25 slots old, no single buyer dominating the buy volume, no single buy
// over 10 SOL. This bot buys exactly that crossing, once per coin, sized at
// the per-reply cap (1% of real reserves, at most 0.6 SOL), then:
//   - cuts at -11% (stops gap through in this market, so the level is a
//     trigger, not a guaranteed exit price),
//   - lets winners run under a wide trailing stop (armed at +90% over the
//     entry price, exits on a 38% pullback from the peak),
//   - exits on time after 600 slots whatever the price, because the
//     momentum burst that justified the entry is long over by then.
//
// A second, tiny sleeve exists only for the guardrail (a round trip of at
// least 0.01 SOL on at least 20 coins): 0.015 SOL trades on liquid coins,
// paced so roughly 24 round trips complete over the window, exited at
// +8% / -8% / 150 slots. It never takes the last position slot, so a core
// signal always has room.
//
// Deterministic: no clock, no randomness, iteration only over the batch's
// events and insertion-ordered maps.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Core entry: first crossing of this real-quote-reserve level.
const CROSS_LAMPORTS = 30n * SOL;
const MIN_AGE_SLOTS = 25;
const MAX_AGE_SLOTS = 700;
const MAX_SINGLE_BUY = 10n * SOL;
const MAX_TOP_BUYER_SHARE = 0.3;
const CORE_STAKE_CAP = 600_000_000n; // 0.6 SOL
const CORE_MIN_STAKE = 10_000_000n; // 0.01 SOL, the guardrail round-trip floor

// Core exits, as price ratios against the average entry price.
const STOP_RATIO = 0.89;
const TRAIL_ARM_RATIO = 1.9;
const TRAIL_PULLBACK = 0.38;
const CORE_HOLD_SLOTS = 600;

// Guardrail sleeve.
const FILLER_STAKE = 15_000_000n; // 0.015 SOL
const FILLER_MIN_RESERVE = 12n * SOL;
const FILLER_MIN_AGE = 100;
const FILLER_MAX_AGE = 4000;
const FILLER_TAKE_RATIO = 1.08;
const FILLER_STOP_RATIO = 0.92;
const FILLER_HOLD_SLOTS = 150;
const ROUND_TRIP_TARGET = 23; // guardrail is 20; a small buffer for failed fills
const PACE_SLOTS = 2000; // one more round trip due every this many slots

// Buys refuse a fill that is far worse than the decision-time price (the
// spike already ran away during the latency); sells always go through.
const BUY_SLIPPAGE_BPS = 4000;
const SELL_SLIPPAGE_BPS = 10_000;

interface CoinWatch {
  createdSlot: number | null;
  prevRealQuote: bigint;
  buyVolume: bigint;
  maxBuy: bigint;
  byBuyer: Map<string, bigint>;
  crossed: boolean;
}

interface Held {
  kind: 'core' | 'filler';
  entrySlot: number;
  peakRatio: number;
  sellSent: boolean;
}

const watch = new Map<Pubkey, CoinWatch>();
const held = new Map<Pubkey, Held>();
const intent = new Map<Pubkey, 'core' | 'filler'>(); // kind of a buy not yet filled
const traded = new Set<Pubkey>();
let firstSlot: number | null = null;
let roundTrips = 0;

function watchFor(mint: Pubkey): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = { createdSlot: null, prevRealQuote: 0n, buyVolume: 0n, maxBuy: 0n, byBuyer: new Map(), crossed: false };
    watch.set(mint, w);
  }
  return w;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function topBuyerShare(w: CoinWatch): number {
  if (w.buyVolume === 0n) return 1;
  let top = 0n;
  for (const v of w.byBuyer.values()) if (v > top) top = v;
  return Number(top) / Number(w.buyVolume);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxPositions = state.hello.caps.max_open_positions;

  // Fold this batch's events into the per-coin watch state, remembering
  // which coins cross the core reserve threshold on this very slot.
  const crossingNow: Pubkey[] = [];
  for (const e of batch.events) {
    const w = watchFor(e.mint);
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) {
        w.buyVolume += amount;
        if (amount > w.maxBuy) w.maxBuy = amount;
        w.byBuyer.set(e.user, (w.byBuyer.get(e.user) ?? 0n) + amount);
      }
      const realQuote = BigInt(e.real_quote_reserves);
      if (!w.crossed && w.prevRealQuote < CROSS_LAMPORTS && realQuote >= CROSS_LAMPORTS) {
        w.crossed = true;
        crossingNow.push(e.mint);
      }
      w.prevRealQuote = realQuote;
    }
  }

  // Register newly filled buys and finished round trips.
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) {
      held.set(mint, { kind: intent.get(mint) ?? 'core', entrySlot: slot, peakRatio: 1, sellSent: false });
      intent.delete(mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      held.delete(mint);
      roundTrips += 1;
    }
  }

  // Exits first, so a freed slot can be reused by an entry below.
  for (const [mint, h] of held) {
    if (h.sellSent || orders.length >= maxOrders) continue;
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) continue;
    const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
    const ratio = entryPrice > 0 ? priceOf(state, mint) / entryPrice : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.entrySlot;
    let exit = false;
    if (h.kind === 'core') {
      exit =
        ratio <= STOP_RATIO ||
        (h.peakRatio >= TRAIL_ARM_RATIO && ratio <= h.peakRatio * (1 - TRAIL_PULLBACK)) ||
        age >= CORE_HOLD_SLOTS;
    } else {
      exit = ratio >= FILLER_TAKE_RATIO || ratio <= FILLER_STOP_RATIO || age >= FILLER_HOLD_SLOTS;
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      h.sellSent = true;
    }
  }

  const committed = () => {
    const mints = new Set<Pubkey>(state.positions.keys());
    for (const p of state.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
    return mints.size;
  };
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  // Core entries on this slot's crossings.
  for (const mint of crossingNow) {
    if (orders.length >= maxOrders || committed() >= maxPositions) break;
    if (traded.has(mint) || held.has(mint)) continue;
    const w = watchFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || w.createdSlot === null) continue;
    const age = slot - w.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (w.maxBuy > MAX_SINGLE_BUY) continue;
    if (topBuyerShare(w) > MAX_TOP_BUYER_SHARE) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < CORE_STAKE_CAP ? cap : CORE_STAKE_CAP;
    if (stake < CORE_MIN_STAKE || freeCash < stake + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    traded.add(mint);
    intent.set(mint, 'core');
    freeCash -= stake + txFee;
  }

  // Guardrail sleeve: keep the round-trip pace, never taking the last slot.
  const elapsed = slot - firstSlot;
  const due = Math.min(ROUND_TRIP_TARGET, Math.floor(elapsed / PACE_SLOTS) + 2);
  if (roundTrips + committed() < due && committed() < maxPositions - 1 && orders.length < maxOrders) {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (traded.has(mint) || held.has(mint)) continue;
      const w = watchFor(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || w.createdSlot === null) continue;
      const age = slot - w.createdSlot;
      if (age < FILLER_MIN_AGE || age > FILLER_MAX_AGE) continue;
      if (curve.real_quote_reserves < FILLER_MIN_RESERVE) continue;
      if (state.maxBuyLamports(mint) < FILLER_STAKE || freeCash < FILLER_STAKE + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: FILLER_STAKE, max_slippage_bps: BUY_SLIPPAGE_BPS });
      traded.add(mint);
      intent.set(mint, 'filler');
      break;
    }
  }

  return orders;
}

await runBot({ onBatch });
