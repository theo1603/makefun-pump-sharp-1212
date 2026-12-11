// Pump.fun 6h paper sprint bot: buy the washout, trail the bounce.
//
// Local grading shaped this. Chasing momentum (buying after a crowd had
// already pushed price up 12-150%) lost money steadily: that entry is exit
// liquidity for the pump. What worked was the opposite side of the same
// coin lifecycle: wait until price has fallen 20-70% from its peak (the
// first pump is over, sellers had their turn), then buy only if buyers are
// demonstrably returning -- a crowd of distinct buyers over the coin's
// life, recent net buy flow dominating sells, price already bouncing
// versus ~15 trades back, and no single large dump in the recent window.
// A washed-out coin has room to bounce several times the ~250 bps
// round-trip fee; a coin at its peak mostly has room to fall.
//
// Sizing follows the 1%-of-real-reserve order cap (90% of it, capped at
// 0.5 SOL, reserve kept between 3 and 60 SOL so tickets are meaningful but
// clear of graduation). Each coin is bought at most once. Exits are
// mechanical and judged on what a full sell would actually return from
// the constant-product curve after fees, not the spot price: a hard stop
// at -12%, a trailing stop (armed at +12%, sells 15% below the best
// estimated value -- a fixed take-profit kept cutting the bounces that
// pay for everything), a flow-flip exit when sellers retake control, and
// time/inactivity stops so the five position slots keep recycling. A pace
// check relaxes the entry bar if distinct coins bought fall behind what a
// 6-hour window needs for the 20-coin round-trip guardrail.
//
// Deterministic: no clock, no randomness, no network; decisions depend
// only on batch contents, and ties break on the mint address.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry bar (tier 1). Tier 2 is the relaxed pace-fallback bar.
const MIN_RESERVE_SOL = 3; // order cap = 1% of reserve, so >= 0.025 SOL tickets
const MAX_RESERVE_SOL = 60; // stay clear of graduation (~85 SOL real)
const MAX_TICKET_SOL = 0.5;
const MIN_TICKET_SOL = 0.02;

interface TradeRec {
  slot: number;
  price: number; // virtual quote per virtual token, ratio only
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  trades: TradeRec[];
  buyers: Set<string>;
  lastSlot: number;
  createdSlot: number | null;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best estimated sell value / cost seen
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const cooldownUntil = new Map<string, number>();
let firstSlot = -1;
let distinctBought = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { trades: [], buyers: new Set(), lastSlot: -1, createdSlot: null };
    coins.set(mint, c);
  }
  return c;
}

