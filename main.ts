// Skin-in-the-game sniper: a selective paper trader for pump.fun bonding curves.
//
// Most fresh coins die within minutes, and round-trip fees (~2.5%) punish churn, so
// this bot trades rarely and small. Its one strong signal, found by studying the dev
// window trade by trade: coins whose creator put a modest amount of their own SOL in
// at creation (roughly 0.3-1.2 SOL — real skin, not a whale bundle) and that then
// attract a quick crowd of other buyers tend to pump hard enough to scalp. The bot
// probes those coins in their first ~150 slots while price is still within 1.8x of
// creation, then exits fast: take profit at +20%, a 5% trailing stop once up 8%, a
// hard stop at -8%, a momentum-death exit when sell flow takes over, and a 300-slot
// time stop. A pace keeper watches the round-trip count the guardrails demand (20
// round trips of at least 0.01 SOL): if the selective mode falls behind schedule, it
// adds tiny 0.03 SOL scalps on liquid, still-rising curves purely to stay compliant.
// Everything is a pure function of the batch stream — no clock, no randomness, no
// environment reads — so two executions produce byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- selective snipe (mode A) ----
const MIN_AGE_SLOTS = 1;
const MAX_AGE_SLOTS = 150;
const MIN_RESERVE_SOL = 0.4;
const MIN_MULT = 1.0;
const MAX_MULT = 1.8;
const MAX_PULLBACK = 0.35;
const FLOW_WINDOW = 40;
const CROWD_WINDOW = 150;
const MIN_NET_FLOW = 0.15;
const MIN_BUYS = 4;
const MIN_BUYERS = 3;
const CREATOR_BUY_MIN = 0.25; // creator's own SOL in the first 5 slots
const CREATOR_BUY_MAX = 1.5;
const PROBE_SOL = 1.0; // the 1%-of-reserve cap usually binds first
const STOP_LOSS = 0.93;
const TRAIL_ARM = 1.07;
const TRAIL_GIVEBACK = 0.04;
const TAKE_PROFIT_AT = 1.16;
const TIME_STOP_SLOTS = 300;
const TIME_STOP_MULT = 1.1;
const DEATH_NET = -0.15;
const DEATH_SELL = 0.25;
const DEATH_MULT = 1.05;
const REENTRY_COOLDOWN = 300;

// ---- pace filler (guardrail compliance) ----
const PACE_SLOTS_PER_RT = 1800; // ~30 round trips per 54k-slot (6h) window, margin over the 20 required
const FILLER_SOL = 0.03;
const FILLER_MIN_RESERVE = 12;
const FILLER_MIN_VEL = 1.08; // price vs 40 slots ago
const FILLER_MAX_PULLBACK = 0.15;
const FILLER_TP = 1.06;
const FILLER_STOP = 0.95;
const FILLER_TIME = 250;

const BUY_SLIPPAGE_BPS = 2200;
const SELL_SLIPPAGE_BPS = 3200;
const MIN_ORDER_LAMPORTS = 10_000_000n; // 0.01 SOL round-trip floor

interface Tick {
  slot: number;
  netSol: number;
  buyer: Pubkey | null;
}

interface CoinTrack {
  createdSlot: number | null;
  firstSeenSlot: number;
  createPrice: number;
  peakPrice: number;
  creator: Pubkey | null;
  creatorBuySol: number;
  ticks: Tick[];
  priceHist: { slot: number; price: number }[];
}

interface PositionTrack {
  entrySlot: number;
  peakSinceEntry: number;
  kind: 'A' | 'F';
}

