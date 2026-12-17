// Guarded momentum paper bot for the pump.fun 6-hour replay.
// Idea: only join coins that already show broad, repeated buying, size
// small relative to the curve, bank part of a strong move, and cut
// positions quickly when the buying pressure that justified entry fades.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MAX_POSITIONS = 5;
const TARGET_BUY_SOL = 0.7;
const ADD_ON_SOL = 0.35;
const PROBE_SOL = 0.14;
const MIN_BUY_SOL = 0.03;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
const STOP_LOSS = -0.12;
const STALE_SLOTS = 900;
const HARD_HOLD_SLOTS = 2400;
const COOLDOWN_SLOTS = 700;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface Coin {
  mint: string;
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  realQuoteSol: number;
  creator: string;
  creatorSold: boolean;
  trades: TradeTick[];
  prices: PriceTick[];
}

interface Held {
  entrySlot: number;
  lastBuySlot: number;
  tranches: number;
  peakPnl: number;
  peakPrice: number;
  tookFirst: boolean;
  tookSecond: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const cooldownUntil = new Map<string, number>();
const entriesPerMint = new Map<string, number>();
const boughtMints = new Set<string>();
let firstBatchSlot = -1;
let orderSeq = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      firstSlot: slot,
      firstPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      realQuoteSol: 0,
      creator: '',
      creatorSold: false,
      trades: [],
      prices: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function notePrice(coin: Coin, slot: number, price: number): void {
  if (!(price > 0)) return;
  if (coin.firstPrice <= 0) coin.firstPrice = price;
  coin.lastPrice = price;
  const last = coin.prices[coin.prices.length - 1];
  if (!last || slot - last.slot >= 5) {
    coin.prices.push({ slot, price });
  } else {
    last.price = price;
    last.slot = slot;
  }
  while (coin.prices.length > 0 && slot - coin.prices[0].slot > 1200) {
    coin.prices.shift();
  }
}

function priceAgo(coin: Coin, slot: number, back: number): number {
  let found = 0;
  for (const tick of coin.prices) {
    if (tick.slot <= slot - back) found = tick.price;
    else break;
  }
  return found;
}

interface Flow {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  biggestSell: number;
}

function flowSince(coin: Coin, slot: number, window: number): Flow {
  const flow: Flow = {
    buys: 0,
    sells: 0,
    buySol: 0,
    sellSol: 0,
    buyers: 0,
    biggestSell: 0,
  };
  const seen = new Set<string>();
  for (let i = coin.trades.length - 1; i >= 0; i--) {
    const trade = coin.trades[i];
    if (slot - trade.slot > window) break;
    if (trade.buy) {
      flow.buys += 1;
      flow.buySol += trade.sol;
      if (!seen.has(trade.user)) {
        seen.add(trade.user);
        flow.buyers += 1;
      }
    } else {
      flow.sells += 1;
      flow.sellSol += trade.sol;
      if (trade.sol > flow.biggestSell) flow.biggestSell = trade.sol;
    }
  }
  return flow;
}

function ingest(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const coin = coinFor(event.mint, event.slot);
      coin.creator = event.creator;
      notePrice(
        coin,
        event.slot,
        priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
      );
    } else if (event.event === 'TradeEvent') {
      const coin = coinFor(event.mint, event.slot);
      coin.lastTradeSlot = event.slot;
      coin.realQuoteSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      if (!event.is_buy && coin.creator && event.user === coin.creator) {
        coin.creatorSold = true;
      }
      coin.trades.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
        user: event.user,
      });
      while (coin.trades.length > 0 && event.slot - coin.trades[0].slot > 1500) {
        coin.trades.shift();
      }
      notePrice(
        coin,
        event.slot,
        priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
      );
    }
  }
  for (const mark of batch.marks) {
    const coin = coinFor(mark.mint, mark.slot);
    coin.realQuoteSol = Number(BigInt(mark.real_quote_reserves)) / LAMPORTS;
    notePrice(
      coin,
      mark.slot,
      priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves)),
    );
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      pendingBuy.delete(fill.mint);
      if (fill.status === 'filled') {
        boughtMints.add(fill.mint);
        const existing = held.get(fill.mint);
        if (existing) {
          existing.tranches += 1;
          existing.lastBuySlot = fill.slot;
        } else {
          held.set(fill.mint, {
            entrySlot: fill.slot,
            lastBuySlot: fill.slot,
            tranches: 1,
            peakPnl: 0,
            peakPrice: coins.get(fill.mint)?.lastPrice ?? 0,
            tookFirst: false,
            tookSecond: false,
          });
        }
      }
    } else {
      pendingSell.delete(fill.mint);
    }
  }
}

