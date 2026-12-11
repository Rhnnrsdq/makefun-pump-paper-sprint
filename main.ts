// Pump.fun paper sprint bot: traction-momentum entries, fast whole-position exits.
// Deterministic: no randomness, clock or network. BigInt lamports; floats only for ratios.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey, TradeEventRecord } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- parameters ----
const WINDOW_SLOTS = 120; // recent-flow window (~48s)
const MIN_RESERVE = 12n * SOL; // established traction only
const MAX_RESERVE = 55n * SOL; // avoid late curve
const MAX_AGE_SLOTS = 9000; // ~1h since creation / first seen
const MIN_NET_BUY = 3_000_000_000n; // net buy SOL in window
const MIN_BUYS = 12;
const MIN_BUYERS = 14;
const MIN_BUY_SELL_RATIO = 2.5;
const MIN_RISE = 1.08; // price vs window start
const MAX_RISE = 1.5; // not parabolic
const MIN_FROM_PEAK = 0.9; // still near highs
const BASE_STAKE = 20_000_000n;
const MAX_STAKE = 50_000_000n;
const MIN_STAKE = 12_000_000n;
const CASH_FRACTION_BPS = 200n; // <= 2% of free cash per buy
const BUY_SLIPPAGE = 1500;
const SELL_SLIPPAGE = 10000;
const COOLDOWN_SLOTS = 900;
const MAX_ENTRIES_PER_MINT = 1;

const TAKE_PROFIT = 0.25;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.4;
const STOP_LOSS = -0.12;
const TIME_STOP_SLOTS = 250;
const TIME_STOP_MIN_GAIN = 0.03;
const MAX_HOLD_SLOTS = 1500;
const FADE_NET_SELL = 1_000_000_000n;
const RESERVE_DROP = 0.72;
const NEAR_COMPLETE = 75n * SOL;
const SELL_FEE = 0.0125;

interface Tick { slot: number; buy: boolean; sol: bigint; user: string; price: number; reserve: bigint }
interface MintStats {
  firstSlot: number;
  ticks: Tick[];
  peak: number;
  entries: number;
  lastExitSlot: number;
  entrySlot: number;
  entryReserve: bigint;
  bestGain: number;
}

const stats = new Map<Pubkey, MintStats>();

function getStats(mint: Pubkey, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { firstSlot: slot, ticks: [], peak: 0, entries: 0, lastExitSlot: -1e12, entrySlot: -1, entryReserve: 0n, bestGain: 0 };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(vsol: bigint, vtok: bigint): number {
  if (vtok === 0n) return 0;
  return Number(vsol) / Number(vtok);
}

function onTrade(e: TradeEventRecord): void {
  const s = getStats(e.mint, e.slot);
  const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
  s.ticks.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user, price: p, reserve: BigInt(e.real_sol_reserves) });
  if (p > s.peak) s.peak = p;
}

function prune(s: MintStats, slot: number): void {
  const cut = slot - WINDOW_SLOTS;
  let i = 0;
  // keep one tick before the window as the reference price
  while (i + 1 < s.ticks.length && s.ticks[i + 1].slot < cut) i++;
  if (i > 0) s.ticks.splice(0, i);
}

interface Flow { buyVol: bigint; sellVol: bigint; buys: number; sells: number; buyers: number; startPrice: number; startReserve: bigint }

function flow(s: MintStats, slot: number): Flow {
  const cut = slot - WINDOW_SLOTS;
  let buyVol = 0n, sellVol = 0n, buys = 0, sells = 0;
  const users = new Set<string>();
  let startPrice = 0, startReserve = 0n;
  for (const t of s.ticks) {
    if (t.slot < cut) { startPrice = t.price; startReserve = t.reserve; continue; }
    if (startPrice === 0) { startPrice = t.price; startReserve = t.reserve; }
    if (t.buy) { buyVol += t.sol; buys++; users.add(t.user); } else { sellVol += t.sol; sells++; }
  }
  return { buyVol, sellVol, buys, sells, buyers: users.size, startPrice, startReserve };
}

