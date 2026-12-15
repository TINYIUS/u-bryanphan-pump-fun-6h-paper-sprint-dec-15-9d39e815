// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Protocol: newline-delimited JSON on stdin/stdout. The harness sends one
// "hello", then "batch" messages (events, marks, fills, account) and a final
// "done". For every batch we must answer exactly one
// {"type":"reply","seq":<batch seq>,"orders":[...]} line, echoing the slot's
// batch seq. Orders are buys (quote_lamports) or sells (token_amount), each
// with a unique client_id and max_slippage_bps. Fully deterministic: no
// clock, no randomness, ties broken by mint string.
//
// Strategy: disciplined short-horizon momentum on bonding-curve coins.
// Enter only when recent buy flow is broad (many distinct buyers), dominant
// over sell flow, price is rising but not yet parabolic, and the real SOL
// reserve is deep enough that our order is a small slice of it. Size is
// capped by both bankroll share and a fraction of the real reserve (the
// harness caps orders at 1% of real reserve). Exits: hard stop, partial
// take-profit, trailing stop after a strong run, momentum-decay exit,
// time-based exit, creator-dump / completion exit, and a flatten near the
// end of the 6h window. Entry thresholds relax late in the window if we
// still need distinct coins for the guardrail (round trips on >=20 mints).

type AnyObj = Record<string, any>;

const LAMPORTS = 1e9;
const WINDOW_SEC = 6 * 3600; // final window length

// --- Tunable parameters (conservative: survival + positive expectancy) ---
const P = {
  maxPositions: 5, // harness cap
  baseSizeSol: 0.25, // 2.5% of the 10 SOL bankroll per position
  reserveFrac: 0.0085, // order <= 0.85% of real SOL reserve (cap is 1%)
  minSizeSol: 0.021, // above the 0.01 SOL round-trip guardrail minimum
  maxCashFracPerBuy: 0.2,
  buySlippageBps: 500,
  sellSlippageBps: 800,
  stopPnl: -0.16, // hard stop vs cost (fees included in cost)
  takeHalfPnl: 0.55, // sell half here
  takeAllPnl: 1.6, // sell everything here
  trailArmPnl: 0.35, // trailing stop arms after this gain
  trailDrop: 0.26, // exit if price falls this far from peak once armed
  softTimeSec: 720, // after 12 min, exit unless meaningfully green
  softTimeMinPnl: 0.08,
  hardTimeSec: 1500, // 25 min max hold
  cooldownSec: 600, // per-mint re-entry cooldown after an exit
  maxEntriesPerMint: 2,
  noEntryLastSec: 1200, // stop opening in the last 20 min
  flattenLastSec: 240, // flatten everything in the last 4 min
  maxBuysPerBatch: 2,
};

interface TradeRec { ts: number; sol: number; buy: boolean; user: string }
interface Coin {
  mint: string;
  createdTs: number; // 0 if CreateEvent not seen
  firstTs: number;
  firstPrice: number;
  lastTs: number;
  price: number; // lamports per token unit (virtual quote / virtual token)
  realSol: number; // real SOL reserve, in SOL
  creator: string;
  creatorSold: boolean;
  complete: boolean;
  trades: TradeRec[];
  prices: { ts: number; p: number }[];
  entries: number;
  cooldownUntil: number;
  blacklisted: boolean;
}
interface PosMeta {
  entryTs: number;
  peakPrice: number;
  tookHalf: boolean;
  stopExit: boolean;
}

const coins = new Map<string, Coin>();
const posMeta = new Map<string, PosMeta>();
const pending = new Map<string, { mint: string; side: string; ts: number }>();
const filledBuyMints = new Set<string>();
let orderCounter = 0;
let startTs = 0; // timestamp of first event seen (window start proxy)
let startSlot = 0;
let nowTs = 0;
let batchCount = 0;
let capitalSol = 10;
let maxPositionsCap = P.maxPositions;
let maxOrdersPerBatch = 16;