function sellOrder(mint: string, tokens: bigint, fraction: number): OrderInput {
  orderSeq += 1;
  pendingSell.add(mint);
  const amount = fraction >= 1 ? tokens : (tokens * BigInt(Math.round(fraction * 100))) / 100n;
  return {
    side: 'sell',
    mint,
    token_amount: amount > 0n ? amount : tokens,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
    client_id: `s${orderSeq}`,
  };
}

function buyOrder(mint: string, sol: number): OrderInput {
  orderSeq += 1;
  pendingBuy.add(mint);
  entriesPerMint.set(mint, (entriesPerMint.get(mint) ?? 0) + 1);
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.max(1, Math.round(sol * LAMPORTS))),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
    client_id: `b${orderSeq}`,
  };
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const coin = coins.get(mint);
    const meta = held.get(mint);
    if (!coin || !meta || coin.lastPrice <= 0) continue;
    const valueSol = (Number(position.token_amount) * coin.lastPrice) / LAMPORTS;
    const costSol = Number(position.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const pnl = valueSol / costSol - 1;
    if (pnl > meta.peakPnl) meta.peakPnl = pnl;
    if (coin.lastPrice > meta.peakPrice) meta.peakPrice = coin.lastPrice;
    const age = slot - meta.entrySlot;
    const flow = flowSince(coin, slot, 140);
    const sellPressure = flow.sellSol > Math.max(0.35, flow.buySol * 1.4);
    const drawFromPeak =
      meta.peakPrice > 0 ? coin.lastPrice / meta.peakPrice - 1 : 0;
    let exitAll = false;
    if (pnl <= STOP_LOSS) exitAll = true;
    if (coin.creatorSold && pnl < 0.25) exitAll = true;
    if (coin.realQuoteSol >= 74) exitAll = true;
    if (meta.peakPnl >= 0.4 && drawFromPeak <= -0.28) exitAll = true;
    if (meta.peakPnl >= 0.25 && pnl <= meta.peakPnl * 0.45) exitAll = true;
    if (sellPressure && pnl > 0.02) exitAll = true;
    if (sellPressure && pnl <= -0.06) exitAll = true;
    if (age >= STALE_SLOTS && pnl < 0.04) exitAll = true;
    if (age >= HARD_HOLD_SLOTS && pnl < 0.55) exitAll = true;
    if (slot - coin.lastTradeSlot >= 500 && pnl < 0.1) exitAll = true;
    if (exitAll) {
      orders.push(sellOrder(mint, position.token_amount, 1));
      held.delete(mint);
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      continue;
    }
    if (!meta.tookFirst && pnl >= 0.4) {
      meta.tookFirst = true;
      orders.push(sellOrder(mint, position.token_amount, 0.5));
    } else if (!meta.tookSecond && pnl >= 1.6) {
      meta.tookSecond = true;
      orders.push(sellOrder(mint, position.token_amount, 0.5));
    } else if (pnl >= 3.2) {
      orders.push(sellOrder(mint, position.token_amount, 1));
      held.delete(mint);
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
    }
  }
  return orders;
}

interface Candidate {
  coin: Coin;
  score: number;
  sizeSol: number;
}

