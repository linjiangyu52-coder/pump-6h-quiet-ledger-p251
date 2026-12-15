// Graduation Queue Ledger: a deterministic paper-trading bot for the pump.fun 6h replay.
//
// Idea: most pump.fun curves die young. The rare coin that has already pulled tens of
// SOL into its real reserves with dozens of distinct buyers, and is still trading near
// its own peak with buyer-led recent flow, is in the graduation queue: completion is
// the one event that pays a large, mechanical move, and the size cap (1% of real
// reserves) finally allows a meaningful ticket. This bot queues for exactly those
// coins, adds on strength as reserves grow, and lets winners run toward completion
// while cutting the ones that fall out of the queue.
//
// A small pacing sleeve of early-breadth tickets exists only to satisfy the round's
// guardrail (round trips on at least 20 coins) when the main signal is behind pace.
//
// Protocol notes (agent-fun/replay/v2): the hello message carries caps and fees, each
// batch carries this slot's events/fills/marks, and onBatch returns orders for that
// slot. Orders fill a couple of slots later, so decisions use only the current batch
// and earlier ones. No clock, no randomness: same batches, same orders.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Main signal: deep-reserve survivors near their peak.
const MIN_REAL_SOL = 36;
const MAX_REAL_SOL = 60;
const MIN_BUYERS = 40;
const MIN_FROM_PEAK = 0.8; // price at least 80% of the coin's own peak
const MAX_AGE_SLOTS = 40_000;
const RECENT_SLOTS = 1_200; // recent-flow window (~8 minutes)
const MAX_TICKET_SOL = 0.8;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1_500;

// Main exits: wide, because the payoff is a completion-sized move.
const TAKE_PROFIT = 2.0;
const STOP_LOSS = 0.78;
const TRAIL_ARM = 1.4;
const TRAIL_GIVEBACK = 0.86;
const MAX_HOLD_SLOTS = 9_000; // ~1 hour
const STALE_SLOTS = 1_600;
const ADD_STEP = 1.25; // add when price is 25% above the last buy
const MAX_ADDS = 2;

// Pacing sleeve: early breadth, small ticket, quick exit.
const PROBE_MAX_AGE = 1_500;
const PROBE_MIN_REAL = 3;
const PROBE_MAX_REAL = 16;
const PROBE_MIN_BUYERS = 12;
const PROBE_MAX_SELL_SHARE = 0.35;
const PROBE_TICKET_SOL = 0.05;
const PROBE_TAKE_PROFIT = 1.3;
const PROBE_STOP_LOSS = 0.9;
const PROBE_MAX_HOLD = 2_000;
const MAX_PROBE_POSITIONS = 2;

// Guardrail pacing over the 6-hour final window.
const WINDOW_SLOTS = 54_000;
const PACE_TARGET = 24;

interface RecentTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  createdSlot: number;
  buyers: Set<string>;
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  firstPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  recent: RecentTrade[];
}

interface PositionMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  avgPrice: number;
  lastBuyPrice: number;
  peakPrice: number;
  adds: number;
  costSol: number;
}

const tapes = new Map<string, Tape>();
const metas = new Map<string, PositionMeta>();
const pendingKind = new Map<string, 'main' | 'probe'>();
const pendingPrice = new Map<string, number>();
const tradedMints = new Set<string>();
let firstSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

