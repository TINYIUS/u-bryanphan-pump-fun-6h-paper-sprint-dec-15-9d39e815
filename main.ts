// Paper-trading bot for the Pump.fun six-hour replay sprint.
//
// Wire format is one JSON object per line in both directions. The harness
// greets us with a "hello", streams "batch" frames carrying events, marks,
// fills and the account snapshot, and ends with "done". Every batch gets
// exactly one reply line echoing its seq, holding buy orders priced in
// quote_lamports and sell orders sized in token_amount. Nothing here reads
// a clock or a random source, so a replay always produces the same orders;
// equal scores fall back to mint ordering.
//
// The trading idea is short-horizon momentum with tight risk controls:
// join a bonding-curve coin only while many different wallets are buying,
// buy flow clearly outweighs sell flow, the quote is climbing without
// having gone vertical, and the real SOL reserve is deep enough that our
// ticket stays a small fraction of it. Positions leave on a hard stop, a
// partial profit take, a trailing stop after a strong run, fading flow, a
// time limit, creator selling, curve completion, or the final flatten.
// Late in the window the entry gates loosen if the distinct-coin
// guardrail still needs round trips.

type Json = Record<string, any>;

const LAMPORTS_PER_SOL = 1_000_000_000;
const SESSION_SECONDS = 6 * 60 * 60;

// Risk and sizing knobs. Sizes stay small against both the bankroll and
// the coin's real reserve; the harness itself caps an order at one percent
// of that reserve, and we aim a little under the cap.
const CFG = {
  positionLimit: 5,
  ticketSol: 0.25,
  reserveShare: 0.0085,
  smallestTicketSol: 0.021,
  cashShareCap: 0.2,
  buySlippage: 500,
  sellSlippage: 800,
  stopLoss: -0.16,
  halfProfit: 0.55,
  fullProfit: 1.6,
  trailArm: 0.35,
  trailGiveBack: 0.26,
  softHoldSeconds: 720,
  softHoldFloor: 0.08,
  maxHoldSeconds: 1500,
  reentryWaitSeconds: 600,
  entriesPerMint: 2,
  quietTailSeconds: 1200,
  flattenTailSeconds: 240,
  buysPerBatch: 2,
};

interface FlowTick {
  at: number;
  sol: number;
  isBuy: boolean;
  wallet: string;
}

interface QuoteTick {
  at: number;
  quote: number;
}

interface Market {
  mint: string;
  bornAt: number;
  seenAt: number;
  openingQuote: number;
  touchedAt: number;
  quote: number;
  reserveSol: number;
  creator: string;
  creatorDumped: boolean;
  finished: boolean;
  flow: FlowTick[];
  quotes: QuoteTick[];
  attempts: number;
  coolingUntil: number;
  banned: boolean;
}

interface HoldingNote {
  openedAt: number;
  highestQuote: number;
  bankedHalf: boolean;
  stoppedOut: boolean;
}

interface WaitingOrder {
  mint: string;
  side: string;
  sentAt: number;
}

const markets = new Map<string, Market>();
const holdingNotes = new Map<string, HoldingNote>();
const waiting = new Map<string, WaitingOrder>();
const boughtMints = new Set<string>();

let orderSerial = 0;
let firstEventAt = 0;
let firstSlot = 0;
let clock = 0;
let batchesSeen = 0;
let bankrollSol = 10;
let positionCap = CFG.positionLimit;
let orderCap = 16;