function num(v: any): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, ts: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdTs: 0, firstTs: ts, firstPrice: 0, lastTs: ts, price: 0,
      realSol: 0, creator: "", creatorSold: false, complete: false,
      trades: [], prices: [], entries: 0, cooldownUntil: 0, blacklisted: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, ts: number, price: number, realSol: number): void {
  if (price > 0) {
    c.price = price;
    if (c.firstPrice <= 0) c.firstPrice = price;
    const last = c.prices[c.prices.length - 1];
    if (!last || ts - last.ts >= 2 || price !== last.p) {
      c.prices.push({ ts, p: price });
      if (c.prices.length > 240) c.prices.splice(0, c.prices.length - 240);
    }
  }
  if (realSol >= 0) c.realSol = realSol;
  if (ts > c.lastTs) c.lastTs = ts;
}

function handleEvent(ev: AnyObj): void {
  const mint = typeof ev.mint === "string" ? ev.mint : "";
  if (!mint) return;
  const ts = num(ev.timestamp) || num(ev.block_time) || nowTs;
  if (ts > 0 && (startTs === 0 || ts < startTs)) startTs = ts;
  if (ts > nowTs) nowTs = ts;
  const c = getCoin(mint, ts || nowTs);
  if (ev.event === "CreateEvent") {
    c.createdTs = ts;
    if (typeof ev.creator === "string") c.creator = ev.creator;
    const vt = num(ev.virtual_token_reserves);
    const vs = num(ev.virtual_sol_reserves);
    if (vt > 0 && vs > 0) notePrice(c, ts, vs / vt, 0);
  } else if (ev.event === "CompleteEvent") {
    c.complete = true;
    c.lastTs = Math.max(c.lastTs, ts);
  } else if (ev.event === "TradeEvent") {
    const vt = num(ev.virtual_token_reserves);
    const vs = num(ev.virtual_sol_reserves);
    const real = num(ev.real_sol_reserves) / LAMPORTS;
    if (vt > 0 && vs > 0) notePrice(c, ts, vs / vt, real);
    else if (real >= 0) c.realSol = real;
    if (typeof ev.creator === "string" && ev.creator) c.creator = ev.creator;
    const isBuy = ev.is_buy === true;
    if (!isBuy && c.creator && ev.user === c.creator) c.creatorSold = true;
    c.trades.push({ ts, sol: num(ev.sol_amount) / LAMPORTS, buy: isBuy, user: String(ev.user || "") });
    // Keep only the recent flow window; prune lazily on append.
    while (c.trades.length > 0 && ts - c.trades[0].ts > 180) c.trades.shift();
    if (c.trades.length > 600) c.trades.splice(0, c.trades.length - 600);
    if (ts > c.lastTs) c.lastTs = ts;
  }
}

function windowStats(c: Coin, spanSec: number) {
  let buyVol = 0, sellVol = 0, buys = 0, sells = 0, maxBuy = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (nowTs - t.ts > spanSec) continue;
    if (t.buy) {
      buyVol += t.sol; buys++;
      if (t.sol > maxBuy) maxBuy = t.sol;
      if (t.user) buyers.add(t.user);
    } else {
      sellVol += t.sol; sells++;
    }
  }
  return { buyVol, sellVol, buys, sells, maxBuy, uniqBuyers: buyers.size };
}

function priceAgo(c: Coin, secAgo: number): number {
  const target = nowTs - secAgo;
  let best = 0;
  for (const s of c.prices) {
    if (s.ts <= target) best = s.p;
    else break;
  }
  return best;
}

function recentPeak(c: Coin, spanSec: number): number {
  let peak = 0;
  for (const s of c.prices) if (nowTs - s.ts <= spanSec && s.p > peak) peak = s.p;
  return peak;
}

function elapsedSec(slot: number): number {
  let e = 0;
  if (startTs > 0 && nowTs > startTs) e = nowTs - startTs;
  if (startSlot > 0 && slot > startSlot) e = Math.max(e, (slot - startSlot) * 0.4);
  return e;
}

