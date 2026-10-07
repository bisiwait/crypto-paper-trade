import type { Exchange } from "ccxt";
import { withCcxtRateLimitRetries } from "../lib/ccxt-fetch-retry";
import type { BotBlockReason, BotStatusSymbol } from "../lib/bot-status";
import { TRADING_PAIRS } from "../lib/trading-pairs";
import { formatSpotUsd } from "../lib/format-spot-usd";

/** ステーブルコイン運用の目安。ペーパー現金だけに乗せる。実弾の預入はしない。 */
export const YIELD_TREND_APR = 0.07;
/** 日足の終値がこの EMA を上回っているあいだだけロングする */
export const YIELD_TREND_EMA_PERIOD = 200;
/**
 * シグナルが出た銘柄へ入れる資産割合。
 * SOL と ETH が同時に上抜けても、手数料分の現金が残る大きさ。
 */
export const YIELD_TREND_WEIGHT = 0.45;
export const YIELD_TREND_SYMBOLS = [TRADING_PAIRS.SOL, TRADING_PAIRS.ETH] as const;

const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
const DAILY_POLL_MS = 15 * 60 * 1000;
const DAILY_BARS = 260;
const YIELD_PERSIST_MS = 6 * 60 * 60 * 1000;
const YIELD_PERSIST_MIN_USD = 0.05;

export type YieldTrendLeg = {
  positionType: "LONG" | "SHORT" | null;
  entryPrice: number | null;
  positionQty: number;
  openSlPrice: number | null;
  openTpPrice: number | null;
  breakEvenArmed: boolean;
  lastClosedAtMs: number | null;
};

export type YieldTrendState = {
  cashBalance: number;
  lastYieldAtMs: number;
  pendingYieldUsd: number;
  lastYieldPersistAtMs: number;
  dailyCache: Map<string, { at: number; rows: number[][]; error: string | null }>;
};

type TradeSide = "BUY" | "SELL" | "SHORT" | "COVER";

export type YieldTrendIo = {
  exchange: Exchange;
  nowMs: number;
  marks: Record<string, number>;
  watchSymbols: string[];
  takerFeeRate: number;
  isTest: boolean;
  legs: Map<string, YieldTrendLeg>;
  state: YieldTrendState;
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

/** 現金残高に年率を連続複利で乗せた増分。ポジション名目には乗せない。 */
export function cashYieldUsd(cash: number, elapsedMs: number, apr = YIELD_TREND_APR): number {
  if (!(cash > 0) || !(elapsedMs > 0) || !(apr > 0)) return 0;
  return cash * (Math.exp((apr * elapsedMs) / YEAR_MS) - 1);
}

export function emaAtEnd(closes: readonly number[], endIdx: number, period: number): number | null {
  if (endIdx < period - 1 || endIdx >= closes.length) return null;
  const alpha = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < period; i++) {
    const v = closes[i];
    if (!Number.isFinite(v) || v <= 0) return null;
    ema += v;
  }
  ema /= period;
  for (let i = period; i <= endIdx; i++) {
    const v = closes[i];
    if (!Number.isFinite(v) || v <= 0) return null;
    ema = alpha * v + (1 - alpha) * ema;
  }
  return ema;
}

/** 当日の未確定足を除いた日足終値。 */
export function closedDailyCloses(rows: readonly number[][], nowMs: number): number[] {
  const closes: number[] = [];
  for (const row of rows) {
    const open = row[0];
    const close = row[4];
    if (!Number.isFinite(open) || !Number.isFinite(close) || close <= 0) continue;
    if (open + DAY_MS > nowMs) continue;
    closes.push(close);
  }
  return closes;
}

/** 確定日足の終値が EMA200 より上なら true。足が足りなければ null。 */
export function wantsDailyEmaLong(
  closes: readonly number[],
  period = YIELD_TREND_EMA_PERIOD
): boolean | null {
  const end = closes.length - 1;
  const ema = emaAtEnd(closes, end, period);
  if (ema === null) return null;
  return closes[end]! > ema;
}

function floorQty(raw: number): number {
  return Math.floor(raw * 1e6) / 1e6;
}

function legFee(price: number, qty: number, taker: number): number {
  return price * qty * taker;
}

/**
 * 日足 EMA200 の上だけ SOL/ETH を保有し、余った現金に年 7% を乗せる。
 * 1 時間足の損切・利確はこの関数の中では動かさない。
 */