function asNumber(value: any): number {
  const parsed =
    typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function marketFor(mint: string, at: number): Market {
  const known = markets.get(mint);
  if (known) return known;
  const fresh: Market = {
    mint,
    bornAt: 0,
    seenAt: at,
    openingQuote: 0,
    touchedAt: at,
    quote: 0,
    reserveSol: 0,
    creator: "",
    creatorDumped: false,
    finished: false,
    flow: [],
    quotes: [],
    attempts: 0,
    coolingUntil: 0,
    banned: false,
  };
  markets.set(mint, fresh);
  return fresh;
}

function recordQuote(market: Market, at: number, quote: number, reserveSol: number): void {
  if (quote > 0) {
    market.quote = quote;
    if (market.openingQuote <= 0) market.openingQuote = quote;
    const previous = market.quotes[market.quotes.length - 1];
    if (!previous || at - previous.at >= 2 || quote !== previous.quote) {
      market.quotes.push({ at, quote });
      if (market.quotes.length > 240) {
        market.quotes.splice(0, market.quotes.length - 240);
      }
    }
  }
  if (reserveSol >= 0) market.reserveSol = reserveSol;
  if (at > market.touchedAt) market.touchedAt = at;
}

function ingestEvent(event: Json): void {
  const mint = typeof event.mint === "string" ? event.mint : "";
  if (!mint) return;
  const at = asNumber(event.timestamp) || asNumber(event.block_time) || clock;
  if (at > 0 && (firstEventAt === 0 || at < firstEventAt)) firstEventAt = at;
  if (at > clock) clock = at;
  const market = marketFor(mint, at || clock);

  if (event.event === "CreateEvent") {
    market.bornAt = at;
    if (typeof event.creator === "string") market.creator = event.creator;
    const tokenReserve = asNumber(event.virtual_token_reserves);
    const solReserve = asNumber(event.virtual_sol_reserves);
    if (tokenReserve > 0 && solReserve > 0) {
      recordQuote(market, at, solReserve / tokenReserve, 0);
    }
    return;
  }

  if (event.event === "CompleteEvent") {
    market.finished = true;
    market.touchedAt = Math.max(market.touchedAt, at);
    return;
  }

  if (event.event !== "TradeEvent") return;
  const tokenReserve = asNumber(event.virtual_token_reserves);
  const solReserve = asNumber(event.virtual_sol_reserves);
  const reserveSol = asNumber(event.real_sol_reserves) / LAMPORTS_PER_SOL;
  if (tokenReserve > 0 && solReserve > 0) {
    recordQuote(market, at, solReserve / tokenReserve, reserveSol);
  } else if (reserveSol >= 0) {
    market.reserveSol = reserveSol;
  }
  if (typeof event.creator === "string" && event.creator) {
    market.creator = event.creator;
  }
  const isBuy = event.is_buy === true;
  if (!isBuy && market.creator && event.user === market.creator) {
    market.creatorDumped = true;
  }
  market.flow.push({
    at,
    sol: asNumber(event.sol_amount) / LAMPORTS_PER_SOL,
    isBuy,
    wallet: String(event.user || ""),
  });
  while (market.flow.length > 0 && at - market.flow[0].at > 180) {
    market.flow.shift();
  }
  if (market.flow.length > 600) {
    market.flow.splice(0, market.flow.length - 600);
  }
  if (at > market.touchedAt) market.touchedAt = at;
}

interface FlowSummary {
  boughtSol: number;
  soldSol: number;
  buyCount: number;
  sellCount: number;
  biggestBuy: number;
  distinctBuyers: number;
}

function summariseFlow(market: Market, spanSeconds: number): FlowSummary {
  const summary: FlowSummary = {
    boughtSol: 0,
    soldSol: 0,
    buyCount: 0,
    sellCount: 0,
    biggestBuy: 0,
    distinctBuyers: 0,
  };
  const wallets = new Set<string>();
  for (const tick of market.flow) {
    if (clock - tick.at > spanSeconds) continue;
    if (tick.isBuy) {
      summary.boughtSol += tick.sol;
      summary.buyCount += 1;
      summary.biggestBuy = Math.max(summary.biggestBuy, tick.sol);
      if (tick.wallet) wallets.add(tick.wallet);
    } else {
      summary.soldSol += tick.sol;
      summary.sellCount += 1;
    }
  }
  summary.distinctBuyers = wallets.size;
  return summary;
}

function quoteSecondsAgo(market: Market, seconds: number): number {
  const cutoff = clock - seconds;
  let found = 0;
  for (const tick of market.quotes) {
    if (tick.at > cutoff) break;
    found = tick.quote;
  }
  return found;
}

function highestQuoteWithin(market: Market, spanSeconds: number): number {
  let highest = 0;
  for (const tick of market.quotes) {
    if (clock - tick.at <= spanSeconds) highest = Math.max(highest, tick.quote);
  }
  return highest;
}

function secondsIntoSession(slot: number): number {
  let elapsed = 0;
  if (firstEventAt > 0 && clock > firstEventAt) elapsed = clock - firstEventAt;
  if (firstSlot > 0 && slot > firstSlot) {
    elapsed = Math.max(elapsed, (slot - firstSlot) * 0.4);
  }
  return elapsed;
}

// Entry gates per urgency tier. Higher tiers only unlock late in the
// session, and only while distinct-coin round trips are still owed.
function gatesForTier(tier: number) {
  switch (tier) {
    case 0:
      return { reserveFloor: 4, reserveCeiling: 65, boughtSol: 0.8, flowRatio: 2.0, buyCount: 6, buyers: 4, momentum: 0.06, oldestAge: 1200 };
    case 1:
      return { reserveFloor: 3, reserveCeiling: 70, boughtSol: 0.7, flowRatio: 1.7, buyCount: 5, buyers: 4, momentum: 0.04, oldestAge: 1800 };
    case 2:
      return { reserveFloor: 2.5, reserveCeiling: 75, boughtSol: 0.4, flowRatio: 1.4, buyCount: 4, buyers: 3, momentum: 0.0, oldestAge: 2700 };
    default:
      return { reserveFloor: 2, reserveCeiling: 80, boughtSol: 0.25, flowRatio: 1.1, buyCount: 3, buyers: 2, momentum: -0.05, oldestAge: 3600 };
  }
}

function urgencyTier(elapsed: number): number {
  const distinct = boughtMints.size;
  if (distinct >= 22) return 0;
  const progress = elapsed / SESSION_SECONDS;
  if (progress > 0.9 && distinct < 20) return 3;
  if (progress > 0.75 && distinct < 20) return 2;
  if (progress > 0.5 && distinct < 12) return 1;
  return 0;
}

function issueOrderId(): string {
  orderSerial += 1;
  return "o" + orderSerial;
}

// The trailing stop needs three things at once: the holding was once up
// by at least the arming gain at its best quote, it is still at or above
// water now, and the quote has since given back the configured share of
// that peak. Gains are measured against cost, fees already included.
function trailingStopHit(
  note: HoldingNote,
  quote: number,
  pnl: number,
  valueSol: number,
  tokens: number,
  costSol: number,
): boolean {
  if (quote <= 0 || note.highestQuote <= 0 || pnl < 0) return false;
  const cost = Math.max(costSol, 1e-9);
  if (valueSol / cost - 1 < 0) return false;
  if (quote > note.highestQuote * (1 - CFG.trailGiveBack)) return false;
  const peakValueSol = (note.highestQuote * tokens) / LAMPORTS_PER_SOL;
  return peakValueSol / cost - 1 >= CFG.trailArm;
}

// How many tokens a sell order may carry: the requested slice of the
// holding, trimmed so its value stays under our share of the real
// reserve. A trimmed exit simply continues on later batches while its
// trigger keeps firing.
function sellableTokens(
  tokens: number,
  fraction: number,
  market: Market | undefined,
  quote: number,
): number {
  let amount = Math.floor(tokens * fraction);
  if (market && market.reserveSol > 0 && quote > 0) {
    const reserveCap = Math.floor(
      (CFG.reserveShare * market.reserveSol * LAMPORTS_PER_SOL) / quote,
    );
    if (reserveCap > 0 && amount > reserveCap) amount = reserveCap;
  }
  return amount;
}

function buildOrders(batch: Json): Json[] {
  const slot = asNumber(batch.slot);
  if (firstSlot === 0 && slot > 0) firstSlot = slot;
  const orders: Json[] = [];

  if (Array.isArray(batch.events)) {
    for (const event of batch.events) {
      if (event && typeof event === "object") ingestEvent(event);
    }
  }

  if (Array.isArray(batch.marks)) {
    for (const mark of batch.marks) {
      if (!mark || typeof mark.mint !== "string") continue;
      const market = marketFor(mark.mint, clock);
      const tokenReserve = asNumber(mark.virtual_token_reserves);
      const quoteReserve = asNumber(mark.virtual_quote_reserves);
      const reserveSol = asNumber(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
      if (tokenReserve > 0 && quoteReserve > 0) {
        recordQuote(market, clock, quoteReserve / tokenReserve, reserveSol);
      }
    }
  }

  if (Array.isArray(batch.fills)) {
    for (const fill of batch.fills) {
      if (!fill || typeof fill.client_id !== "string") continue;
      waiting.delete(fill.client_id);
      if (fill.status !== "filled") continue;
      const market = markets.get(fill.mint);
      if (fill.side === "buy") {
        boughtMints.add(fill.mint);
        if (!holdingNotes.has(fill.mint)) {
          holdingNotes.set(fill.mint, {
            openedAt: clock,
            highestQuote: market ? market.quote : 0,
            bankedHalf: false,
            stoppedOut: false,
          });
        }
      } else if (fill.side === "sell" && market) {
        market.coolingUntil = clock + CFG.reentryWaitSeconds;
        const note = holdingNotes.get(fill.mint);
        if (note && note.stoppedOut) market.banned = true;
      }
    }
  }

  // Orders that never filled within a couple of minutes stop blocking
  // their mint; fills normally land within a few slots.
  for (const [id, order] of waiting) {
    if (clock - order.sentAt > 120) waiting.delete(id);
  }
  const busyMints = new Set<string>();
  let waitingBuys = 0;
  for (const order of waiting.values()) {
    busyMints.add(order.mint);
    if (order.side === "buy") waitingBuys += 1;
  }

  const account =
    batch.account && typeof batch.account === "object" ? batch.account : {};
  const cashSol = asNumber(account.cash_lamports) / LAMPORTS_PER_SOL;
  const rawPositions: Json[] = Array.isArray(account.positions)
    ? account.positions
    : [];
  const holdings = new Map<string, { tokens: number; costSol: number }>();
  for (const position of rawPositions) {
    if (!position || typeof position.mint !== "string") continue;
    const tokens = asNumber(position.token_amount);
    if (tokens > 0) {
      holdings.set(position.mint, {
        tokens,
        costSol: asNumber(position.cost_lamports) / LAMPORTS_PER_SOL,
      });
    }
  }
  for (const mint of [...holdingNotes.keys()]) {
    if (!holdings.has(mint) && !busyMints.has(mint)) holdingNotes.delete(mint);
  }

  const elapsed = secondsIntoSession(slot);
  const flattening = elapsed > SESSION_SECONDS - CFG.flattenTailSeconds;
  const entriesAllowed = elapsed < SESSION_SECONDS - CFG.quietTailSeconds;

  // Mark-to-market equity throttles ticket size after a drawdown.
  let equitySol = cashSol;
  for (const [mint, holding] of holdings) {
    const market = markets.get(mint);
    equitySol +=
      market && market.quote > 0
        ? (holding.tokens * market.quote) / LAMPORTS_PER_SOL
        : holding.costSol;
  }
  const ticketScale = equitySol < bankrollSol * 0.92 ? 0.6 : 1;

  // Exits are decided before any new entry is considered, in mint order
  // so the outcome never depends on map iteration luck.
  for (const mint of [...holdings.keys()].sort()) {
    if (orders.length >= orderCap) break;
    if (busyMints.has(mint)) continue;
    const holding = holdings.get(mint)!;
    const market = markets.get(mint);
    let note = holdingNotes.get(mint);
    if (!note) {
      note = {
        openedAt: clock,
        highestQuote: market ? market.quote : 0,
        bankedHalf: false,
        stoppedOut: false,
      };
      holdingNotes.set(mint, note);
    }
    const quote = market ? market.quote : 0;
    if (quote > note.highestQuote) note.highestQuote = quote;
    const valueSol =
      quote > 0 ? (holding.tokens * quote) / LAMPORTS_PER_SOL : holding.costSol;
    const pnl = holding.costSol > 0 ? valueSol / holding.costSol - 1 : 0;
    const heldSeconds = clock - note.openedAt;
    const quietSeconds = market ? clock - market.touchedAt : 9999;

    let fraction = 0;
    let hardStop = false;
    if (flattening) {
      fraction = 1;
    } else if (market && (market.finished || market.creatorDumped)) {
      fraction = 1;
    } else if (quote > 0 && pnl <= CFG.stopLoss) {
      fraction = 1;
      hardStop = true;
    } else if (quote > 0 && pnl >= CFG.fullProfit) {
      fraction = 1;
    } else if (
      trailingStopHit(note, quote, pnl, valueSol, holding.tokens, holding.costSol)
    ) {
      fraction = 1;
    } else if (heldSeconds >= CFG.maxHoldSeconds) {
      fraction = 1;
    } else if (heldSeconds >= CFG.softHoldSeconds && pnl < CFG.softHoldFloor) {
      fraction = 1;
    } else if (quietSeconds > 300 && heldSeconds > 300) {
      fraction = 1;
    } else if (market && heldSeconds > 60 && pnl < 0.2) {
      const flow = summariseFlow(market, 60);
      if (flow.soldSol > 0.3 && flow.soldSol > flow.boughtSol * 1.5) {
        fraction = 1;
      }
    }
    if (fraction === 0 && quote > 0 && !note.bankedHalf && pnl >= CFG.halfProfit) {
      fraction = 0.5;
    }
    if (fraction <= 0) continue;

    const amount = sellableTokens(holding.tokens, fraction, market, quote);
    if (amount <= 0) continue;
    if (fraction === 0.5) note.bankedHalf = true;
    if (hardStop) note.stoppedOut = true;
    const id = issueOrderId();
    orders.push({
      side: "sell",
      client_id: id,
      mint,
      token_amount: String(amount),
      max_slippage_bps: CFG.sellSlippage,
    });
    waiting.set(id, { mint, side: "sell", sentAt: clock });
    busyMints.add(mint);
  }

  // New entries only while the session still has room to work them and a
  // position slot is free, counting buys already waiting on a fill.
  if (!entriesAllowed || flattening) return orders.slice(0, orderCap);
  const slotsFree =
    Math.min(positionCap, CFG.positionLimit) - (holdings.size + waitingBuys);
  if (slotsFree <= 0) return orders.slice(0, orderCap);

  const gates = gatesForTier(urgencyTier(elapsed));
  interface Candidate {
    market: Market;
    score: number;
    ticketSol: number;
  }
  const candidates: Candidate[] = [];

  for (const market of markets.values()) {
    if (holdings.has(market.mint) || busyMints.has(market.mint)) continue;
    if (market.finished || market.creatorDumped || market.banned) continue;
    if (market.attempts >= CFG.entriesPerMint) continue;
    if (clock < market.coolingUntil) continue;
    if (market.quote <= 0 || clock - market.touchedAt > 15) continue;
    if (market.reserveSol < gates.reserveFloor) continue;
    if (market.reserveSol > gates.reserveCeiling) continue;

    const ageFrom = market.bornAt > 0 ? market.bornAt : market.seenAt;
    const age = clock - ageFrom;
    if (age < 15 || age > gates.oldestAge) continue;

    const flow = summariseFlow(market, 75);
    if (flow.boughtSol < gates.boughtSol) continue;
    if (flow.buyCount < gates.buyCount) continue;
    if (flow.distinctBuyers < gates.buyers) continue;
    const flowRatio = flow.boughtSol / (flow.soldSol + 0.05);
    if (flowRatio < gates.flowRatio) continue;
    // A single wallet behind most of the buying is a pump, not demand.
    if (flow.biggestBuy > 0.65 * flow.boughtSol) continue;

    const minuteAgo = quoteSecondsAgo(market, 60);
    const momentum =
      minuteAgo > 0
        ? market.quote / minuteAgo - 1
        : market.openingQuote > 0
          ? market.quote / market.openingQuote - 1
          : 0;
    if (momentum < gates.momentum || momentum > 1.2) continue;
    if (
      market.bornAt > 0 &&
      market.openingQuote > 0 &&
      market.quote / market.openingQuote > 5
    ) {
      continue;
    }
    const recentHigh = highestQuoteWithin(market, 120);
    if (recentHigh > 0 && market.quote < recentHigh * 0.94) continue;

    const ticketSol = Math.min(
      CFG.ticketSol * ticketScale,
      CFG.reserveShare * market.reserveSol,
      CFG.cashShareCap * cashSol,
    );
    if (ticketSol < CFG.smallestTicketSol) continue;

    const score =
      Math.log(1 + flow.boughtSol) +
      0.8 * Math.min(momentum, 0.8) +
      0.15 * Math.min(flow.distinctBuyers, 20) +
      (0.3 * Math.min(flowRatio, 5)) / 5;
    candidates.push({ market, score, ticketSol });
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score || (a.market.mint < b.market.mint ? -1 : 1),
  );

  let placed = 0;
  for (const candidate of candidates) {
    if (placed >= Math.min(CFG.buysPerBatch, slotsFree)) break;
    if (orders.length >= orderCap) break;
    const lamports = Math.floor(candidate.ticketSol * LAMPORTS_PER_SOL);
    if (lamports <= 0) continue;
    const id = issueOrderId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: candidate.market.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: CFG.buySlippage,
    });
    waiting.set(id, { mint: candidate.market.mint, side: "buy", sentAt: clock });
    candidate.market.attempts += 1;
    placed += 1;
  }
  return orders.slice(0, orderCap);
}

