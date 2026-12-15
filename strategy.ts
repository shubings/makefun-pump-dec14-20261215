// Deterministic pump.fun paper-trading strategy for make.fun's pumpfun-replay
// template (agent-fun/replay/v2, 10 SOL paper capital, ranked by net PnL).
//
// Idea: never chase a curve that has already run. A main entry needs real
// reserves deep enough to size a ticket inside the 1%-of-real-reserve order
// cap, a window of rising price that is strong but not vertical, net inflow
// with buys dominating sells, and a growing crowd of distinct buyers.
// Deep-drawdown reclaims (price well under its peak but turning up on strong
// flow) and creator re-buys score a bonus. Tickets pyramid into strength.
// Exits: stop, take-profit, trailing stop, flow fade, stale tape, time stop.
// Paced small probes on fresh liquid coins keep the 20-distinct-mint
// round-trip guardrail satisfied. No clock, no randomness: the same tape
// always produces the same orders. Paper money only.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Dec 14 parameters: 260-slot window, 0.25 SOL base ticket, 12% stop.
const P = {
  window: 260,
  momMin: 0.03,
  momMax: 0.6,
  minReal: 5,
  minNet: 0.5,
  flowRatio: 1.8,
  ticket: 0.25,
  ticketMax: 0.6,
  maxPosition: 1.2,
  addRet: 0.06,
  stop: 0.12,
  take: 0.45,
  trailArm: 0.18,
  trail: 0.1,
  timeStop: 6000,
  cooldown: 800,
  probeSol: 0.012,
  probeGap: 60,
  probeHold: 150,
  probeTarget: 24,
};

const SOL = 1e9;

interface Snap {
  slot: number;
  p: number;
  buy: number;
  sell: number;
  buyers: number;
}

interface Coin {
  created: number;
  creator: string;
  firstP: number;
  peakP: number;
  lastP: number;
  lastTrade: number;
  trades: number;
  buy: number;
  sell: number;
  buyers: Set<string>;
  creatorRebuy: number;
  snaps: Snap[];
}

interface Pos {
  entrySlot: number;
  peakRet: number;
  adds: number;
  lastAdd: number;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Pos>();
const traded = new Set<string>();
const roundTrips = new Set<string>();
const boughtLamports = new Map<string, bigint>();
const cooldownUntil = new Map<string, number>();
const probeIntent = new Set<string>();
let lastProbeSlot = -100000;
let batchCount = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** Latest snapshot at or before `slot`, or undefined when the tape is younger. */
function snapAt(coin: Coin, slot: number): Snap | undefined {
  for (let i = coin.snaps.length - 1; i >= 0; i--) {
    if (coin.snaps[i].slot <= slot) return coin.snaps[i];
  }
  return undefined;
}

function trackEvents(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          created: e.slot,
          creator: e.creator,
          firstP: 0,
          peakP: 0,
          lastP: 0,
          lastTrade: e.slot,
          trades: 0,
          buy: 0,
          sell: 0,
          buyers: new Set(),
          creatorRebuy: -1,
          snaps: [],
        });
      }
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          created: e.slot,
          creator: e.creator,
          firstP: 0,
          peakP: 0,
          lastP: 0,
          lastTrade: e.slot,
          trades: 0,
          buy: 0,
          sell: 0,
          buyers: new Set(),
          creatorRebuy: -1,
          snaps: [],
        };
        coins.set(e.mint, coin);
      }
      const p = priceOf(state, e.mint);
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      coin.trades += 1;
      coin.lastTrade = e.slot;
      if (p > 0) {
        if (coin.firstP === 0) coin.firstP = p;
        coin.lastP = p;
        if (p > coin.peakP) coin.peakP = p;
      }
      if (e.is_buy) {
        coin.buy += amt;
        if (coin.buyers.size < 300) coin.buyers.add(e.user);
        if (e.user === coin.creator && e.slot > coin.created + 20) {
          coin.creatorRebuy = e.slot;
        }
      } else {
        coin.sell += amt;
      }
      const last = coin.snaps[coin.snaps.length - 1];
      if (p > 0 && (!last || e.slot - last.slot >= 10)) {
        coin.snaps.push({
          slot: e.slot,
          p,
          buy: coin.buy,
          sell: coin.sell,
          buyers: coin.buyers.size,
        });
        if (coin.snaps.length > 160) coin.snaps.shift();
      }
    }
  }
}

function trackFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      traded.add(f.mint);
      boughtLamports.set(
        f.mint,
        (boughtLamports.get(f.mint) ?? 0n) + BigInt(f.quote_lamports),
      );
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          entrySlot: batch.slot,
          peakRet: 0,
          adds: 0,
          lastAdd: batch.slot,
          probe: probeIntent.has(f.mint),
        });
      }
    } else {
      if ((boughtLamports.get(f.mint) ?? 0n) >= 10_000_000n) {
        roundTrips.add(f.mint);
      }
      if (!state.positions.has(f.mint)) {
        // A probe exit must not block a later main entry on the same coin.
        const wasProbe = held.get(f.mint)?.probe ?? probeIntent.has(f.mint);
        held.delete(f.mint);
        probeIntent.delete(f.mint);
        cooldownUntil.set(f.mint, batch.slot + (wasProbe ? 0 : P.cooldown));
      }
    }
  }
  // Drop bookkeeping for positions the harness closed (completion/flatten).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) {
      const pendingBuy = [...state.pending.values()].some(
        (o) => o.order.side === 'buy' && o.order.mint === mint,
      );
      if (!pendingBuy) held.delete(mint);
    }
  }
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
}

function scoreCandidate(
  state: BotState,
  mint: string,
  slot: number,
): Candidate | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete) return null;
  if (held.has(mint) || state.positions.has(mint)) return null;
  if ((cooldownUntil.get(mint) ?? 0) > slot) return null;
  const real = realSol(state, mint);
  if (real < P.minReal || real > 78) return null;
  const age = slot - coin.created;
  if (age < 40 || age > 30000) return null;
  const p = priceOf(state, mint);
  if (p <= 0 || coin.peakP <= 0) return null;
  // Not falling away from the peak: entries ride strength, not knives.
  if (p < coin.peakP * 0.9) return null;
  const ref = snapAt(coin, slot - P.window);
  if (!ref || ref.p <= 0) return null;
  const mom = p / ref.p - 1;
  if (mom < P.momMin || mom > P.momMax) return null;
  const buyW = coin.buy - ref.buy;
  const sellW = coin.sell - ref.sell;
  const net = buyW - sellW;
  if (net < P.minNet || buyW < P.flowRatio * Math.max(sellW, 0.01)) return null;
  const buyerGrowth = coin.buyers.size - ref.buyers;
  if (coin.buyers.size < 12 || buyerGrowth < 4) return null;

  let score =
    mom * 3 +
    Math.min(net, 6) * 0.35 +
    Math.min(buyerGrowth, 40) * 0.03 +
    Math.min(real, 40) * 0.01;
  // Deep-drawdown reclaim: well under the peak, turning up on strong flow.
  if (p < coin.peakP * 0.62 && mom > P.momMin * 1.5) score += 0.5;
  // Creator buying back in after launch is a real signal on this tape.
  if (coin.creatorRebuy > 0 && slot - coin.creatorRebuy < 3000) score += 0.4;
  // Quiet accumulation: many buyers, price barely moved over the window.
  if (buyerGrowth >= 15 && mom < 0.12) score += 0.3;

  const ticketSol = Math.min(
    P.ticketMax,
    P.ticket * (0.7 + Math.min(score, 2.5) * 0.35),
  );
  return { mint, score, ticketSol };
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  batchCount += 1;
  trackFills(state, batch);
  trackEvents(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const maxOrders = Math.min(state.hello.caps.max_orders_per_batch, 8);

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const o of state.pending.values()) {
    if (o.order.side === 'sell') pendingSell.add(o.order.mint);
    else pendingBuy.add(o.order.mint);
  }
  let committed = state.committedPositionCount();
  const maxOpen = state.hello.caps.max_open_positions;

  const sendBuy = (mint: string, sol: number, slip: number): boolean => {
    if (orders.length >= maxOrders) return false;
    const cap = state.maxBuyLamports(mint);
    let amount = BigInt(Math.floor(sol * SOL));
    if (amount > cap) amount = cap;
    if (amount < 10_000_000n) return false; // below the round-trip floor
    if (free < amount + tx) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: slip,
    });
    free -= amount + tx;
    return true;
  };

  const sendSell = (mint: string, slip: number): boolean => {
    if (orders.length >= maxOrders || pendingSell.has(mint)) return false;
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount <= 0n) return false;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: slip,
    });
    pendingSell.add(mint);
    return true;
  };

  // ---- exits and pyramiding on held positions (oldest first) ----
  for (const [mint, pos] of held) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve || curve.complete) continue;
    const p = priceOf(state, mint);
    if (p <= 0 || holding.cost_lamports <= 0n) continue;
    const value = Number(holding.token_amount) * p;
    const ret = value / Number(holding.cost_lamports) - 1;
    if (ret > pos.peakRet) pos.peakRet = ret;
    const ageIn = slot - pos.entrySlot;
    const coin = coins.get(mint);

    if (pos.probe) {
      if (ageIn >= P.probeHold || ret >= 0.08 || ret <= -0.08) {
        sendSell(mint, 900);
      }
      continue;
    }
    if (ret <= -P.stop) {
      sendSell(mint, 1000);
      continue;
    }
    if (ret >= P.take) {
      sendSell(mint, 700);
      continue;
    }
    if (pos.peakRet >= P.trailArm && ret <= pos.peakRet - P.trail) {
      sendSell(mint, 800);
      continue;
    }
    // Flow fade: sellers took over the window while we are still green.
    if (coin && ret > 0) {
      const ref = snapAt(coin, slot - P.window);
      if (ref) {
        const buyW = coin.buy - ref.buy;
        const sellW = coin.sell - ref.sell;
        if (sellW > 1.6 * Math.max(buyW, 0.01) && sellW > 0.4) {
          sendSell(mint, 800);
          continue;
        }
      }
    }
    if (coin && slot - coin.lastTrade > 1800 && ret < 0.02) {
      sendSell(mint, 900); // stale tape: free the slot
      continue;
    }
    if ((ageIn > P.timeStop && ret < 0.05) || ageIn > P.timeStop * 2) {
      sendSell(mint, 800);
      continue;
    }
    // Pyramid into strength, inside the per-batch size cap, up to a ceiling.
    const costSol = Number(holding.cost_lamports) / SOL;
    if (
      ret >= P.addRet &&
      ageIn >= 100 &&
      slot - pos.lastAdd >= 150 &&
      costSol < P.maxPosition &&
      !pendingBuy.has(mint) &&
      realSol(state, mint) >= P.minReal
    ) {
      const add = Math.min(P.ticket, P.maxPosition - costSol);
      if (sendBuy(mint, add, 200)) {
        pos.adds += 1;
        pos.lastAdd = slot;
      }
    }
  }

  // ---- main entries from this batch's tape, best score first ----
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    const c = scoreCandidate(state, e.mint, slot);
    if (c) candidates.push(c);
  }
  candidates.sort(
    (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1),
  );
  for (const c of candidates) {
    if (committed >= maxOpen) break;
    if (pendingBuy.has(c.mint)) continue;
    // Keep a cash reserve so exits and probes are never starved.
    if (free < BigInt(Math.floor(0.6 * SOL))) break;
    if (sendBuy(c.mint, c.ticketSol, 150)) {
      committed += 1;
      pendingBuy.add(c.mint);
    }
  }

  // ---- paced probes for the 20-distinct-mint round-trip guardrail ----
  const activeProbes = [...held.values()].filter((p) => p.probe).length;
  const distinctDone = roundTrips.size;
  const urgent = slot > 30000 && distinctDone < 20;
  const probeGap = urgent ? 20 : P.probeGap;
  if (
    distinctDone + activeProbes < P.probeTarget &&
    slot - lastProbeSlot >= probeGap &&
    committed < (urgent ? maxOpen : maxOpen - 1)
  ) {
    let best: string | null = null;
    let bestReal = 0;
    for (const mint of seen) {
      if (traded.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (slot - coin.created < 30 || coin.trades < 8) continue;
      const real = realSol(state, mint);
      // Cap must clear the probe with headroom; prefer the deepest tape.
      if (real < P.probeSol * 130 || real > 70) continue;
      if (real > bestReal) {
        bestReal = real;
        best = mint;
      }
    }
    if (best && sendBuy(best, P.probeSol, 600)) {
      probeIntent.add(best);
      lastProbeSlot = slot;
      committed += 1;
    }
  }

  // ---- prune dead coins so a 6-hour tape stays light ----
  if (batchCount % 1000 === 0) {
    for (const [mint, coin] of coins) {
      if (!held.has(mint) && slot - coin.lastTrade > 8000) coins.delete(mint);
    }
  }

  return orders;
}