// Entry thresholds by urgency level. Level rises late in the window only if
// we still owe distinct-coin round trips for the guardrail.
function thresholds(level: number) {
  if (level <= 0) return { minReal: 4, maxReal: 65, buyVol: 0.8, ratio: 2.0, buys: 6, uniq: 4, mom: 0.06, maxAge: 1200 };
  if (level === 1) return { minReal: 3, maxReal: 70, buyVol: 0.7, ratio: 1.7, buys: 5, uniq: 4, mom: 0.04, maxAge: 1800 };
  if (level === 2) return { minReal: 2.5, maxReal: 75, buyVol: 0.4, ratio: 1.4, buys: 4, uniq: 3, mom: 0.0, maxAge: 2700 };
  return { minReal: 2, maxReal: 80, buyVol: 0.25, ratio: 1.1, buys: 3, uniq: 2, mom: -0.05, maxAge: 3600 };
}

function urgencyLevel(elapsed: number): number {
  const distinct = filledBuyMints.size;
  if (distinct >= 22) return 0;
  const frac = elapsed / WINDOW_SEC;
  if (frac > 0.9 && distinct < 20) return 3;
  if (frac > 0.75 && distinct < 20) return 2;
  if (frac > 0.5 && distinct < 12) return 1;
  return 0;
}

function nextClientId(): string {
  orderCounter++;
  return "o" + orderCounter;
}

// Trailing stop: only once the position has been up at least trailArmPnl at
// its peak, is still non-negative now, and price has fallen trailDrop below
// that peak. Peak/current gains are measured against cost (fees included).
function trailExit(meta: PosMeta, price: number, pnl: number, valueSol: number, tokens: number, costSol: number): boolean {
  if (price <= 0 || meta.peakPrice <= 0 || pnl < 0) return false;
  const cost = Math.max(costSol, 1e-9);
  if (valueSol / cost - 1 < 0) return false;
  if (price > meta.peakPrice * (1 - P.trailDrop)) return false;
  return meta.peakPrice * tokens / LAMPORTS / cost - 1 >= P.trailArmPnl;
}

// Tokens to sell this batch: the requested fraction of the position,
// chunked so the order stays under the 1%-of-real-reserve cap (we target
// reserveFrac of it). A partial exit therefore completes over later batches
// as long as its trigger keeps firing.
function sellTokens(tokens: number, sellFrac: number, c: Coin | undefined, price: number): number {
  let n = Math.floor(tokens * sellFrac);
  if (c && c.realSol > 0 && price > 0) {
    const capTokens = Math.floor((P.reserveFrac * c.realSol * LAMPORTS) / price);
    if (capTokens > 0 && n > capTokens) n = capTokens;
  }
  return n;
}