// Markets nobody has touched for half an hour and that we do not hold
// are dropped so the scan stays cheap over a six-hour session.
function sweepMarkets(): void {
  for (const [mint, market] of markets) {
    if (clock - market.touchedAt > 1800 && !holdingNotes.has(mint)) {
      markets.delete(mint);
    }
  }
}

function onMessage(line: string): void {
  const text = line.trim();
  if (!text) return;
  let message: Json;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;

  if (message.type === "hello") {
    if (message.capital) {
      bankrollSol =
        asNumber(message.capital.lamports) / LAMPORTS_PER_SOL || bankrollSol;
    }
    if (message.caps) {
      positionCap = asNumber(message.caps.max_open_positions) || positionCap;
      orderCap = asNumber(message.caps.max_orders_per_batch) || orderCap;
    }
    return;
  }

  if (message.type === "done") {
    process.exit(0);
    return;
  }

  if (message.type !== "batch") return;
  batchesSeen += 1;
  let orders: Json[] = [];
  try {
    orders = buildOrders(message);
    if (batchesSeen % 500 === 0) sweepMarkets();
  } catch {
    // A malformed frame must never kill the run; reply empty instead.
    orders = [];
  }
  // The reply always echoes this batch's seq, even when the frame was
  // malformed enough that no orders could be decided.
  const replySeq = asNumber(message.seq);
  const reply = { type: "reply", seq: replySeq, orders };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

let pendingText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  pendingText += chunk;
  let newlineAt = pendingText.indexOf("\n");
  while (newlineAt >= 0) {
    const line = pendingText.slice(0, newlineAt);
    pendingText = pendingText.slice(newlineAt + 1);
    onMessage(line);
    newlineAt = pendingText.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (pendingText.trim()) onMessage(pendingText);
});
