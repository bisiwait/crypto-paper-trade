import type { Exchange } from "ccxt";
import { withCcxtRateLimitRetries } from "../../lib/ccxt-fetch-retry";
import type { BotBlockReason, BotStatusSymbol } from "../../lib/bot-status";
import { parseBotStatusRow } from "../../lib/bot-status";
import { INITIAL_BALANCE_USD } from "../../lib/constants";
import {
  DELTA_BOOK_EVENT_CAP,
  DELTA_BOOK_SYMBOL,
  parseDeltaBookSnapshot,
  type DeltaBookEvent,
  type DeltaBookSnapshot,
} from "../../lib/delta-book";
import { TRADING_PAIRS } from "../../lib/trading-pairs";
import { formatSpotUsd } from "../../lib/format-spot-usd";
import { isSupabaseConfigured, supabase } from "../../lib/supabase";

function readEnvNumber(key: string, fallback: number, min: number, max: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 新規両建ての下限。保有中の出口には使わない（往復手数料の繰り返しを避ける） */
export const MIN_APR_THRESHOLD = readEnvNumber("MIN_APR_THRESHOLD", 0.12, 0.05, 0.5);
/** 建値からこの割合以上の上昇で、ショート側の強制決済を避けるため両建てを閉じる */
export const MAX_DRAWDOWN_SHORT_PCT = 0.3;
export const FUNDING_INTERVAL_MS = 8 * 60 * 60 * 1000;
/** 対象。ZEC は値動きが大きすぎるため入れない */
export const DELTA_NEUTRAL_SYMBOLS = [TRADING_PAIRS.BTC, TRADING_PAIRS.ETH, TRADING_PAIRS.SOL] as const;
const DELTA_NEUTRAL_SYMBOL_SET = new Set<string>(DELTA_NEUTRAL_SYMBOLS);
/**
 * 集中する1銘柄へ割り当てる割合。現物名目はその半分（資産の50%）。
 * 以前の3銘柄×資産の1/6を、年利がいちばん高い1銘柄にまとめた大きさ。
 */
/** ヘッジへ割く評価額の割合（現物名目はその半分）。利益戦術の既定は 0.5 = 資産の25% */
export const DELTA_NEUTRAL_SLEEVE = readEnvNumber("DELTA_NEUTRAL_SLEEVE", 0.5, 0.25, 1);

const FUNDING_CACHE_OK_MS = 10 * 60 * 1000;
const FUNDING_CACHE_FAIL_MS = 60 * 1000;
const MAX_FUNDING_CATCHUP = 9;

export function fundingApr(eightHourRate: number): number {
  return eightHourRate * 3 * 365;
}

export function fundingRateMeetsThreshold(eightHourRate: number): boolean {
  return Number.isFinite(eightHourRate) && fundingApr(eightHourRate) >= MIN_APR_THRESHOLD;
}

/** ショートがファンディングを支払う側。0 ちょうどは手数料を払って出ない */
export function fundingRateIsCostly(eightHourRate: number): boolean {
  return Number.isFinite(eightHourRate) && eightHourRate < 0;
}

/** 8%以上のうち年利がいちばん高い1銘柄。同率は BTC、ETH、SOL の順で先に並ぶ方 */
export function selectFundingEntrySymbol(
  rates: ReadonlyMap<string, number | null>
): { symbol: string; rate: number } | null {
  let best: { symbol: string; rate: number } | null = null;
  for (const symbol of DELTA_NEUTRAL_SYMBOLS) {
    const rate = rates.get(symbol);
    if (rate === null || rate === undefined || !fundingRateMeetsThreshold(rate)) continue;
    if (!best || rate > best.rate) best = { symbol, rate };
  }
  return best;
}

export function shortSpikeReached(entryPrice: number, price: number): boolean {
  if (!(entryPrice > 0) || !(price > 0)) return false;
  return (price - entryPrice) / entryPrice >= MAX_DRAWDOWN_SHORT_PCT;
}

type TradeSide = "BUY" | "SELL" | "SHORT" | "COVER";

export type DeltaNeutralLeg = {
  positionType: "LONG" | "SHORT" | null;
  entryPrice: number | null;
  positionQty: number;
  openSlPrice: number | null;
  openTpPrice: number | null;
  breakEvenArmed: boolean;
  lastClosedAtMs: number | null;
};

export type DeltaHedge = {
  active: boolean;
  entryPrice: number;
  qty: number;
  lastFundingAtMs: number;
  accruedFundingUsd: number;
};

export type DeltaNeutralState = {
  cashBalance: number;
  hydrated: boolean;
  hedges: Map<string, DeltaHedge>;
  fundingCache: Map<string, { at: number; rate: number | null }>;
  /** 別ペーパーの直近記録。日足の balances には残さない */
  events: DeltaBookEvent[];
};

export type DeltaNeutralIo = {
  exchange: Exchange;
  nowMs: number;
  marks: Record<string, number>;
  watchSymbols: string[];
  takerFeeRate: number;
  isTest: boolean;
  legs: Map<string, DeltaNeutralLeg>;
  state: DeltaNeutralState;
  /**
   * true のとき日足の建玉・現金には触らない。
   * 記録は bot_status の DELTA_BOOK だけに残す。
   */
  isolated?: boolean;
  insertTrade: (row: {
    side: TradeSide;
    symbol: string;
    price: number;
    averagePrice: number;
    triggerPrice: number;
    pnl: number | null;
    fee: number | null;
    netPnl: number | null;
    quantity: number;
    positionSizePct: number | null;
    isTest: boolean;
    executedAt: string;
  }) => Promise<boolean>;
  insertBalance: (row: {
    balance: number;
    reason: string;
    side: TradeSide | null;
    price: number | null;
    executedat: string;
  }) => Promise<boolean>;
  upsertStatus: (payload: {
    symbols: BotStatusSymbol[];
    globalBlock: string | null;
  }) => Promise<void>;
};

function floorQty(raw: number): number {
  return Math.floor(raw * 1e6) / 1e6;
}

function legFee(price: number, qty: number, taker: number): number {
  return price * qty * taker;
}

function perpSymbol(spot: string): string {
  return spot.includes(":") ? spot : `${spot}:USDT`;
}

function emptyHedge(): DeltaHedge {
  return { active: false, entryPrice: 0, qty: 0, lastFundingAtMs: 0, accruedFundingUsd: 0 };
}

function remember(io: DeltaNeutralIo, event: DeltaBookEvent): void {
  if (!io.isolated) return;
  io.state.events.push(event);
  if (io.state.events.length > DELTA_BOOK_EVENT_CAP) {
    io.state.events.splice(0, io.state.events.length - DELTA_BOOK_EVENT_CAP);
  }
}

/**
 * 現物ロングと先物ショートを同数量で持つ。
 * 価格の損益は両脚で相殺し、現金に残るのはファンディングと手数料だけ。
 * 実注文は出さない。
 */
export async function runDeltaNeutralTick(io: DeltaNeutralIo): Promise<string[]> {
  const lines: string[] = [];
  let ts = io.nowMs;
  const nextIso = () => new Date(ts++).toISOString();

  if (!io.state.hydrated) {
    if (io.isolated) {
      await hydrateIsolated(io);
    } else {
      const ok = await hydrateHedges(io);
      if (!ok) {
        lines.push("[DELTA NEUTRAL] 既存建玉の復元に失敗したため、新規は見送ります");
        await publishStatus(io, new Map(), lines);
        return lines;
      }
    }
  }

  if (!io.isolated) {
    for (const sym of io.watchSymbols) {
      const px = io.marks[sym];
      if (!(px > 0)) continue;
      const hedge = io.state.hedges.get(sym) ?? emptyHedge();
      if (hedge.active) continue;
      const orphan = await closeOrphan(io, sym, px, nextIso);
      if (orphan) lines.push(orphan);
    }
  }

  const rates = new Map<string, number | null>();
  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    rates.set(sym, await readFundingRate(io, sym));
  }

  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    const hedge = io.state.hedges.get(sym);
    const px = io.marks[sym];
    if (!hedge?.active || !(px > 0)) continue;
    if (shortSpikeReached(hedge.entryPrice, px)) {
      const closed = await closeHedge(io, sym, px, "SAFETY_CLOSE_PRICE_SPIKE", nextIso);
      if (closed) {
        lines.push(
          `[SAFETY_CLOSE_PRICE_SPIKE] ${sym} 建値=${formatSpotUsd(hedge.entryPrice)} 現在=${formatSpotUsd(px)} 残高=$${io.state.cashBalance.toFixed(2)}`
        );
      }
      continue;
    }
    const rate = rates.get(sym);
    if (rate !== null && rate !== undefined) {
      const paid = await accrueFunding(io, sym, px, rate, nextIso);
      if (paid > 0) {
        lines.push(
          `[FUNDING_FEE_RECEIVED] ${sym} +$${paid.toFixed(4)} FR=${(rate * 100).toFixed(4)}% 年利≈${(fundingApr(rate) * 100).toFixed(2)}%`
        );
      }
      if (fundingRateIsCostly(rate)) {
        const closed = await closeHedge(io, sym, px, "FUNDING_NEGATIVE_EXIT", nextIso);
        if (closed) {
          lines.push(
            `[FUNDING_NEGATIVE_EXIT] ${sym} 年利≈${(fundingApr(rate) * 100).toFixed(2)}% がマイナスのためクローズ 残高=$${io.state.cashBalance.toFixed(2)}`
          );
        }
      }
    }
  }

  const anyActive = [...io.state.hedges.values()].some((hedge) => hedge.active);
  if (!anyActive) {
    const best = selectFundingEntrySymbol(rates);
    const px = best ? io.marks[best.symbol] : 0;
    if (best && px > 0) {
      const equity = hedgeEquity(io);
      const opened = await openHedge(io, best.symbol, px, equity, best.rate, nextIso);
      if (opened) {
        lines.push(
          `[新規・デルタニュートラル] ${best.symbol} qty=${opened.qty} 現物名目≈${opened.pct.toFixed(2)}% 建値=${formatSpotUsd(px)} 年利≈${(fundingApr(best.rate) * 100).toFixed(2)}% 残高=$${io.state.cashBalance.toFixed(2)}`
        );
      }
    }
  }

  await publishStatus(io, rates, lines);
  return lines;
}

