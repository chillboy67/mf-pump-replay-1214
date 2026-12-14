// Sustained-accumulation paper trader for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea: one-minute spikes on pump.fun usually reverse; demand that persists for
// many minutes from dozens of distinct wallets is the signal that a curve keeps
// climbing toward graduation. This bot buys that persistent accumulation near
// the peak, spreads across up to five coins, adds only to positions already up,
// and exits on a tight stop or a trailing stop. Paper only; house replay fills.
// (An earlier pullback-buying variant lost on the dev window: dips kept dipping,
// so the entry was redesigned around accumulation persistence instead.)

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 54_000; // assumed 6h window, guardrail timing only
const FLOW_SPAN = 1800; // ~2min flow window
const TRAIL_SPAN = 1_800; // ~12min price trail for trough detection

interface Tape { slot: number; buy: number; sell: number; buyers: Set<string>; biggest: number }
interface Watch {
  creator: string;
  launchPrice: number;
  price: number;
  peakPrice: number;
  peakSlot: number;
  realSol: number;
  trades: number;
  lastSlot: number;
  tape: Tape[];
  marks: { slot: number; price: number }[];
  creatorSold: number;
  campaigns: number;
  planSol: number;
  openedSlot: number;
  bestRatio: number;
  dipRatio: number; // lowest price/peak since the current peak
}

const watch = new Map<string, Watch>();
let startSlot = -1;
let equityPeak = 10;
const tradedMints = new Set<string>();

const px = (q: bigint, t: bigint) => (t === 0n ? 0 : Number(q) / Number(t));