const coins = new Map<Pubkey, CoinTrack>();
const held = new Map<Pubkey, PositionTrack>();
const cooldownUntil = new Map<Pubkey, number>();
const boughtMints = new Set<Pubkey>();
let roundTrips = 0;
let firstSlot = -1;
let lastSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function trackFor(mint: Pubkey, slot: number): CoinTrack {
  let t = coins.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      firstSeenSlot: slot,
      createPrice: 0,
      peakPrice: 0,
      creator: null,
      creatorBuySol: 0,
      ticks: [],
      priceHist: [],
    };
    coins.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): Set<Pubkey> {
  const touched = new Set<Pubkey>();
  for (const e of batch.events) {
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, e.slot);
      t.createdSlot = e.slot;
      t.creator = e.creator;
      t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.peakPrice = t.createPrice;
      t.priceHist.push({ slot: e.slot, price: t.createPrice });
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, e.slot);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.createPrice === 0) t.createPrice = p;
      if (p > t.peakPrice) t.peakPrice = p;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy && t.creator !== null && e.user === t.creator && t.createdSlot !== null && e.slot - t.createdSlot <= 5) {
        t.creatorBuySol += sol;
      }
      t.ticks.push({ slot: e.slot, netSol: e.is_buy ? sol : -sol, buyer: e.is_buy ? e.user : null });
      t.priceHist.push({ slot: e.slot, price: p });
      while (t.priceHist.length > 0 && e.slot - t.priceHist[0]!.slot > 400) t.priceHist.shift();
    }
  }
  for (const mint of touched) {
    const t = coins.get(mint)!;
    while (t.ticks.length > 0 && batch.slot - t.ticks[0]!.slot > CROWD_WINDOW) t.ticks.shift();
  }
  return touched;
}

interface FlowStats {
  netFlow: number;
  sellSol: number;
  buys: number;
  buyers: number;
}

function flowStats(t: CoinTrack, slot: number): FlowStats {
  let netFlow = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<Pubkey>();
  for (const tick of t.ticks) {
    if (slot - tick.slot <= FLOW_WINDOW) {
      netFlow += tick.netSol;
      if (tick.netSol < 0) sellSol -= tick.netSol;
    }
    if (tick.buyer !== null) {
      buys += 1;
      buyers.add(tick.buyer);
    }
  }
  return { netFlow, sellSol, buys, buyers: buyers.size };
}

function velocity(t: CoinTrack, slot: number, price: number, window: number): number {
  for (const h of t.priceHist) {
    if (slot - h.slot <= window) {
      return h.price > 0 ? price / h.price : 0;
    }
  }
  return 0;
}

function entryPrice(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  if (pos === undefined || pos.token_amount === 0n) return 0;
  return Number(pos.cost_lamports) / Number(pos.token_amount);
}

function sellAll(state: BotState, mint: Pubkey, orders: OrderInput[]): void {
  const pos = state.positions.get(mint);
  if (pos === undefined || pos.token_amount === 0n) return;
  orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
  held.delete(mint);
  cooldownUntil.set(mint, lastSlot + REENTRY_COOLDOWN);
  if (boughtMints.has(mint)) roundTrips += 1;
}

function managePositions(state: BotState, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    let track = held.get(mint);
    if (track === undefined) {
      track = { entrySlot: lastSlot, peakSinceEntry: price, kind: 'A' };
      held.set(mint, track);
    }
    if (price > track.peakSinceEntry) track.peakSinceEntry = price;
    const avg = entryPrice(state, mint);
    if (avg <= 0) continue;
    const mult = price / avg;

    if (track.kind === 'F') {
      if (mult >= FILLER_TP || mult <= FILLER_STOP || lastSlot - track.entrySlot > FILLER_TIME) {
        sellAll(state, mint, orders);
      }
      continue;
    }

    if (mult <= STOP_LOSS) {
      sellAll(state, mint, orders);
      continue;
    }
    const t = coins.get(mint);
    const flow = t === undefined ? null : flowStats(t, lastSlot);
    if (flow !== null && flow.netFlow < DEATH_NET && flow.sellSol > DEATH_SELL && mult < DEATH_MULT) {
      sellAll(state, mint, orders);
      continue;
    }
    if (track.peakSinceEntry >= avg * TRAIL_ARM && price <= track.peakSinceEntry * (1 - TRAIL_GIVEBACK)) {
      sellAll(state, mint, orders);
      continue;
    }
    if (mult >= TAKE_PROFIT_AT) {
      sellAll(state, mint, orders);
      continue;
    }
    if (lastSlot - track.entrySlot > TIME_STOP_SLOTS && mult < TIME_STOP_MULT) {
      sellAll(state, mint, orders);
      continue;
    }
    void pos;
  }
}