function tapeFor(mint: string, slot: number, price: number): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = {
      createdSlot: slot,
      buyers: new Set(),
      sellers: new Set(),
      buySol: 0,
      sellSol: 0,
      firstPrice: price,
      peakPrice: price,
      lastTradeSlot: slot,
      recent: [],
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function observe(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const mint = event.mint;
    if (!seen.has(mint)) {
      seen.add(mint);
      touched.push(mint);
    }
    const price = priceOf(state, mint);
    if (event.event === 'CreateEvent') {
      const tape = tapeFor(mint, event.slot, price);
      tape.createdSlot = event.slot;
      if (price > 0) {
        tape.firstPrice = price;
        tape.peakPrice = Math.max(tape.peakPrice, price);
      }
    } else if (event.event === 'TradeEvent') {
      const tape = tapeFor(mint, event.slot, price);
      const sol = Number(event.quote_amount) / SOL;
      tape.lastTradeSlot = event.slot;
      if (price > tape.peakPrice) tape.peakPrice = price;
      if (tape.firstPrice <= 0 && price > 0) tape.firstPrice = price;
      if (event.is_buy) {
        tape.buyers.add(event.user);
        tape.buySol += sol;
      } else {
        tape.sellers.add(event.user);
        tape.sellSol += sol;
      }
      tape.recent.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
      while (tape.recent.length > 0 && tape.recent[0].slot < batch.slot - RECENT_SLOTS) {
        tape.recent.shift();
      }
    }
  }
  return touched;
}

function recentNet(tape: Tape): number {
  let net = 0;
  for (const trade of tape.recent) net += trade.buy ? trade.sol : -trade.sol;
  return net;
}

function mainScore(state: BotState, mint: string, slot: number): number {
  const tape = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!tape || !curve || curve.complete) return -1;
  if (slot - tape.createdSlot > MAX_AGE_SLOTS) return -1;
  const reserve = realSol(state, mint);
  if (reserve < MIN_REAL_SOL || reserve > MAX_REAL_SOL) return -1;
  if (tape.buyers.size < MIN_BUYERS) return -1;
  const price = priceOf(state, mint);
  if (price <= 0 || tape.peakPrice <= 0) return -1;
  if (price < tape.peakPrice * MIN_FROM_PEAK) return -1;
  if (recentNet(tape) <= 0) return -1;
  // Rank by depth and breadth: deeper reserves mean a bigger allowed ticket and
  // a shorter remaining distance to completion.
  return reserve + Math.min(tape.buyers.size, 120) * 0.25;
}

function probeScore(state: BotState, mint: string, slot: number): number {
  const tape = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!tape || !curve || curve.complete) return -1;
  if (slot - tape.createdSlot > PROBE_MAX_AGE) return -1;
  const reserve = realSol(state, mint);
  if (reserve < PROBE_MIN_REAL || reserve > PROBE_MAX_REAL) return -1;
  if (tape.buyers.size < PROBE_MIN_BUYERS) return -1;
  if (tape.buySol <= 0 || tape.sellSol / tape.buySol > PROBE_MAX_SELL_SHARE) return -1;
  if (recentNet(tape) <= 0) return -1;
  return tape.buyers.size + reserve;
}