function recentFlow(w: Watch, now: number) {
  let buy = 0, sell = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const f of w.tape) {
    if (now - f.slot > FLOW_SPAN) continue;
    buy += f.buy; sell += f.sell; if (f.biggest > biggest) biggest = f.biggest;
    for (const b of f.buyers) buyers.add(b);
  }
  return { buy, sell, buyers: buyers.size, biggest };
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (startSlot < 0) startSlot = now;
    const elapsed = now - startSlot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        watch.set(e.mint, {
          creator: e.creator, launchPrice: p, price: p, peakPrice: p, peakSlot: e.slot,
          realSol: 0, trades: 0, lastSlot: e.slot, tape: [], marks: [],
          creatorSold: 0, campaigns: 0, planSol: 0, openedSlot: 0, bestRatio: 1, dipRatio: 1,
        });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let w = watch.get(e.mint);
      if (!w) {
        w = {
          creator: e.creator, launchPrice: 0, price: 0, peakPrice: 0, peakSlot: e.slot,
          realSol: 0, trades: 0, lastSlot: e.slot, tape: [], marks: [],
          creatorSold: 0, campaigns: 0, planSol: 0, openedSlot: 0, bestRatio: 1, dipRatio: 1,
        };
        watch.set(e.mint, w);
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      w.price = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (w.launchPrice === 0) w.launchPrice = w.price;
      if (w.price > w.peakPrice) { w.peakPrice = w.price; w.peakSlot = e.slot; w.dipRatio = 1; }
      else if (w.peakPrice > 0) w.dipRatio = Math.min(w.dipRatio, w.price / w.peakPrice);
      w.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      w.trades += 1;
      w.lastSlot = e.slot;
      if (!e.is_buy && e.user === w.creator) w.creatorSold += sol;
      let f = w.tape[w.tape.length - 1];
      if (!f || f.slot !== e.slot) {
        f = { slot: e.slot, buy: 0, sell: 0, buyers: new Set(), biggest: 0 };
        w.tape.push(f);
        w.marks.push({ slot: e.slot, price: w.price });
      }
      if (e.is_buy) { f.buy += sol; f.buyers.add(e.user); if (sol > f.biggest) f.biggest = sol; } else f.sell += sol;
      while (w.tape.length && now - w.tape[0].slot > TRAIL_SPAN) w.tape.shift();
      while (w.marks.length && now - w.marks[0].slot > TRAIL_SPAN) w.marks.shift();
    }
    if (watch.size > 4000) {
      for (const [mint, w] of watch) {
        if (!state.positions.has(mint) && now - w.lastSlot > TRAIL_SPAN && w.realSol < 5) watch.delete(mint);
      }
    }

    // equity + drawdown brake (diversified book: brake earlier than a sprinter)
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += (Number(pos.token_amount) * px(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
    }
    if (equity > equityPeak) equityPeak = equity;
    const dd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const brake = dd > 0.25 ? 0 : dd > 0.14 ? 0.55 : 1;

    const selling = new Set<string>();
    const buyingSol = new Map<string, number>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') selling.add(p.order.mint);
      else buyingSol.set(p.order.mint, (buyingSol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / SOL);
    }
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // exits: bounce taken, stop, trail, stale, creator exit, window end
    for (const [mint, pos] of state.positions) {
      if (orders.length >= orderCap || selling.has(mint)) continue;
      const w = watch.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete) continue;
      const value = (Number(pos.token_amount) * px(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      const cost = Number(pos.cost_lamports) / SOL;
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > w.bestRatio) w.bestRatio = ratio;
      const flow = recentFlow(w, now);
      const held = now - w.openedSlot;
      const exit =
        elapsed > WINDOW_SLOTS * 0.985 ||
        ratio < 0.88 ||
        ratio > 3.2 ||
        (w.bestRatio > 1.45 && ratio < w.bestRatio * 0.84) ||
        (held > 7_500 && ratio < 1.10) ||
        (held > 900 && flow.sell > flow.buy * 1.2 && ratio < w.bestRatio * 0.92) ||
        (w.creatorSold > 2 && ratio < 1.05);
      if (exit) orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
    }

    // entries: proven demand, deep pullback, sellers exhausted, buyers returning
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const needGuardrail = elapsed > WINDOW_SLOTS * 0.55 && tradedMints.size < 24;
    const picks: { mint: string; w: Watch; score: number; plan: number }[] = [];

    for (const [mint, w] of watch) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || w.price <= 0) continue;
      if (now - w.lastSlot > 150) continue;
      const pos = state.positions.get(mint);
      const spent = (pos ? Number(pos.cost_lamports) / SOL : 0) + (buyingSol.get(mint) ?? 0);
      if (pos || spent > 0) {
        if (w.planSol <= 0 || spent >= w.planSol) continue;
        const value = pos ? (Number(pos.token_amount) * w.price) / SOL : spent;
        if (pos && value < spent * 1.02) continue; // do not add into a fresh leg down
        picks.push({ mint, w, score: 50, plan: w.planSol });
        continue;
      }
      if (w.campaigns >= 1) continue;
      if (brake === 0 && !needGuardrail) continue;
      const flow = recentFlow(w, now);
      const ranMultiple = w.launchPrice > 0 ? w.peakPrice / w.launchPrice : 1;
      const pullback = w.peakPrice > 0 ? w.price / w.peakPrice : 1;
      let trough = w.price;
      for (const m of w.marks) if (m.price < trough) trough = m.price;
      const offTrough = trough > 0 ? w.price / trough : 1;
      const sincePeak = now - w.peakSlot;

      const proven = ranMultiple >= 1.8 && ranMultiple <= 7 && w.realSol >= 14 && w.realSol <= 56 && w.trades >= 40;
      const dipped = pullback >= 0.88;
      const stabilising = flow.buy > flow.sell * 1.9 && flow.buy >= 14 && flow.buyers >= 26;
      const clean = w.creatorSold < 0.5 && (flow.buy === 0 || flow.biggest / flow.buy <= 0.4);
      if (proven && dipped && stabilising && clean) {
        const depth = 1 - pullback; // deeper dip, bigger bounce budget
        const plan = (1.6 + 1.4 * Math.min(1, flow.buy / 10)) * (brake || 0.4);
        picks.push({ mint, w, score: flow.buy + depth * 6 + flow.buyers * 0.1, plan });
      } else if (needGuardrail && w.realSol >= 4 && flow.buy > flow.sell && flow.buyers >= 4 && pullback >= 0.7) {
        picks.push({ mint, w, score: 0.01, plan: 0.06 });
      }
    }

    picks.sort((a, b) => b.score - a.score);
    for (const pick of picks) {
      if (orders.length >= orderCap) break;
      const isOpen = state.positions.has(pick.mint) || (buyingSol.get(pick.mint) ?? 0) > 0;
      if (!isOpen && room <= 0) continue;
      const capSol = Number(state.maxBuyLamports(pick.mint)) / SOL;
      if (capSol < 0.012) continue;
      const pos = state.positions.get(pick.mint);
      const spent = (pos ? Number(pos.cost_lamports) / SOL : 0) + (buyingSol.get(pick.mint) ?? 0);
      const amount = Math.min(capSol, pick.plan - spent, freeSol - txSol - 0.02);
      if (amount < 0.012) continue;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 800 });
      freeSol -= amount + txSol;
      if (!isOpen) room -= 1;
      if (pick.w.campaigns === 0) {
        pick.w.campaigns = 1;
        pick.w.planSol = pick.plan;
        pick.w.openedSlot = now;
        pick.w.bestRatio = 1;
        tradedMints.add(pick.mint);
      }
    }
    return orders;
  },
});