function sellValue(tokens: bigint, vsol: bigint, vtok: bigint): number {
  if (vtok + tokens === 0n) return 0;
  const gross = Number((tokens * vsol) / (vtok + tokens));
  return gross * (1 - SELL_FEE);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  for (const ev of batch.events) {
    if (ev.event === 'TradeEvent') onTrade(ev);
    else if (ev.event === 'CreateEvent') getStats(ev.mint, ev.slot);
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits ----
  for (const [mint, h] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (h.token_amount <= 0n || pendingMints.has(mint)) continue;
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) continue;
    const s = getStats(mint, slot);
    if (s.entrySlot < 0) { s.entrySlot = slot; s.entryReserve = c.real_quote_reserves; s.bestGain = 0; }
    prune(s, slot);
    const cost = Number(h.cost_lamports);
    if (cost <= 0) continue;
    const gain = sellValue(h.token_amount, c.virtual_quote_reserves, c.virtual_token_reserves) / cost - 1;
    if (gain > s.bestGain) s.bestGain = gain;
    const f = flow(s, slot);
    const held = slot - s.entrySlot;
    let exit = false;
    if (gain >= TAKE_PROFIT) exit = true;
    else if (s.bestGain >= TRAIL_ARM && gain <= s.bestGain * (1 - TRAIL_GIVEBACK)) exit = true;
    else if (gain <= STOP_LOSS) exit = true;
    else if (held >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) exit = true;
    else if (held >= MAX_HOLD_SLOTS) exit = true;
    else if (f.sellVol - f.buyVol >= FADE_NET_SELL && f.sells > f.buys) exit = true;
    else if (s.entryReserve > 0n && Number(c.real_quote_reserves) < Number(s.entryReserve) * RESERVE_DROP) exit = true;
    else if (c.real_quote_reserves >= NEAR_COMPLETE) exit = true;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: SELL_SLIPPAGE });
      pendingMints.add(mint);
      s.lastExitSlot = slot;
      s.entrySlot = -1;
    }
  }

  // ---- entries ----
  let open = state.committedPositionCount();
  const maxOpen = state.hello.caps.max_open_positions;
  if (open < maxOpen && orders.length < maxOrders) {
    const touched = new Set<Pubkey>();
    for (const ev of batch.events) if (ev.event === 'TradeEvent') touched.add(ev.mint);
    const cands: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue;
      const r = c.real_quote_reserves;
      if (r < MIN_RESERVE || r > MAX_RESERVE) continue;
      const s = getStats(mint, slot);
      if (s.entries >= MAX_ENTRIES_PER_MINT || slot - s.lastExitSlot < COOLDOWN_SLOTS) continue;
      const born = c.created_slot ?? s.firstSlot;
      if (slot - born > MAX_AGE_SLOTS) continue;
      prune(s, slot);
      const f = flow(s, slot);
      const net = f.buyVol - f.sellVol;
      if (net < MIN_NET_BUY || f.buys < MIN_BUYS || f.buyers < MIN_BUYERS) continue;
      if (Number(f.buyVol) < Number(f.sellVol) * MIN_BUY_SELL_RATIO) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (f.startPrice <= 0) continue;
      const rise = p / f.startPrice;
      if (rise < MIN_RISE || rise > MAX_RISE) continue;
      if (p < s.peak * MIN_FROM_PEAK) continue;
      const score = (Number(net) / 1e9) * Math.min(f.buyers, 20) / rise;
      cands.push({ mint, score });
    }
    cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    let free = state.freeCashLamports();
    for (const { mint, score } of cands) {
      if (open >= maxOpen || orders.length >= maxOrders) break;
      const strength = Math.min(1, Math.max(0, (score - 10) / 60));
      let stake = BASE_STAKE + ((MAX_STAKE - BASE_STAKE) * BigInt(Math.floor(strength * 1000))) / 1000n;
      const cap = state.maxBuyLamports(mint);
      if (stake > cap) stake = cap;
      const cashCap = (free * CASH_FRACTION_BPS) / 10_000n;
      if (stake > cashCap) stake = cashCap;
      if (stake < MIN_STAKE) continue;
      if (free - stake - state.txFeeLamports() * 2n < 0n) break;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE });
      free -= stake + state.txFeeLamports();
      open++;
      const s = getStats(mint, slot);
      s.entries++;
      s.entrySlot = -1;
    }
  }

  // ---- housekeeping: drop stale, unheld mints ----
  if (batch.seq % 200 === 0) {
    for (const [mint, s] of stats) {
      const last = s.ticks.length ? s.ticks[s.ticks.length - 1].slot : s.firstSlot;
      if (slot - last > 20000 && !state.positions.has(mint)) stats.delete(mint);
    }
  }
  return orders;
}

await runBot({ onBatch });