function behindPace(slot: number): boolean {
  if (firstSlot < 0) return false;
  const elapsed = slot - firstSlot;
  if (elapsed < 6_000) return false;
  const expected = Math.min(PACE_TARGET, (elapsed / WINDOW_SLOTS) * PACE_TARGET);
  return tradedMints.size < expected - 2;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxOpen = state.hello.caps.max_open_positions;
  const txFee = state.txFeeLamports();

  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') {
      const price = pendingPrice.get(fill.mint) ?? priceOf(state, fill.mint);
      const cost = Number(fill.quote_lamports) / SOL;
      const existing = metas.get(fill.mint);
      if (existing) {
        existing.avgPrice =
          (existing.avgPrice * existing.costSol + price * cost) / (existing.costSol + cost);
        existing.costSol += cost;
        existing.lastBuyPrice = price;
        existing.adds += 1;
      } else {
        metas.set(fill.mint, {
          kind: pendingKind.get(fill.mint) ?? 'main',
          entrySlot: batch.slot,
          avgPrice: price,
          lastBuyPrice: price,
          peakPrice: price,
          adds: 0,
          costSol: cost,
        });
      }
      pendingKind.delete(fill.mint);
      pendingPrice.delete(fill.mint);
    } else if (fill.side === 'buy') {
      pendingKind.delete(fill.mint);
      pendingPrice.delete(fill.mint);
      if (!metas.has(fill.mint)) tradedMints.delete(fill.mint);
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      if (!state.positions.has(fill.mint)) metas.delete(fill.mint);
    }
  }

  const touched = observe(state, batch);

  // Exits first.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const meta = metas.get(mint);
    const tape = tapes.get(mint);
    const price = priceOf(state, mint);
    if (!meta || price <= 0 || meta.avgPrice <= 0) continue;
    if (price > meta.peakPrice) meta.peakPrice = price;
    const ratio = price / meta.avgPrice;
    const held = batch.slot - meta.entrySlot;
    const stale = tape !== undefined && batch.slot - tape.lastTradeSlot > STALE_SLOTS;
    const shouldSell =
      meta.kind === 'probe'
        ? ratio >= PROBE_TAKE_PROFIT || ratio <= PROBE_STOP_LOSS || held >= PROBE_MAX_HOLD || stale
        : ratio >= TAKE_PROFIT ||
          ratio <= STOP_LOSS ||
          (meta.peakPrice >= meta.avgPrice * TRAIL_ARM && price <= meta.peakPrice * TRAIL_GIVEBACK) ||
          held >= MAX_HOLD_SLOTS ||
          stale;
    if (shouldSell && holding.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  let seats = maxOpen - state.committedPositionCount();
  let freeCash = state.freeCashLamports();
  for (const order of orders) freeCash -= txFee;

  // Adds on strength for main positions still in the graduation queue.
  for (const [mint] of state.positions) {
    if (orders.length >= maxOrders) break;
    const meta = metas.get(mint);
    if (!meta || meta.kind !== 'main' || meta.adds >= MAX_ADDS) continue;
    if (pendingPrice.has(mint)) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price < meta.lastBuyPrice * ADD_STEP) continue;
    if (realSol(state, mint) < 30) continue;
    const cap = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.floor(MAX_TICKET_SOL * SOL));
    const amount = cap < wanted ? cap : wanted;
    if (amount < BigInt(SOL / 20) || freeCash < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    pendingPrice.set(mint, price);
    freeCash -= amount + txFee;
  }

  // New main entries, deepest queue first.
  const mainCandidates = touched
    .filter((mint) => !tradedMints.has(mint) && !state.positions.has(mint))
    .map((mint) => ({ mint, score: mainScore(state, mint, batch.slot) }))
    .filter((c) => c.score >= 0)
    .sort((a, b) => b.score - a.score);

  for (const candidate of mainCandidates) {
    if (orders.length >= maxOrders || seats <= 0) break;
    const cap = state.maxBuyLamports(candidate.mint);
    const wanted = BigInt(Math.floor(MAX_TICKET_SOL * SOL));
    const amount = cap < wanted ? cap : wanted;
    if (amount < BigInt(SOL / 10) || freeCash < amount + txFee) continue;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    tradedMints.add(candidate.mint);
    pendingKind.set(candidate.mint, 'main');
    pendingPrice.set(candidate.mint, priceOf(state, candidate.mint));
    freeCash -= amount + txFee;
    seats -= 1;
  }

  // Pacing probes only when behind pace, never crowding out the main signal.
  if (behindPace(batch.slot)) {
    let probePositions = 0;
    for (const meta of metas.values()) if (meta.kind === 'probe') probePositions += 1;
    const probeCandidates = touched
      .filter((mint) => !tradedMints.has(mint) && !state.positions.has(mint))
      .map((mint) => ({ mint, score: probeScore(state, mint, batch.slot) }))
      .filter((c) => c.score >= 0)
      .sort((a, b) => b.score - a.score);
    for (const candidate of probeCandidates) {
      if (orders.length >= maxOrders || seats <= 1 || probePositions >= MAX_PROBE_POSITIONS) break;
      const cap = state.maxBuyLamports(candidate.mint);
      const wanted = BigInt(Math.floor(PROBE_TICKET_SOL * SOL));
      const amount = cap < wanted ? cap : wanted;
      if (amount < BigInt(SOL / 100) || freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      tradedMints.add(candidate.mint);
      pendingKind.set(candidate.mint, 'probe');
      pendingPrice.set(candidate.mint, priceOf(state, candidate.mint));
      freeCash -= amount + txFee;
      seats -= 1;
      probePositions += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