export async function runYieldTrendTick(io: YieldTrendIo): Promise<string[]> {
  const { state, nowMs } = io;
  const lines: string[] = [];
  let ts = nowMs;
  const nextIso = () => new Date(ts++).toISOString();

  if (state.lastYieldAtMs <= 0) state.lastYieldAtMs = nowMs;
  const elapsed = nowMs - state.lastYieldAtMs;
  if (elapsed > 0) {
    const gained = cashYieldUsd(state.cashBalance, elapsed);
    state.cashBalance += gained;
    state.pendingYieldUsd += gained;
    state.lastYieldAtMs = nowMs;
  }

  const sleeve = new Set<string>(YIELD_TREND_SYMBOLS);
  const signal = new Map<string, boolean | null>();
  const emaBySymbol = new Map<string, number | null>();

  for (const sym of YIELD_TREND_SYMBOLS) {
    const closes = await loadClosedDailies(io, sym);
    const want = wantsDailyEmaLong(closes);
    signal.set(sym, want);
    emaBySymbol.set(sym, want === null ? null : emaAtEnd(closes, closes.length - 1, YIELD_TREND_EMA_PERIOD));
  }

  for (const sym of io.watchSymbols) {
    const leg = io.legs.get(sym);
    const px = io.marks[sym];
    if (!leg || leg.positionType === null || !(px > 0)) continue;
    const want = signal.get(sym);
    const dropShort = leg.positionType === "SHORT";
    const dropOutside = leg.positionType === "LONG" && !sleeve.has(sym);
    const dropRegime = leg.positionType === "LONG" && sleeve.has(sym) && want === false;
    if (!dropShort && !dropOutside && !dropRegime) continue;
    const reason = dropShort ? "COVER_STRATEGY_SWITCH" : dropOutside ? "SELL_STRATEGY_SWITCH" : "SELL_TREND_EXIT";
    const closed = await closeLeg(io, sym, px, reason, emaBySymbol.get(sym) ?? px, nextIso);
    if (closed) {
      lines.push(
        `[${reason}] ${sym} qty=${closed.qty} 約定=${formatSpotUsd(px)} 純益=${closed.net.toFixed(2)} 残高=$${state.cashBalance.toFixed(2)}`
      );
    }
  }

  const equity = markEquity(io);
  for (const sym of YIELD_TREND_SYMBOLS) {
    if (signal.get(sym) !== true) continue;
    const leg = io.legs.get(sym);
    const px = io.marks[sym];
    if (!leg || leg.positionType !== null || !(px > 0)) continue;
    const ema = emaBySymbol.get(sym) ?? px;
    const opened = await openLong(io, sym, px, equity, ema, nextIso);
    if (opened) {
      lines.push(
        `[新規・日足トレンド] ${sym} qty=${opened.qty} 名目≈${opened.pct.toFixed(2)}% 建値=${formatSpotUsd(px)} EMA200=${formatSpotUsd(ema)} 残高=$${state.cashBalance.toFixed(2)}`
      );
    }
  }

  if (
    state.pendingYieldUsd >= YIELD_PERSIST_MIN_USD &&
    nowMs - state.lastYieldPersistAtMs >= YIELD_PERSIST_MS
  ) {
    const ok = await io.insertBalance({
      balance: state.cashBalance,
      reason: "CASH_YIELD",
      side: null,
      price: null,
      executedat: nextIso(),
    });
    if (ok) {
      state.pendingYieldUsd = 0;
      state.lastYieldPersistAtMs = nowMs;
    }
  }

  const statusSymbols: BotStatusSymbol[] = [];
  for (const sym of io.watchSymbols) {
    const leg = io.legs.get(sym);
    const blocks: BotBlockReason[] = [];
    if (!leg || leg.positionType === null) {
      if (!sleeve.has(sym)) blocks.push("NOT_TRADABLE");
      else if (signal.get(sym) === null) blocks.push("OHLCV_NOT_READY");
      else if (signal.get(sym) === false) blocks.push("YIELD_HOLD");
    }
    statusSymbols.push({
      symbol: sym,
      position: leg?.positionType ?? null,
      perfectLong: signal.get(sym) === true,
      perfectShort: false,
      blocks,
    });
  }

  const sleeveFlat = YIELD_TREND_SYMBOLS.every((sym) => signal.get(sym) === false);
  const anyLong = [...io.legs.values()].some((leg) => leg.positionType !== null);
  await io.upsertStatus({
    symbols: statusSymbols,
    globalBlock:
      sleeveFlat && !anyLong
        ? "日足終値がEMA200の下なので新規は見送り、現金は年7%で積算しています"
        : null,
  });

  const held = YIELD_TREND_SYMBOLS.map((sym) => {
    const want = signal.get(sym);
    const leg = io.legs.get(sym);
    const heldLabel = leg?.positionType === "LONG" ? "保有" : "現金";
    const sigLabel = want === null ? "日足待ち" : want ? "EMA200上" : "EMA200下";
    return `${sym} ${sigLabel}/${heldLabel}`;
  }).join(" · ");
  lines.push(
    `[YIELD TREND] 資産≈$${markEquity(io).toFixed(2)} 現金=$${state.cashBalance.toFixed(2)} 未記帳の利息≈$${state.pendingYieldUsd.toFixed(4)} ${held}`
  );
  return lines;
}