function decideOrders(batch: AnyObj): AnyObj[] {
  const slot = num(batch.slot);
  if (startSlot === 0 && slot > 0) startSlot = slot;
  const orders: AnyObj[] = [];

  // Ingest events, marks, fills.
  if (Array.isArray(batch.events)) for (const ev of batch.events) if (ev && typeof ev === "object") handleEvent(ev);
  if (Array.isArray(batch.marks)) {
    for (const m of batch.marks) {
      if (!m || typeof m.mint !== "string") continue;
      const c = getCoin(m.mint, nowTs);
      const vt = num(m.virtual_token_reserves);
      const vq = num(m.virtual_quote_reserves);
      const real = num(m.real_quote_reserves) / LAMPORTS;
      if (vt > 0 && vq > 0) notePrice(c, nowTs, vq / vt, real);
    }
  }
  if (Array.isArray(batch.fills)) {
    for (const f of batch.fills) {
      if (!f || typeof f.client_id !== "string") continue;
      pending.delete(f.client_id);
      if (f.status !== "filled") continue;
      const c = coins.get(f.mint);
      if (f.side === "buy") {
        filledBuyMints.add(f.mint);
        if (!posMeta.has(f.mint)) {
          posMeta.set(f.mint, { entryTs: nowTs, peakPrice: c ? c.price : 0, tookHalf: false, stopExit: false });
        }
      } else if (f.side === "sell" && c) {
        c.cooldownUntil = nowTs + P.cooldownSec;
        const meta = posMeta.get(f.mint);
        if (meta && meta.stopExit) c.blacklisted = true;
      }
    }
  }
  // Expire stale pending orders (fills should arrive within a few slots).
  for (const [id, p] of pending) if (nowTs - p.ts > 120) pending.delete(id);
  const pendingMints = new Set<string>();
  let pendingBuys = 0;
  for (const p of pending.values()) {
    pendingMints.add(p.mint);
    if (p.side === "buy") pendingBuys++;
  }

  const account = batch.account && typeof batch.account === "object" ? batch.account : {};
  const cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions: AnyObj[] = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map<string, { tokens: number; costSol: number }>();
  for (const pos of positions) {
    if (!pos || typeof pos.mint !== "string") continue;
    const tokens = num(pos.token_amount);
    if (tokens > 0) held.set(pos.mint, { tokens, costSol: num(pos.cost_lamports) / LAMPORTS });
  }
  for (const mint of [...posMeta.keys()]) if (!held.has(mint) && !pendingMints.has(mint)) posMeta.delete(mint);

  const elapsed = elapsedSec(slot);
  const flattening = elapsed > WINDOW_SEC - P.flattenLastSec;
  const entriesOpen = elapsed < WINDOW_SEC - P.noEntryLastSec;

  // Equity estimate for size throttling (positions at mark, else at cost).
  let equitySol = cashSol;
  for (const [mint, h] of held) {
    const c = coins.get(mint);
    equitySol += c && c.price > 0 ? (h.tokens * c.price) / LAMPORTS : h.costSol;
  }
  const sizeScale = equitySol < capitalSol * 0.92 ? 0.6 : 1;

  // --- Exits first ---
  const heldSorted = [...held.keys()].sort();
  for (const mint of heldSorted) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingMints.has(mint)) continue;
    const h = held.get(mint)!;
    const c = coins.get(mint);
    let meta = posMeta.get(mint);
    if (!meta) {
      meta = { entryTs: nowTs, peakPrice: c ? c.price : 0, tookHalf: false, stopExit: false };
      posMeta.set(mint, meta);
    }
    const price = c ? c.price : 0;
    if (price > meta.peakPrice) meta.peakPrice = price;
    const valueSol = price > 0 ? (h.tokens * price) / LAMPORTS : h.costSol;
    const pnl = h.costSol > 0 ? valueSol / h.costSol - 1 : 0;
    const holdSec = nowTs - meta.entryTs;
    const staleSec = c ? nowTs - c.lastTs : 9999;

    let sellFrac = 0;
    let isStop = false;
    if (flattening) sellFrac = 1;
    else if (c && (c.complete || c.creatorSold)) sellFrac = 1;
    else if (price > 0 && pnl <= P.stopPnl) { sellFrac = 1; isStop = true; }
    else if (price > 0 && pnl >= P.takeAllPnl) sellFrac = 1;
    else if (trailExit(meta, price, pnl, valueSol, h.tokens, h.costSol)) sellFrac = 1;
    else if (holdSec >= P.hardTimeSec) sellFrac = 1;
    else if (holdSec >= P.softTimeSec && pnl < P.softTimeMinPnl) sellFrac = 1;
    else if (staleSec > 300 && holdSec > 300) sellFrac = 1; // dead coin: try to exit
    else if (c && holdSec > 60 && pnl < 0.2) {
      const w = windowStats(c, 60);
      if (w.sellVol > 0.3 && w.sellVol > w.buyVol * 1.5) sellFrac = 1; // flow flipped
    }
    if (sellFrac === 0 && price > 0 && !meta.tookHalf && pnl >= P.takeHalfPnl) sellFrac = 0.5;
    if (sellFrac <= 0) continue;

    const tokens = sellTokens(h.tokens, sellFrac, c, price);
    if (tokens <= 0) continue;
    if (sellFrac === 0.5) meta.tookHalf = true;
    if (isStop) meta.stopExit = true;
    const id = nextClientId();
    orders.push({ side: "sell", client_id: id, mint, token_amount: String(tokens), max_slippage_bps: P.sellSlippageBps });
    pending.set(id, { mint, side: "sell", ts: nowTs });
    pendingMints.add(mint);
  }

  // --- Entries ---
  if (!entriesOpen || flattening) return orders.slice(0, maxOrdersPerBatch);
  const openCount = held.size + pendingBuys;
  const slotsFree = Math.min(maxPositionsCap, P.maxPositions) - openCount;
  if (slotsFree <= 0) return orders.slice(0, maxOrdersPerBatch);

  const th = thresholds(urgencyLevel(elapsed));
  interface Cand { c: Coin; score: number; sizeSol: number }
  const cands: Cand[] = [];
  for (const c of coins.values()) {
    if (held.has(c.mint) || pendingMints.has(c.mint)) continue;
    if (c.complete || c.creatorSold || c.blacklisted) continue;
    if (c.entries >= P.maxEntriesPerMint) continue;
    if (nowTs < c.cooldownUntil) continue;
    if (c.price <= 0 || nowTs - c.lastTs > 15) continue;
    if (c.realSol < th.minReal || c.realSol > th.maxReal) continue;
    const ageBase = c.createdTs > 0 ? c.createdTs : c.firstTs;
    const age = nowTs - ageBase;
    if (age < 15 || age > th.maxAge) continue;
    const w = windowStats(c, 75);
    if (w.buyVol < th.buyVol || w.buys < th.buys || w.uniqBuyers < th.uniq) continue;
    if (w.buyVol / (w.sellVol + 0.05) < th.ratio) continue;
    if (w.maxBuy > 0.65 * w.buyVol) continue; // one-wallet pump: skip
    const p60 = priceAgo(c, 60);
    const mom = p60 > 0 ? c.price / p60 - 1 : c.firstPrice > 0 ? c.price / c.firstPrice - 1 : 0;
    if (mom < th.mom || mom > 1.2) continue; // rising, not parabolic in a minute
    if (c.createdTs > 0 && c.firstPrice > 0 && c.price / c.firstPrice > 5) continue; // already ran 5x
    const peak = recentPeak(c, 120);
    if (peak > 0 && c.price < peak * 0.94) continue; // already rolling over
    const sizeSol = Math.min(P.baseSizeSol * sizeScale, P.reserveFrac * c.realSol, P.maxCashFracPerBuy * cashSol);
    if (sizeSol < P.minSizeSol) continue;
    const score = Math.log(1 + w.buyVol) + 0.8 * Math.min(mom, 0.8) +
      0.15 * Math.min(w.uniqBuyers, 20) + 0.3 * Math.min(w.buyVol / (w.sellVol + 0.05), 5) / 5;
    cands.push({ c, score, sizeSol });
  }
  cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let buys = 0;
  for (const cand of cands) {
    if (buys >= Math.min(P.maxBuysPerBatch, slotsFree)) break;
    if (orders.length >= maxOrdersPerBatch) break;
    const lamports = Math.floor(cand.sizeSol * LAMPORTS);
    if (lamports <= 0) continue;
    const id = nextClientId();
    orders.push({ side: "buy", client_id: id, mint: cand.c.mint, quote_lamports: String(lamports), max_slippage_bps: P.buySlippageBps });
    pending.set(id, { mint: cand.c.mint, side: "buy", ts: nowTs });
    cand.c.entries++;
    buys++;
  }
  return orders.slice(0, maxOrdersPerBatch);
}

function prune(): void {
  for (const [mint, c] of coins) {
    if (nowTs - c.lastTs > 1800 && !posMeta.has(mint)) coins.delete(mint);
  }
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: AnyObj;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "hello") {
    if (msg.capital) capitalSol = num(msg.capital.lamports) / LAMPORTS || capitalSol;
    if (msg.caps) {
      maxPositionsCap = num(msg.caps.max_open_positions) || maxPositionsCap;
      maxOrdersPerBatch = num(msg.caps.max_orders_per_batch) || maxOrdersPerBatch;
    }
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
  if (msg.type === "batch") {
    batchCount++;
    let orders: AnyObj[] = [];
    try {
      orders = decideOrders(msg);
      if (batchCount % 500 === 0) prune();
    } catch {
      orders = []; // never crash: an empty reply keeps the run alive
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: num(msg.seq), orders }) + "\n");
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) handleLine(buffer);
});