// Estimated SOL a full sell returns right now: constant-product output,
// less the ~125 bps curve fee and one transaction fee.
function estSellSol(vQuote: bigint, vToken: bigint, tokens: bigint, txFee: bigint): number {
  if (vToken <= 0n || tokens <= 0n) return 0;
  const out = Number((vQuote * tokens) / (vToken + tokens)) / SOL;
  return out * 0.9875 - Number(txFee) / SOL;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Record fills: a filled buy starts the holding clock and counts toward
    // the distinct-coin guardrail; a filled sell clears the holding.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (!everBought.has(f.mint)) {
          everBought.add(f.mint);
          distinctBought++;
        }
        if (!held.has(f.mint)) held.set(f.mint, { entrySlot: batch.slot, peakRatio: 1 });
      } else {
        held.delete(f.mint);
      }
    }

    // Fold this batch's trades into per-coin history; collect touched mints.
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinOf(e.mint).createdSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const c = coinOf(e.mint);
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      c.trades.push({ slot: e.slot, price, sol: Number(e.quote_amount) / SOL, buy: e.is_buy, user: e.user });
      if (c.trades.length > 240) c.trades.splice(0, c.trades.length - 240);
      if (e.is_buy) c.buyers.add(e.user);
      c.lastSlot = e.slot;
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }

    // ---- exits -------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1 };
      held.set(mint, meta);
      const cost = Number(pos.cost_lamports) / SOL;
      const est = curve
        ? estSellSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount, txFee)
        : 0;
      const ratio = cost > 0 ? est / cost : 0;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const age = batch.slot - meta.entrySlot;
      const c = coins.get(mint);
      const idle = c ? batch.slot - c.lastSlot : 0;

      // Recent flow on this coin (last ~800 slots).
      let buySol = 0;
      let sellSol = 0;
      if (c) {
        for (let i = c.trades.length - 1; i >= 0; i--) {
          const t = c.trades[i];
          if (batch.slot - t.slot > 800) break;
          if (t.buy) buySol += t.sol;
          else sellSol += t.sol;
        }
      }

      const hardStop = ratio <= 0.88 && age >= 20;
      const trailing = meta.peakRatio >= 1.12 && ratio <= meta.peakRatio * 0.85;
      const flowFlip = age >= 300 && sellSol > 2 * buySol && sellSol > 0.5 && ratio < 1.1;
      const stale = age >= 6000 && ratio < 1.05;
      const tooOld = age >= 15000;
      const inactive = idle >= 2500 && age >= 500;
      if (hardStop || trailing || flowFlip || stale || tooOld || inactive) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        pendingMints.add(mint);
      }
    }

    // ---- entries -----------------------------------------------------------
    // Pace fallback: a 6h window is ~54k slots; 20 distinct coins by then
    // means roughly one new coin per 2.4k slots. Behind pace -> tier 2 bar.
    const paceNeed = Math.min(20, Math.floor(elapsed / 2400));
    const relaxed = distinctBought < paceNeed;
    const minTrades = relaxed ? 20 : 40;
    const minBuyers = relaxed ? 8 : 15;
    const flowRatio = relaxed ? 1.2 : 1.5;
    const minNetFlow = relaxed ? 0.1 : 0.2;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided above do not free a slot until they fill; keep it simple
    // and only buy into genuinely free slots.
    let freeCash = state.freeCashLamports();
    for (const o of orders) freeCash -= txFee;

    interface Cand {
      mint: string;
      score: number;
      ticket: bigint;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (slotsFree <= 0) break;
      if (everBought.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || !c || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
      if (c.trades.length < minTrades || c.buyers.size < minBuyers) continue;
      const last = c.trades[c.trades.length - 1];
      if (!last.buy || last.price <= 0) continue;

      // Dip-recovery: price well below its kept-history peak (the first
      // pump already happened and sellers had their turn), but bouncing
      // versus ~15 trades back. Momentum entries just provide exit
      // liquidity to the crowd that pumped it; a washed-out coin with
      // buyers returning has the fees' worth of room to bounce.
      let peak = 0;
      for (const t of c.trades) if (t.price > peak) peak = t.price;
      if (peak <= 0) continue;
      const offPeak = last.price / peak; // 1 = at peak
      const dipLo = relaxed ? 0.2 : 0.3;
      const dipHi = relaxed ? 0.88 : 0.8;
      if (offPeak < dipLo || offPeak > dipHi) continue;
      const back15 = c.trades[Math.max(0, c.trades.length - 16)];
      if (back15.price <= 0) continue;
      const bounce = last.price / back15.price - 1;
      if (bounce < (relaxed ? 0.005 : 0.015) || bounce > 0.6) continue;
      const mom = bounce;

      // Recent flow, last ~1200 slots.
      let buySol = 0;
      let sellSol = 0;
      let recent = 0;
      let biggestSell = 0;
      for (let i = c.trades.length - 1; i >= 0; i--) {
        const t = c.trades[i];
        if (batch.slot - t.slot > 1200) break;
        recent++;
        if (t.buy) buySol += t.sol;
        else {
          sellSol += t.sol;
          if (t.sol > biggestSell) biggestSell = t.sol;
        }
      }
      if (recent < 10) continue;
      if (buySol - sellSol < minNetFlow) continue;
      if (buySol < flowRatio * Math.max(sellSol, 0.01)) continue;
      if (biggestSell > 0.25 * reserve) continue; // someone is dumping size

      const cap = state.maxBuyLamports(mint);
      let ticket = (cap * 9n) / 10n;
      const maxTicket = BigInt(Math.floor(MAX_TICKET_SOL * SOL));
      if (ticket > maxTicket) ticket = maxTicket;
      if (ticket < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;

      const score = (buySol - sellSol) / reserve + mom + Math.min(c.buyers.size, 60) / 200;
      cands.push({ mint, score, ticket });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of cands) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < cand.ticket + txFee) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.ticket, max_slippage_bps: 800 });
      cooldownUntil.set(cand.mint, batch.slot + 600);
      freeCash -= cand.ticket + txFee;
      slotsFree--;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