function hedgeEquity(io: DeltaNeutralIo): number {
  let equity = io.state.cashBalance;
  for (const hedge of io.state.hedges.values()) {
    if (!hedge.active) continue;
    equity += hedge.entryPrice * hedge.qty;
  }
  return equity;
}

async function readFundingRate(io: DeltaNeutralIo, symbol: string): Promise<number | null> {
  const cached = io.state.fundingCache.get(symbol);
  const ttl = cached?.rate === null || cached?.rate === undefined ? FUNDING_CACHE_FAIL_MS : FUNDING_CACHE_OK_MS;
  if (cached && io.nowMs - cached.at < ttl) return cached.rate;
  try {
    const row = await withCcxtRateLimitRetries(() =>
      io.exchange.fetchFundingRate(perpSymbol(symbol))
    );
    const rate = Number(row?.fundingRate);
    const ok = Number.isFinite(rate) ? rate : null;
    io.state.fundingCache.set(symbol, { at: io.nowMs, rate: ok });
    return ok;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[BOT FUNDING] ${symbol}: ${message}`);
    io.state.fundingCache.set(symbol, { at: io.nowMs, rate: null });
    return null;
  }
}

async function accrueFunding(
  io: DeltaNeutralIo,
  sym: string,
  price: number,
  rate: number,
  nextIso: () => string
): Promise<number> {
  const hedge = io.state.hedges.get(sym);
  if (!hedge?.active) return 0;
  let paid = 0;
  let guard = 0;
  while (io.nowMs - hedge.lastFundingAtMs >= FUNDING_INTERVAL_MS && guard < MAX_FUNDING_CATCHUP) {
    const interest = hedge.qty * price * rate;
    io.state.cashBalance += interest;
    hedge.accruedFundingUsd += interest;
    hedge.lastFundingAtMs += FUNDING_INTERVAL_MS;
    paid += interest;
    guard += 1;
    const executedAt = nextIso();
    remember(io, {
      at: executedAt,
      symbol: sym,
      reason: "FUNDING_FEE_RECEIVED",
      amount: interest,
      cash: io.state.cashBalance,
    });
    await io.insertBalance({
      balance: io.state.cashBalance,
      reason: "FUNDING_FEE_RECEIVED",
      side: null,
      price,
      executedat: executedAt,
    });
  }
  return paid;
}

async function openHedge(
  io: DeltaNeutralIo,
  sym: string,
  price: number,
  equity: number,
  rate: number,
  nextIso: () => string
): Promise<{ qty: number; pct: number } | null> {
  const leg = io.legs.get(sym);
  if (!leg) return null;
  const spotNotional = equity * DELTA_NEUTRAL_SLEEVE * 0.5;
  const affordable = io.state.cashBalance / (price * (1 + io.takerFeeRate * 2));
  const qty = floorQty(Math.min(spotNotional / price, affordable));
  const spotFee = legFee(price, qty, io.takerFeeRate);
  const shortFee = legFee(price, qty, io.takerFeeRate);
  const required = price * qty + spotFee + shortFee;
  if (!(qty > 0) || io.state.cashBalance < required) return null;
  const pct = ((price * qty) / equity) * 100;
  const buyAt = nextIso();
  const buyOk = await io.insertTrade({
    side: "BUY",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: rate,
    pnl: null,
    fee: spotFee,
    netPnl: null,
    quantity: qty,
    positionSizePct: pct,
    isTest: io.isTest,
    executedAt: buyAt,
  });
  if (!buyOk) return null;
  const shortAt = nextIso();
  const shortOk = await io.insertTrade({
    side: "SHORT",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: price * (1 + MAX_DRAWDOWN_SHORT_PCT),
    pnl: null,
    fee: shortFee,
    netPnl: null,
    quantity: qty,
    positionSizePct: pct,
    isTest: io.isTest,
    executedAt: shortAt,
  });
  if (!shortOk) {
    await io.insertTrade({
      side: "SELL",
      symbol: sym,
      price,
      averagePrice: price,
      triggerPrice: price,
      pnl: 0,
      fee: 0,
      netPnl: 0,
      quantity: qty,
      positionSizePct: null,
      isTest: io.isTest,
      executedAt: nextIso(),
    });
    return null;
  }
  io.state.cashBalance -= required;
  remember(io, {
    at: shortAt,
    symbol: sym,
    reason: "HEDGE_OPENED",
    amount: 0,
    cash: io.state.cashBalance,
  });
  await io.insertBalance({
    balance: io.state.cashBalance,
    reason: "HEDGE_OPENED",
    side: "BUY",
    price,
    executedat: shortAt,
  });
  io.state.hedges.set(sym, {
    active: true,
    entryPrice: price,
    qty,
    lastFundingAtMs: io.nowMs,
    accruedFundingUsd: 0,
  });
  leg.positionType = "LONG";
  leg.entryPrice = price;
  leg.positionQty = qty;
  leg.openSlPrice = null;
  leg.openTpPrice = null;
  leg.breakEvenArmed = false;
  return { qty, pct };
}

async function closeHedge(
  io: DeltaNeutralIo,
  sym: string,
  price: number,
  reason: string,
  nextIso: () => string
): Promise<boolean> {
  const hedge = io.state.hedges.get(sym);
  const leg = io.legs.get(sym);
  if (!hedge?.active || !leg) return false;
  const qty = hedge.qty;
  const entry = hedge.entryPrice;
  const spotFee = legFee(price, qty, io.takerFeeRate);
  const shortFee = legFee(price, qty, io.takerFeeRate);
  const spotGross = (price - entry) * qty;
  const shortGross = (entry - price) * qty;
  const spotEntryFee = legFee(entry, qty, io.takerFeeRate);
  const shortEntryFee = legFee(entry, qty, io.takerFeeRate);
  const sellAt = nextIso();
  const sellOk = await io.insertTrade({
    side: "SELL",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: entry * (1 + MAX_DRAWDOWN_SHORT_PCT),
    pnl: spotGross,
    fee: spotFee,
    netPnl: spotGross - spotEntryFee - spotFee,
    quantity: qty,
    positionSizePct: null,
    isTest: io.isTest,
    executedAt: sellAt,
  });
  if (!sellOk) return false;
  const coverOk = await io.insertTrade({
    side: "COVER",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: entry * (1 + MAX_DRAWDOWN_SHORT_PCT),
    pnl: shortGross,
    fee: shortFee,
    netPnl: shortGross - shortEntryFee - shortFee,
    quantity: qty,
    positionSizePct: null,
    isTest: io.isTest,
    executedAt: nextIso(),
  });
  if (!coverOk) return false;
  io.state.cashBalance += entry * qty - spotFee - shortFee;
  remember(io, {
    at: sellAt,
    symbol: sym,
    reason,
    amount: 0,
    cash: io.state.cashBalance,
  });
  await io.insertBalance({
    balance: io.state.cashBalance,
    reason,
    side: "SELL",
    price,
    executedat: sellAt,
  });
  io.state.hedges.set(sym, emptyHedge());
  leg.positionType = null;
  leg.entryPrice = null;
  leg.positionQty = 1;
  leg.openSlPrice = null;
  leg.openTpPrice = null;
  leg.breakEvenArmed = false;
  leg.lastClosedAtMs = io.nowMs;
  return true;
}

async function closeOrphan(
  io: DeltaNeutralIo,
  sym: string,
  price: number,
  nextIso: () => string
): Promise<string | null> {
  const leg = io.legs.get(sym);
  if (!leg || leg.positionType === null || leg.entryPrice === null || !(leg.positionQty > 0)) return null;
  const qty = leg.positionQty;
  const entry = leg.entryPrice;
  const fee = legFee(price, qty, io.takerFeeRate);
  const entryFee = legFee(entry, qty, io.takerFeeRate);
  const long = leg.positionType === "LONG";
  const gross = long ? (price - entry) * qty : (entry - price) * qty;
  const net = gross - entryFee - fee;
  const executedAt = nextIso();
  const ok = await io.insertTrade({
    side: long ? "SELL" : "COVER",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: price,
    pnl: gross,
    fee,
    netPnl: net,
    quantity: qty,
    positionSizePct: null,
    isTest: io.isTest,
    executedAt,
  });
  if (!ok) return null;
  if (long) io.state.cashBalance += price * qty - fee;
  else io.state.cashBalance -= price * qty + fee;
  await io.insertBalance({
    balance: io.state.cashBalance,
    reason: "SELL_STRATEGY_SWITCH",
    side: long ? "SELL" : "COVER",
    price,
    executedat: executedAt,
  });
  leg.positionType = null;
  leg.entryPrice = null;
  leg.positionQty = 1;
  leg.lastClosedAtMs = io.nowMs;
  return `[SELL_STRATEGY_SWITCH] ${sym} ${long ? "現物" : "ショート"}を閉じました 残高=$${io.state.cashBalance.toFixed(2)}`;
}

async function loadLatestResetStartAt(): Promise<string | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data, error } = await supabase
    .from("balances")
    .select("executedat")
    .ilike("reason", "RESET_START%")
    .order("executedat", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.executedat) return null;
  return String(data.executedat);
}

function applyFreshIsolatedBook(io: DeltaNeutralIo, resetAtIso: string): void {
  io.state.cashBalance = INITIAL_BALANCE_USD;
  io.state.events = [
    {
      at: resetAtIso,
      symbol: DELTA_BOOK_SYMBOL,
      reason: "RESET_START",
      amount: 0,
      cash: INITIAL_BALANCE_USD,
    },
  ];
  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    io.state.hedges.set(sym, emptyHedge());
    const leg = io.legs.get(sym);
    if (leg) {
      leg.positionType = null;
      leg.entryPrice = null;
      leg.positionQty = 1;
    }
  }
}

/** 日足口座の RESET_START より古い DELTA_BOOK は信用しない（旧メモリの上書きを防ぐ） */
function isSnapshotStaleVersusReset(snap: DeltaBookSnapshot, resetAtIso: string): boolean {
  const resetMs = new Date(resetAtIso).getTime();
  const snapMs = new Date(snap.updatedAt).getTime();
  if (!Number.isFinite(resetMs)) return false;
  if (!Number.isFinite(snapMs) || snapMs < resetMs - 2000) return true;
  if (snap.hedges.length > 0) return true;
  if (Math.abs(snap.cash - INITIAL_BALANCE_USD) > 1) {
    const onlyReset =
      snap.events.length === 1 && snap.events[0]?.reason === "RESET_START";
    if (!onlyReset) return true;
  }
  return false;
}

async function hydrateIsolated(io: DeltaNeutralIo): Promise<void> {
  io.state.hydrated = true;
  if (!isSupabaseConfigured || !supabase) return;
  const resetAt = await loadLatestResetStartAt();
  const { data, error } = await supabase
    .from("bot_status")
    .select("symbols")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    console.warn(
      `[DELTA NEUTRAL] 別ペーパーの復元に失敗したため、現金 $${INITIAL_BALANCE_USD.toFixed(0)} から始めます: ${error.message}`
    );
    return;
  }
  const parsed = parseBotStatusRow({ symbols: data?.symbols });
  const detail = parsed?.symbols.find((s) => s.symbol === DELTA_BOOK_SYMBOL)?.detail;
  const snap = parseDeltaBookSnapshot(detail);
  if (resetAt && (!snap || isSnapshotStaleVersusReset(snap, resetAt))) {
    applyFreshIsolatedBook(io, resetAt);
    console.log(
      `[DELTA NEUTRAL] 口座リセット（${resetAt}）より古いスナップショットを破棄し、$${INITIAL_BALANCE_USD.toFixed(0)} から再開します`
    );
    return;
  }
  if (!snap) return;
  io.state.cashBalance = snap.cash;
  io.state.events = snap.events.slice(-DELTA_BOOK_EVENT_CAP);
  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    const held = snap.hedges.find((h) => h.symbol === sym);
    if (!held) {
      io.state.hedges.set(sym, emptyHedge());
      continue;
    }
    io.state.hedges.set(sym, {
      active: true,
      entryPrice: held.entryPrice,
      qty: held.qty,
      lastFundingAtMs: held.lastFundingAtMs > 0 ? held.lastFundingAtMs : io.nowMs,
      accruedFundingUsd: held.accruedFundingUsd,
    });
    const leg = io.legs.get(sym);
    if (leg) {
      leg.positionType = "LONG";
      leg.entryPrice = held.entryPrice;
      leg.positionQty = held.qty;
    }
  }
}

async function hydrateHedges(io: DeltaNeutralIo): Promise<boolean> {
  if (!isSupabaseConfigured || !supabase) {
    io.state.hydrated = true;
    return true;
  }
  const { data, error } = await supabase
    .from("trades")
    .select("symbol,side,price,quantity,executedat,id")
    .in("symbol", [...DELTA_NEUTRAL_SYMBOLS])
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) {
    console.warn(`[DELTA NEUTRAL] hydrate failed: ${error.message}`);
    return false;
  }
  const book = new Map<string, { spotQty: number; spotEntry: number; shortQty: number; shortEntry: number }>();
  for (const row of data ?? []) {
    const sym = String(row.symbol ?? "");
    const side = String(row.side ?? "").toUpperCase();
    const price = Number(row.price);
    const qty = Number(row.quantity);
    if (!sym || !(price > 0) || !(qty > 0)) continue;
    const cur = book.get(sym) ?? { spotQty: 0, spotEntry: 0, shortQty: 0, shortEntry: 0 };
    if (side === "BUY") {
      cur.spotQty = qty;
      cur.spotEntry = price;
    } else if (side === "SHORT") {
      cur.shortQty = qty;
      cur.shortEntry = price;
    } else if (side === "SELL") {
      cur.spotQty = 0;
      cur.spotEntry = 0;
    } else if (side === "COVER") {
      cur.shortQty = 0;
      cur.shortEntry = 0;
    }
    book.set(sym, cur);
  }
  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    const cur = book.get(sym);
    const hedged =
      cur !== undefined &&
      cur.spotQty > 0 &&
      cur.shortQty > 0 &&
      Math.abs(cur.spotQty - cur.shortQty) < 1e-8;
    if (!hedged || !cur) {
      io.state.hedges.set(sym, emptyHedge());
      continue;
    }
    io.state.hedges.set(sym, {
      active: true,
      entryPrice: cur.spotEntry,
      qty: cur.spotQty,
      lastFundingAtMs: io.nowMs,
      accruedFundingUsd: 0,
    });
    const leg = io.legs.get(sym);
    if (leg) {
      leg.positionType = "LONG";
      leg.entryPrice = cur.spotEntry;
      leg.positionQty = cur.spotQty;
    }
  }
  io.state.hydrated = true;
  return true;
}

async function persistIsolatedBook(
  io: DeltaNeutralIo,
  rates: Map<string, number | null>,
  lines: string[]
): Promise<void> {
  const hedges = [...io.state.hedges.entries()].flatMap(([symbol, hedge]) =>
    hedge.active
      ? [
          {
            symbol,
            entryPrice: hedge.entryPrice,
            qty: hedge.qty,
            lastFundingAtMs: hedge.lastFundingAtMs,
            accruedFundingUsd: hedge.accruedFundingUsd,
          },
        ]
      : []
  );
  const quotes = DELTA_NEUTRAL_SYMBOLS.map((sym) => {
    const rate = rates.get(sym);
    const known = rate !== null && rate !== undefined;
    return {
      symbol: sym,
      eightHourRate: known ? rate : null,
      apr: known ? fundingApr(rate) : null,
      hedged: io.state.hedges.get(sym)?.active === true,
    };
  });
  const snapshot: DeltaBookSnapshot = {
    cash: io.state.cashBalance,
    equity: hedgeEquity(io),
    updatedAt: new Date(io.nowMs).toISOString(),
    hedges,
    quotes,
    events: io.state.events.slice(-DELTA_BOOK_EVENT_CAP),
  };
  const held = quotes
    .map((q) => {
      const apr = q.apr === null ? "FR待ち" : `年利${(q.apr * 100).toFixed(1)}%`;
      return `${q.symbol} ${q.hedged ? "両建て" : "現金"}/${apr}`;
    })
    .join(" · ");
  lines.push(
    `[DELTA NEUTRAL] 別ペーパー 現金=$${io.state.cashBalance.toFixed(2)} 評価≈$${snapshot.equity.toFixed(2)} ${held}`
  );
  if (!isSupabaseConfigured || !supabase) return;

  const { data, error } = await supabase
    .from("bot_status")
    .select("symbols, global_block")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    console.warn(`[DELTA NEUTRAL] 別ペーパーの保存に失敗: ${error.message}`);
    return;
  }
  const parsed = parseBotStatusRow({ symbols: data?.symbols });
  const rest = (parsed?.symbols ?? []).filter((s) => s.symbol !== DELTA_BOOK_SYMBOL);
  const bookRow: BotStatusSymbol = {
    symbol: DELTA_BOOK_SYMBOL,
    position: hedges.length > 0 ? "LONG" : null,
    perfectLong: false,
    perfectShort: false,
    blocks: [],
    detail: JSON.stringify(snapshot),
  };
  const { error: writeError } = await supabase.from("bot_status").upsert(
    {
      id: 1,
      symbols: [...rest, bookRow],
      global_block: typeof data?.global_block === "string" ? data.global_block : null,
      updatedat: new Date().toISOString(),
    },
    { onConflict: "id" }
  );
  if (writeError) {
    console.warn(`[DELTA NEUTRAL] 別ペーパーの保存に失敗: ${writeError.message}`);
  }
}

async function publishStatus(
  io: DeltaNeutralIo,
  rates: Map<string, number | null>,
  lines: string[]
): Promise<void> {
  if (io.isolated) {
    await persistIsolatedBook(io, rates, lines);
    return;
  }
  const anyActive = [...io.state.hedges.values()].some((hedge) => hedge.active);
  const best = selectFundingEntrySymbol(rates);
  const statusSymbols: BotStatusSymbol[] = [];
  for (const sym of io.watchSymbols) {
    const hedge = io.state.hedges.get(sym);
    const blocks: BotBlockReason[] = [];
    const rate = rates.get(sym);
    if (!hedge?.active) {
      if (!DELTA_NEUTRAL_SYMBOL_SET.has(sym)) {
        blocks.push("NOT_TRADABLE");
      } else if (rate === null || rate === undefined) {
        blocks.push("NO_SIGNAL");
      } else if (!fundingRateMeetsThreshold(rate)) {
        blocks.push("FUNDING_HOLD");
      } else if (anyActive || best?.symbol !== sym) {
        blocks.push("FUNDING_NOT_BEST");
      }
    }
    statusSymbols.push({
      symbol: sym,
      position: hedge?.active ? "LONG" : null,
      perfectLong: hedge?.active === true,
      perfectShort: hedge?.active === true,
      blocks,
    });
  }
  const any = [...io.state.hedges.values()].some((h) => h.active);
  await io.upsertStatus({
    symbols: statusSymbols,
    globalBlock: any
      ? null
      : "年利8%以上でいちばん高い1銘柄だけ両建てします。いまは現金です",
  });
  const held = DELTA_NEUTRAL_SYMBOLS.map((sym) => {
    const hedge = io.state.hedges.get(sym);
    const rate = rates.get(sym);
    const apr = rate === null || rate === undefined ? "FR待ち" : `年利${(fundingApr(rate) * 100).toFixed(1)}%`;
    return `${sym} ${hedge?.active ? "両建て" : "現金"}/${apr}`;
  }).join(" · ");
  lines.push(
    `[DELTA NEUTRAL] 現金=$${io.state.cashBalance.toFixed(2)} 評価≈$${hedgeEquity(io).toFixed(2)} ${held}`
  );
}