function markEquity(io: YieldTrendIo): number {
  let equity = io.state.cashBalance;
  for (const [sym, leg] of io.legs) {
    if (leg.positionType !== "LONG" || !(leg.positionQty > 0)) continue;
    const px = io.marks[sym];
    if (px > 0) equity += leg.positionQty * px;
  }
  return equity;
}

async function loadClosedDailies(io: YieldTrendIo, sym: string): Promise<number[]> {
  const cached = io.state.dailyCache.get(sym);
  const fresh = cached && io.nowMs - cached.at < DAILY_POLL_MS && cached.rows.length > 0;
  if (!fresh) {
    try {
      const rows = await withCcxtRateLimitRetries(() =>
        io.exchange.fetchOHLCV(sym, "1d", undefined, DAILY_BARS)
      );
      io.state.dailyCache.set(sym, {
        at: io.nowMs,
        rows: Array.isArray(rows) ? (rows as number[][]) : [],
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      io.state.dailyCache.set(sym, {
        at: io.nowMs,
        rows: cached?.rows ?? [],
        error: message,
      });
      console.warn(`[BOT OHLCV] ${sym} (1d): ${message}`);
    }
  }
  return closedDailyCloses(io.state.dailyCache.get(sym)?.rows ?? [], io.nowMs);
}

async function openLong(
  io: YieldTrendIo,
  sym: string,
  price: number,
  equity: number,
  ema: number,
  nextIso: () => string
): Promise<{ qty: number; pct: number } | null> {
  const leg = io.legs.get(sym);
  if (!leg) return null;
  const targetNotional = equity * YIELD_TREND_WEIGHT;
  const affordable = io.state.cashBalance / (price * (1 + io.takerFeeRate));
  const qty = floorQty(Math.min(targetNotional / price, affordable));
  const fee = legFee(price, qty, io.takerFeeRate);
  const required = price * qty + fee;
  if (!(qty > 0) || io.state.cashBalance < required) return null;
  const pct = (price * qty / equity) * 100;
  const executedAt = nextIso();
  const ok = await io.insertTrade({
    side: "BUY",
    symbol: sym,
    price,
    averagePrice: price,
    triggerPrice: ema,
    pnl: null,
    fee,
    netPnl: null,
    quantity: qty,
    positionSizePct: pct,
    isTest: io.isTest,
    executedAt,
  });
  if (!ok) return null;
  io.state.cashBalance -= required;
  io.state.pendingYieldUsd = 0;
  await io.insertBalance({
    balance: io.state.cashBalance,
    reason: "BUY_EXECUTED",
    side: "BUY",
    price,
    executedat: executedAt,
  });
  leg.positionType = "LONG";
  leg.entryPrice = price;
  leg.positionQty = qty;
  leg.openSlPrice = null;
  leg.openTpPrice = null;
  leg.breakEvenArmed = false;
  return { qty, pct };
}

async function closeLeg(
  io: YieldTrendIo,
  sym: string,
  price: number,
  reason: string,
  trigger: number,
  nextIso: () => string
): Promise<{ qty: number; net: number } | null> {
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
    triggerPrice: trigger,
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
  io.state.pendingYieldUsd = 0;
  await io.insertBalance({
    balance: io.state.cashBalance,
    reason,
    side: long ? "SELL" : "COVER",
    price,
    executedat: executedAt,
  });
  leg.positionType = null;
  leg.entryPrice = null;
  leg.positionQty = 1;
  leg.openSlPrice = null;
  leg.openTpPrice = null;
  leg.breakEvenArmed = false;
  leg.lastClosedAtMs = io.nowMs;
  return { qty, net };
}