function candidates(state: BotState, slot: number, relaxed: number): Candidate[] {
  const found: Candidate[] = [];
  for (const coin of coins.values()) {
    if (state.positions.has(coin.mint)) continue;
    if (pendingBuy.has(coin.mint) || pendingSell.has(coin.mint)) continue;
    if ((cooldownUntil.get(coin.mint) ?? 0) > slot) continue;
    if ((entriesPerMint.get(coin.mint) ?? 0) >= 2) continue;
    if (coin.creatorSold) continue;
    if (slot - coin.lastTradeSlot > 35) continue;
    const age = slot - coin.firstSlot;
    if (age < 15 || age > 2500) continue;
    if (coin.realQuoteSol < 5 || coin.realQuoteSol > 45) continue;
    if (coin.firstPrice <= 0 || coin.lastPrice <= 0) continue;
    const sinceFirst = coin.lastPrice / coin.firstPrice;
    if (sinceFirst < 1.15 || sinceFirst > 2.2) continue;
    const earlier = priceAgo(coin, slot, 150);
    if (earlier <= 0) continue;
    const recentMove = coin.lastPrice / earlier;
    if (recentMove < 1.05 || recentMove > 1.35) continue;
    const flow = flowSince(coin, slot, 300);
    const minBuys = relaxed >= 2 ? 3 : relaxed === 1 ? 4 : 9;
    const minBuyers = relaxed >= 1 ? 3 : 8;
    const minRatio = relaxed >= 2 ? 1.3 : relaxed === 1 ? 1.7 : 4.0;
    if (flow.buys < minBuys || flow.buyers < minBuyers) continue;
    if (flow.buySol < (relaxed >= 1 ? 0.45 : 2.5)) continue;
    if (flow.buySol < flow.sellSol * minRatio) continue;
    const fresh = flowSince(coin, slot, 45);
    if (fresh.biggestSell > 0.6 && fresh.sellSol > fresh.buySol) continue;
    const capSol = coin.realQuoteSol * 0.009;
    const wanted = relaxed >= 1 ? PROBE_SOL : TARGET_BUY_SOL;
    const sizeSol = Math.min(wanted, capSol);
    if (sizeSol < MIN_BUY_SOL) continue;
    const breadth = Math.min(flow.buyers, 10) * 0.35;
    const pressure = Math.log(1 + flow.buySol) * 1.4;
    const momentum = Math.min(recentMove - 1, 0.5) * 4;
    const youth = age < 900 ? 0.8 : age < 2200 ? 0.35 : 0;
    const extension = sinceFirst > 2.4 ? (sinceFirst - 2.4) * 0.9 : 0;
    const score = breadth + pressure + momentum + youth - extension;
    found.push({ coin, score, sizeSol });
  }
  found.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
  return found;
}

function addOnOrders(state: BotState, slot: number, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (orders.length >= budget) break;
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    const coin = coins.get(mint);
    const meta = held.get(mint);
    if (!coin || !meta || meta.tranches >= 3) continue;
    if (slot - meta.lastBuySlot < 90) continue;
    const valueSol = (Number(position.token_amount) * coin.lastPrice) / LAMPORTS;
    const costSol = Number(position.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const pnl = valueSol / costSol - 1;
    if (pnl < 0.08 || pnl > 0.55) continue;
    const flow = flowSince(coin, slot, 220);
    if (flow.buyers < 4 || flow.buySol < flow.sellSol * 2.4) continue;
    const sizeSol = Math.min(ADD_ON_SOL, coin.realQuoteSol * 0.009);
    if (sizeSol < MIN_BUY_SOL) continue;
    orders.push(buyOrder(mint, sizeSol));
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    ingest(batch);
    const slot = batch.slot;
    const orders = exitOrders(state, slot);
    const openCount = state.positions.size + pendingBuy.size;
    const cashSol = Number(state.cash) / LAMPORTS;
    if (cashSol < 0.25) return orders;
    if (orders.length < 3) {
      orders.push(...addOnOrders(state, slot, 1));
    }
    const freeSlots = MAX_POSITIONS - openCount;
    if (freeSlots <= 0) return orders;
    const elapsed = slot - firstBatchSlot;
    let relaxed = 0;
    if (elapsed > 16000 && boughtMints.size < 24) relaxed = 1;
    if (elapsed > 34000 && boughtMints.size < 22) relaxed = 2;
    const picks = candidates(state, slot, relaxed);
    const maxNew = Math.min(freeSlots, relaxed >= 1 ? 2 : 2);
    let spent = 0;
    for (const pick of picks.slice(0, maxNew)) {
      if (spent + pick.sizeSol > cashSol - 0.2) continue;
      spent += pick.sizeSol;
      orders.push(buyOrder(pick.coin.mint, pick.sizeSol));
    }
    return orders.slice(0, 8);
  },
});