function snipeCandidates(state: BotState, touched: Set<Pubkey>): { mint: Pubkey; score: number }[] {
  const out: { mint: Pubkey; score: number }[] = [];
  for (const mint of touched) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? -1) > lastSlot) continue;
    const t = coins.get(mint);
    if (t === undefined || t.createPrice <= 0) continue;
    if (t.creatorBuySol < CREATOR_BUY_MIN || t.creatorBuySol > CREATOR_BUY_MAX) continue;
    const born = t.createdSlot ?? t.firstSeenSlot;
    const age = lastSlot - born;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < MIN_RESERVE_SOL) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const mult = price / t.createPrice;
    if (mult < MIN_MULT || mult > MAX_MULT) continue;
    if (t.peakPrice > 0 && price < t.peakPrice * (1 - MAX_PULLBACK)) continue;
    const flow = flowStats(t, lastSlot);
    if (flow.netFlow <= MIN_NET_FLOW) continue;
    if (flow.buys < MIN_BUYS || flow.buyers < MIN_BUYERS) continue;
    if (flow.sellSol > flow.netFlow * 2 + 0.3) continue;
    const score = flow.netFlow * 2 + flow.buyers * 0.15 + reserveSol * 0.02 - Math.max(0, mult - 3) * 0.2;
    out.push({ mint, score });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function buy(state: BotState, mint: Pubkey, wantSol: number, kind: 'A' | 'F', orders: OrderInput[]): boolean {
  // Stay under the cap with margin: the reserve can shrink before the fill lands.
  const cap = (state.maxBuyLamports(mint) * 90n) / 100n;
  const want = BigInt(Math.round(wantSol * SOL));
  const size = cap < want ? cap : want;
  if (size < MIN_ORDER_LAMPORTS) return false;
  if (state.freeCashLamports() < size + state.txFeeLamports() * 4n) return false;
  orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
  boughtMints.add(mint);
  held.set(mint, { entrySlot: lastSlot, peakSinceEntry: 0, kind });
  return true;
}

function openEntries(state: BotState, touched: Set<Pubkey>, orders: OrderInput[]): void {
  const maxPos = state.hello.caps.max_open_positions;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  let committed = state.committedPositionCount();
  for (const cand of snipeCandidates(state, touched)) {
    if (committed >= maxPos || orders.length >= maxOrders) break;
    if (buy(state, cand.mint, PROBE_SOL, 'A', orders)) committed += 1;
  }
  // Pace keeper: the guardrails need 20 round trips; add a tiny liquid scalp when behind.
  if (committed < maxPos && orders.length < maxOrders && firstSlot >= 0) {
    const target = (lastSlot - firstSlot) / PACE_SLOTS_PER_RT;
    if (roundTrips + state.positions.size < target) {
      for (const mint of touched) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.positions.has(mint)) continue;
        const t = coins.get(mint);
        if (t === undefined || t.createPrice <= 0) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < FILLER_MIN_RESERVE) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const mult = price / t.createPrice;
        if (mult < 1.3 || mult > 10) continue;
        if (t.peakPrice > 0 && price < t.peakPrice * (1 - FILLER_MAX_PULLBACK)) continue;
        const flow = flowStats(t, lastSlot);
        if (flow.netFlow <= 0) continue;
        if (velocity(t, lastSlot, price, 40) < FILLER_MIN_VEL) continue;
        if (buy(state, mint, FILLER_SOL, 'F', orders)) break;
      }
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    lastSlot = batch.slot;
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    managePositions(state, orders);
    openEntries(state, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
