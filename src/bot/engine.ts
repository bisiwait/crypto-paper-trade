import type { Exchange } from "ccxt";
import {
  type CcxtExchangeEnvConfig,
  createCcxtExchange,
  formatCcxtExchangeLabel,
  readCcxtExchangeEnvConfig,
} from "../exchanges";
import { getPaperTakerFeeRate, paperTakerLegFeeUsd } from "../exchanges/paper-fee-rates";
import { paperOrderEngineNotes } from "../exchanges/orders/paper-order-route";
import { withCcxtRateLimitRetries } from "../lib/ccxt-fetch-retry";
import { isSupabaseConfigured, supabase } from "../lib/supabase";
import { fetchTickerFresh } from "./fetch-ticker";
import { installBotFileLogger, appendBotLogFileRaw } from "./bot-file-logger";
import {
  BOT_INIT_MAX_ATTEMPTS,
  BOT_UNSINKABLE_MAX_PROCESS_FATALS,
  BOT_UNSINKABLE_MAX_TICK_FAILURES,
} from "./bot-unsinkable-config";
import {
  BOT_MAX_CONCURRENT_POSITIONS,
  BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION,
  BOT_MAX_RISK_PER_TRADE_CAP,
  INITIAL_BALANCE_USD,
} from "../lib/constants";
import { formatSpotUsd } from "../lib/format-spot-usd";
import { parseWatchSymbolsFromEnv, TRADING_PAIRS } from "../lib/trading-pairs";
import { adxAtEnd, rsiAtEnd, trendEntryStrengthScore } from "./trend-indicators";
import {
  YIELD_TREND_APR,
  YIELD_TREND_CONFIRM_DAYS,
  YIELD_TREND_PEAK_DRAWDOWN_FRAC,
  YIELD_TREND_SYMBOLS,
  YIELD_TREND_WEIGHT,
  runYieldTrendTick,
  type YieldTrendLeg,
  type YieldTrendState,
} from "./yield-trend";
import {
  DELTA_NEUTRAL_SLEEVE,
  DELTA_NEUTRAL_SYMBOLS,
  MIN_APR_THRESHOLD,
  runDeltaNeutralTick,
  type DeltaNeutralLeg,
  type DeltaNeutralState,
} from "./strategies/delta-neutral";
import { DELTA_BOOK_SYMBOL } from "../lib/delta-book";
import { parseBotStatusRow, type BotBlockReason, type BotStatusSymbol } from "../lib/bot-status";
import {
  ethCexInflowGuardConfigLabel,
  evaluateEthCexInflowGuard,
} from "../lib/eth-cex-inflow-guard";
import {
  btcCexInflowGuardConfigLabel,
  evaluateBtcCexInflowGuard,
} from "../lib/btc-cex-inflow-guard";
/**
 * メインループ間隔（ms）。15m/1h スイング向けに既定 60s。`BOT_TICK_INTERVAL_MS` で上書き（15s〜120s にクランプ）。
 */
const INTERVAL_MS = (() => {
  const d = Number.parseInt(process.env.BOT_TICK_INTERVAL_MS ?? "", 10);
  const v = Number.isFinite(d) && d > 0 ? d : 60_000;
  return Math.min(120_000, Math.max(15_000, v));
})();
/** 見送り系 `[WAITING]` の最小間隔。`BOT_WAIT_LOG_MS` で上書き（既定 120s） */
const WAIT_STATUS_LOG_MS = Math.max(
  30_000,
  Number.parseInt(process.env.BOT_WAIT_LOG_MS ?? "", 10) || 120_000
);
/** true のとき Supabase INSERT OK / 取引所 fetchBalance 成功などもログに出す */
const BOT_VERBOSE_LOGS =
  (process.env.BOT_VERBOSE_LOGS ?? "false").trim().toLowerCase() === "true";
/** ティッカー由来の超短期平均（OHLCV 未整備時のフォールバック） */
const HISTORY_LIMIT = 24;

const ALLOWED_OHLCV_TF = new Set(["15m", "30m", "1h", "4h"]);
const BOT_OHLCV_TIMEFRAME = (() => {
  const raw = (
    process.env.BOT_OHLCV_TIMEFRAME ??
    process.env.BOT_STRATEGY_TIMEFRAME ??
    "15m"
  ).trim();
  return (ALLOWED_OHLCV_TF.has(raw) ? raw : "15m") as "15m" | "30m" | "1h" | "4h";
})();

/** OHLCV 再取得の最短間隔（ms）。上位足は既定を長めに */
const BOT_OHLCV_POLL_MS = Math.max(
  5_000,
  Number.parseInt(process.env.BOT_OHLCV_POLL_MS ?? "", 10) ||
    (BOT_OHLCV_TIMEFRAME === "1h" || BOT_OHLCV_TIMEFRAME === "4h" ? 120_000 : 60_000)
);
/** トレンド EMA（パーフェクトオーダー判定） */
const EMA_FAST = 20;
const EMA_SLOW = 50;
/** 順張りフィルター: 確定終値と比較する長期 EMA（本数は OHLCV 取得下限に直結） */
const EMA_TREND_FILTER = Math.min(
  300,
  Math.max(200, Number.parseInt(process.env.BOT_EMA_TREND_PERIOD ?? "", 10) || 200)
);
/** 戦略に必要な最小確定足本数（EMA200 + バッファ） */
const MIN_CLOSED_BARS = Math.max(EMA_SLOW + 5, EMA_TREND_FILTER + 5);
/** OHLCV 取得本数（ccxt limit）。EMA_TREND より十分多く取る */
const OHLCV_BAR_LIMIT = Math.max(
  MIN_CLOSED_BARS + 15,
  Math.min(1500, Number.parseInt(process.env.BOT_OHLCV_BAR_LIMIT ?? "", 10) || 280)
);
/** 損切り参照: 確定足の安値/高値を何本さかのぼるか */
const SWING_LOOKBACK_BARS = Math.max(
  3,
  Math.min(
    30,
    Number.parseInt(process.env.BOT_SWING_LOOKBACK_BARS ?? "", 10) || 8
  )
);
/**
 * 利確は損切り幅（エントリー〜SL）の何倍か。最低 1:1.5（$20 リスク → $30 狙いのイメージ）。
 * `BOT_RR_REWARD_MULT` で上書き可（1.5 未満は 1.5 に切り上げ）。
 */
const RR_REWARD_MULT = Math.max(
  1.5,
  Number.parseFloat(process.env.BOT_RR_REWARD_MULT ?? "") || 1.5
);
/**
 * 含み益がこの割合を超えたら損切を「建値＋往復手数料」側へ引き上げ。
 * `BOT_BREAK_EVEN_UNREALIZED_FRAC`（例 0.015 = 1.5%）。0 で無効。既定 1.5%（旧 0.3% は手数料負けの主因）。
 */
const BREAK_EVEN_UNREALIZED_FRAC = (() => {
  const d = Number.parseFloat(process.env.BOT_BREAK_EVEN_UNREALIZED_FRAC ?? "");
  if (Number.isFinite(d) && d >= 0) return d;
  return 0.015;
})();
/**
 * 利確方向の粗利益率が Taker 片道手数料の何倍以上ならエントリー可（Binance 0.1%×25 = 2.5%）。
 * `BOT_MIN_TP_TO_TAKER_FEE_MULT` で上書き。
 */
const MIN_TP_TO_TAKER_FEE_MULT = Math.max(
  1,
  Number.parseFloat(process.env.BOT_MIN_TP_TO_TAKER_FEE_MULT ?? "25") || 25
);
/** 純損連敗この回数で当日 UTC 新規停止。`BOT_CIRCUIT_LOSS_STREAK`（0=無効、既定 5） */
const CIRCUIT_LOSS_STREAK = (() => {
  const d = Number.parseInt(process.env.BOT_CIRCUIT_LOSS_STREAK ?? "5", 10);
  if (!Number.isFinite(d) || d < 0) return 5;
  return d;
})();
/** ADX 下限。`BOT_MIN_ADX`（0=無効、既定 22） */
const MIN_ADX = (() => {
  const d = Number.parseFloat(process.env.BOT_MIN_ADX ?? "22");
  if (!Number.isFinite(d) || d < 0) return 22;
  return d;
})();
/** ロング RSI 帯。`BOT_RSI_LONG_MIN` / `BOT_RSI_LONG_MAX` */
const RSI_LONG_MIN = Number.parseFloat(process.env.BOT_RSI_LONG_MIN ?? "45") || 45;
const RSI_LONG_MAX = Number.parseFloat(process.env.BOT_RSI_LONG_MAX ?? "70") || 70;
/** ショート RSI 帯。`BOT_RSI_SHORT_MIN` / `BOT_RSI_SHORT_MAX` */
const RSI_SHORT_MIN = Number.parseFloat(process.env.BOT_RSI_SHORT_MIN ?? "30") || 30;
const RSI_SHORT_MAX = Number.parseFloat(process.env.BOT_RSI_SHORT_MAX ?? "55") || 55;
/** 勢いスコア下限。`BOT_MIN_ENTRY_SCORE`（0=無効、既定 55） */
const MIN_ENTRY_SCORE = (() => {
  const d = Number.parseFloat(process.env.BOT_MIN_ENTRY_SCORE ?? "55");
  if (!Number.isFinite(d) || d < 0) return 55;
  return d;
})();
/**
 * ショート新規を許可するか。`BOT_ALLOW_SHORTS`（既定 false）。
 * 実績で 12 ラウンド中 TP 1 件（純損 -$12.6）だったため、既定では停止する。
 */
const ALLOW_SHORTS = (process.env.BOT_ALLOW_SHORTS ?? "false").toLowerCase() === "true";
/**
 * エントリー時に許容する EMA20 からの最大乖離（割合）。
 * `BOT_MAX_EMA20_STRETCH_FRAC`（0=無効、既定 0.008 = 0.8%）。
 * 伸び切った所への飛び乗り（＝押し戻しで即 SL）を防ぐ。
 */
const MAX_EMA20_STRETCH_FRAC = (() => {
  const d = Number.parseFloat(process.env.BOT_MAX_EMA20_STRETCH_FRAC ?? "0.008");
  if (!Number.isFinite(d) || d < 0) return 0.008;
  return d;
})();
/**
 * パーフェクトオーダー成立から何本以内の確定足ならエントリー可か（シグナル鮮度）。
 * `BOT_MAX_SIGNAL_AGE_BARS`（0=無効、既定 6）。
 * 「状態」ではなく「発生イベント」に近づけ、トレンド終盤での参加を避ける。
 */
const MAX_SIGNAL_AGE_BARS = (() => {
  const d = Number.parseInt(process.env.BOT_MAX_SIGNAL_AGE_BARS ?? "6", 10);
  if (!Number.isFinite(d) || d < 0) return 6;
  return d;
})();
/** 履歴に quantity が無い行のフォールバック数量 */
const DEFAULT_POSITION_QTY = 1;
/**
 * 1 トレードに割り当てる現金の割合（0–1）。例: 0.2 = 残高の 20% 相当の名目で現物を買う。
 * `BOT_RISK_PER_TRADE` で指定（既定 0.05 = 5%）。上限 1、下限 0.0001。
 */
const BOT_RISK_PER_TRADE = (() => {
  const d = Number.parseFloat(process.env.BOT_RISK_PER_TRADE ?? "");
  const v = Number.isFinite(d) && d > 0 ? d : 0.05;
  return Math.min(1, Math.max(0.0001, v));
})();
/** 1 トレードあたりの名目は BOT_RISK_PER_TRADE と `constants` の上限の小さい方 */
const effectiveRiskFraction = Math.min(
  BOT_RISK_PER_TRADE,
  BOT_MAX_RISK_PER_TRADE_CAP
);

function roundCryptoQty(q: number): number {
  if (!Number.isFinite(q) || q <= 0) return 0;
  if (q >= 1_000_000) return Math.floor(q);
  if (q >= 1) return Math.floor(q * 1e6) / 1e6;
  return Math.floor(q * 1e8) / 1e8;
}

/**
 * 現物ロング: 名目 = 現金 × riskFraction を目標にし、手数料込みで残高を超えないよう数量をクランプ。
 * 戻り値の positionSizePct はエントリー直前現金に対する名目元本の百分率（記録用）。
 */
function computeSpotOrderQtyUsdNotional(params: {
  cashUsd: number;
  price: number;
  takerRate: number;
  riskFraction: number;
}): { qty: number; positionSizePct: number } {
  const { cashUsd, price, takerRate, riskFraction } = params;
  if (!(cashUsd > 0 && price > 0 && riskFraction > 0)) {
    return { qty: 0, positionSizePct: 0 };
  }
  const targetNotional = cashUsd * riskFraction;
  const maxQtyByRisk = targetNotional / price;
  const maxQtyByBalance = cashUsd / (price * (1 + takerRate));
  const qtyRaw = Math.min(maxQtyByRisk, maxQtyByBalance);
  const qty = roundCryptoQty(qtyRaw);
  if (!(qty > 0)) return { qty: 0, positionSizePct: 0 };
  const notional = qty * price;
  const positionSizePct = (notional / cashUsd) * 100;
  return { qty, positionSizePct };
}
/**
 * 決済後、次の新規シグナルまで待つ時間（ms）。
 * `BOT_ENTRY_COOLDOWN_MS`（未設定は 60 分、下限 15 分・上限 12 時間）。
 */
const TRADE_COOLDOWN_MS = (() => {
  const defaultMs = 60 * 60 * 1000;
  const parsed = Number.parseInt(process.env.BOT_ENTRY_COOLDOWN_MS ?? "", 10);
  const raw = Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMs;
  return Math.min(12 * 60 * 60 * 1000, Math.max(15 * 60 * 1000, raw));
})();
const TRADE_COOLDOWN_LABEL = (() => {
  const m = Math.round(TRADE_COOLDOWN_MS / 60_000);
  return m >= 60 ? `${(m / 60).toFixed(m % 60 === 0 ? 0 : 1)}h` : `${m}m`;
})();

const TICKER_TIMEOUT_MS = Math.max(
  3_000,
  Number.parseInt(process.env.CCXT_TICKER_TIMEOUT_MS ?? "30000", 10) || 30_000
);
const TICKER_MAX_RETRIES = Math.min(
  8,
  Math.max(1, Number.parseInt(process.env.CCXT_TICKER_MAX_RETRIES ?? "3", 10) || 3)
);
const PAPER_TRADE_ONLY = (process.env.PAPER_TRADE_ONLY ?? "true").toLowerCase() === "true";
/**
 * 未指定と `yield_trend`、および `delta_neutral` は日足 EMA200 に加えて別ペーパーの両建て。
 * `swing` だけが従来の時間足。両建てを選んでも日足の建玉は閉じない。
 */
const BOT_STRATEGY_MODE = (() => {
  const raw = (process.env.BOT_STRATEGY ?? "yield_trend").trim().toLowerCase();
  if (raw === "swing") return "swing" as const;
  if (raw === "delta_neutral") return "delta_neutral" as const;
  return "yield_trend" as const;
})();

const BOT_DELTA_NEUTRAL_ENABLED = (() => {
  const raw = (process.env.BOT_DELTA_NEUTRAL_ENABLED ?? "false").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
})();

/** 1 トレードあたりの最大許容グロス損（USD）。軍資金の 1% 固定 → 成行の強制損切り閾値 */
const MAX_GROSS_LOSS_USD_PER_TRADE = INITIAL_BALANCE_USD * 0.01;

function utcCalendarDayIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * 新規エントリーを許可する銘柄。既定は BTC/SOL/ETH のみ（ZEC は監視のみ）。
 * `BOT_TRADE_SYMBOLS` を "BTC/USDT,ETH/USDT" のように指定すると、その一覧で上書き。
 */
const BOT_TRADABLE_SYMBOLS = (() => {
  const raw = process.env.BOT_TRADE_SYMBOLS?.trim();
  const base = [TRADING_PAIRS.BTC, TRADING_PAIRS.SOL, TRADING_PAIRS.ETH];
  const list =
    raw && raw.length > 0
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : base;
  return new Set<string>(list);
})();

/** 終値系列上の EMA（endIdx までの棒を使用） */
function emaAtEnd(closes: readonly number[], endIdx: number, period: number): number | null {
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

function swingLowInRange(
  lows: readonly number[],
  lastClosedIdx: number,
  lookback: number
): number | null {
  const start = Math.max(0, lastClosedIdx - lookback + 1);
  let mn = Infinity;
  for (let i = start; i <= lastClosedIdx; i++) {
    const v = lows[i];
    if (Number.isFinite(v) && v > 0) mn = Math.min(mn, v);
  }
  return mn === Infinity ? null : mn;
}

function swingHighInRange(
  highs: readonly number[],
  lastClosedIdx: number,
  lookback: number
): number | null {
  const start = Math.max(0, lastClosedIdx - lookback + 1);
  let mx = -Infinity;
  for (let i = start; i <= lastClosedIdx; i++) {
    const v = highs[i];
    if (Number.isFinite(v) && v > 0) mx = Math.max(mx, v);
  }
  return mx === -Infinity ? null : mx;
}

type SwingBracket = {
  sl: number;
  tp: number;
  stopLossPct: number;
  takeProfitPct: number;
};

/** ロング: SL=直近安値、TP=エントリーから損切り幅の RR_REWARD_MULT 倍 */
function buildLongBracket(entry: number, slRaw: number): SwingBracket | null {
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(slRaw) || slRaw >= entry) {
    return null;
  }
  const risk = entry - slRaw;
  if (!(risk > 0)) return null;
  const tp = entry + RR_REWARD_MULT * risk;
  return {
    sl: slRaw,
    tp,
    stopLossPct: (risk / entry) * 100,
    takeProfitPct: ((tp - entry) / entry) * 100,
  };
}

/** ショート: SL=直近高値、TP=エントリーから損切り幅の RR_REWARD_MULT 倍 */
function buildShortBracket(entry: number, slRaw: number): SwingBracket | null {
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(slRaw) || slRaw <= entry) {
    return null;
  }
  const risk = slRaw - entry;
  if (!(risk > 0)) return null;
  const tp = entry - RR_REWARD_MULT * risk;
  return {
    sl: slRaw,
    tp,
    stopLossPct: (risk / entry) * 100,
    takeProfitPct: ((entry - tp) / entry) * 100,
  };
}

/**
 * スイング由来の SL が広すぎるとき、グロス損失が `maxLossUsd` を超えないよう SL を建値側へ寄せ、
 * TP は `RR_REWARD_MULT` で再計算する。
 */
function clampSwingBracketToMaxGrossUsdLoss(
  side: "LONG" | "SHORT",
  entry: number,
  bracket: SwingBracket,
  qty: number,
  maxLossUsd: number
): SwingBracket | null {
  if (!(qty > 0 && entry > 0 && maxLossUsd > 0)) return bracket;
  if (side === "LONG") {
    const riskUsd = (entry - bracket.sl) * qty;
    if (riskUsd <= maxLossUsd + 1e-6) return bracket;
    const newSl = entry - maxLossUsd / qty;
    if (!(newSl > 0 && newSl < entry)) return null;
    return buildLongBracket(entry, newSl);
  }
  const riskUsd = (bracket.sl - entry) * qty;
  if (riskUsd <= maxLossUsd + 1e-6) return bracket;
  const newSl = entry + maxLossUsd / qty;
  if (!(newSl > entry)) return null;
  return buildShortBracket(entry, newSl);
}

/** 利確の粗利益率が「Taker 片道 × 倍数」以上か（手数料負け回避フィルター） */
function grossTpMeetsFeeFloor(
  side: "LONG" | "SHORT",
  entry: number,
  tp: number,
  takerLegRate: number,
  mult: number
): boolean {
  if (!Number.isFinite(entry) || entry <= 0) return false;
  const minGross = mult * takerLegRate;
  if (side === "LONG") {
    return (tp - entry) / entry >= minGross;
  }
  return (entry - tp) / entry >= minGross;
}

/** DB 復元直後など、スイングが建値と矛盾するときの仮ブラケット（RR 1:利確幅は `RR_REWARD_MULT`） */
function fallbackBracketForRestore(side: "LONG" | "SHORT", entry: number): SwingBracket {
  if (side === "LONG") {
    const sl = entry * (1 - 0.005);
    const b = buildLongBracket(entry, sl);
    if (b) return b;
  } else {
    const sl = entry * (1 + 0.005);
    const b = buildShortBracket(entry, sl);
    if (b) return b;
  }
  const slLong = entry * (1 - 0.005);
  return {
    sl: slLong,
    tp: entry + RR_REWARD_MULT * (entry - slLong),
    stopLossPct: 0.5,
    takeProfitPct: 1.0,
  };
}

/**
 * 確定足ベースのシグナル（エントリーはティッカー、SL は確定足のスイング）。
 * パーフェクトオーダー: ロング 終値>EMA20>EMA50、ショート 終値<EMA20<EMA50。
 * 長期 EMA（既定200本）: 終値がその上ならショート不可・下ならロング不可（順張りフィルター）。
 */
function evaluateSwingTrendSignal(params: {
  closes: readonly number[];
  highs: readonly number[];
  lows: readonly number[];
  lastClosedIdx: number;
  lookback: number;
}): {
  perfectLong: boolean;
  perfectShort: boolean;
  closedClose: number | null;
  ema20: number | null;
  ema50: number | null;
  emaTrend: number | null;
  /** 終値が長期 EMA より上 → ショート禁止 */
  trendBlocksShort: boolean;
  /** 終値が長期 EMA より下 → ロング禁止 */
  trendBlocksLong: boolean;
  swingLowForLong: number | null;
  swingHighForShort: number | null;
  /** 確定終値の EMA20 からの乖離（符号付き割合）。EMA 未確定なら null */
  ema20StretchFrac: number | null;
  /**
   * パーフェクトオーダーが連続成立している確定足の本数。
   * 1 = 直近足で初成立（最も鮮度が高い）。不成立なら null。
   */
  perfectLongAgeBars: number | null;
  perfectShortAgeBars: number | null;
} {
  const { closes, highs, lows, lastClosedIdx, lookback } = params;
  const closedClose =
    lastClosedIdx >= 0 && lastClosedIdx < closes.length ? closes[lastClosedIdx] : null;
  const ema20 = emaAtEnd(closes, lastClosedIdx, EMA_FAST);
  const ema50 = emaAtEnd(closes, lastClosedIdx, EMA_SLOW);
  const emaTrend = emaAtEnd(closes, lastClosedIdx, EMA_TREND_FILTER);

  let perfectLong = false;
  let perfectShort = false;
  if (
    closedClose !== null &&
    ema20 !== null &&
    ema50 !== null &&
    Number.isFinite(closedClose) &&
    closedClose > 0
  ) {
    perfectLong = closedClose > ema20 && ema20 > ema50;
    perfectShort = closedClose < ema20 && ema20 < ema50;
  }

  const trendBlocksShort =
    closedClose !== null &&
    emaTrend !== null &&
    Number.isFinite(closedClose) &&
    closedClose > emaTrend;
  const trendBlocksLong =
    closedClose !== null &&
    emaTrend !== null &&
    Number.isFinite(closedClose) &&
    closedClose < emaTrend;

  const swingLowForLong = perfectLong ? swingLowInRange(lows, lastClosedIdx, lookback) : null;
  const swingHighForShort = perfectShort
    ? swingHighInRange(highs, lastClosedIdx, lookback)
    : null;

  const ema20StretchFrac =
    closedClose !== null && ema20 !== null && ema20 > 0
      ? (closedClose - ema20) / ema20
      : null;

  /** 直近足から過去へ遡り、同じ向きのパーフェクトオーダーが何本続いているかを数える */
  const countPerfectAge = (side: "LONG" | "SHORT"): number | null => {
    const active = side === "LONG" ? perfectLong : perfectShort;
    if (!active) return null;
    /** 打ち切り本数。鮮度判定に必要な範囲＋1 本だけ見れば足りる */
    const limit = MAX_SIGNAL_AGE_BARS > 0 ? MAX_SIGNAL_AGE_BARS + 1 : 1;
    let age = 0;
    for (let i = lastClosedIdx; i >= 0 && age < limit; i -= 1) {
      const c = closes[i];
      const f = emaAtEnd(closes, i, EMA_FAST);
      const s = emaAtEnd(closes, i, EMA_SLOW);
      if (c === undefined || f === null || s === null || !Number.isFinite(c) || c <= 0) break;
      const held = side === "LONG" ? c > f && f > s : c < f && f < s;
      if (!held) break;
      age += 1;
    }
    return age > 0 ? age : null;
  };

  return {
    perfectLong,
    perfectShort,
    closedClose,
    ema20,
    ema50,
    emaTrend,
    trendBlocksShort,
    trendBlocksLong,
    swingLowForLong,
    swingHighForShort,
    ema20StretchFrac,
    perfectLongAgeBars: countPerfectAge("LONG"),
    perfectShortAgeBars: countPerfectAge("SHORT"),
  };
}

/**
 * 取引所の fetchBalance は診断ログのみ。失敗・0 残高でもペーパーの現金は DB の仮想残高を上書きしない。
 */
async function probeExchangeBalanceWithoutMutatingPaperCash(exchange: Exchange): Promise<void> {
  try {
    const bal = await exchange.fetchBalance();
    const usdtFree =
      (bal as { USDT?: { free?: unknown }; free?: Record<string, unknown> }).USDT?.free ??
      (bal as { free?: Record<string, unknown> }).free?.USDT;
    const n = typeof usdtFree === "string" ? Number(usdtFree) : Number(usdtFree);
    if (BOT_VERBOSE_LOGS) {
      console.log(
        `[BOT EXCHANGE BALANCE] fetchBalance OK（参考のみ・ペーパー現金は DB 優先）USDT free≈${
          Number.isFinite(n) ? n.toFixed(4) : String(usdtFree ?? "n/a")
        }`
      );
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(
      `[BOT EXCHANGE BALANCE] fetchBalance 失敗（${msg}）→ 仮想残高は Supabase balances のみ継続`
    );
  }
}

/**
 * PAPER_TRADE_ONLY 時は API キー不要でシミュレーション継続。
 * キーが無い場合は ccxt が公開エンドポイントのみ使用（ティッカー/OHLCV で仮想約定）。
 * 実注文はコード上禁止のまま。
 */
function exchangeConfigForPaperMode(config: CcxtExchangeEnvConfig): CcxtExchangeEnvConfig {
  return config;
}

async function safeLoadLatestBalance(defaultBalance: number): Promise<number> {
  try {
    return await loadLatestBalance(defaultBalance);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[BOT BALANCE WARNING] failed to load balance: ${msg}`);
    return defaultBalance;
  }
}

type TradeSide = "BUY" | "SELL" | "SHORT" | "COVER";
type PositionType = "LONG" | "SHORT" | null;
type RestoredPosition = {
  positionType: PositionType;
  entryPrice: number | null;
  quantity: number | null;
};
type TradeInsert = {
  side: TradeSide;
  symbol: string;
  price: number;
  averageprice: number;
  triggerprice: number;
  pnl: number | null;
  fee: number | null;
  net_pnl: number | null;
  quantity: number;
  position_size_pct: number | null;
  istest: boolean;
  executedat: string;
};

type BalanceInsert = {
  balance: number;
  reason: string;
  side: TradeSide | null;
  price: number | null;
  executedat: string;
};

async function insertTrade(params: {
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
}) {
  if (!isSupabaseConfigured || !supabase) {
    console.error(
      "[SUPABASE INSERT ERROR] Supabase is not configured. Check .env.local values."
    );
    return false;
  }

  const tradeRow: TradeInsert = {
    side: params.side,
    symbol: params.symbol,
    price: params.price,
    averageprice: params.averagePrice,
    triggerprice: params.triggerPrice,
    pnl: params.netPnl ?? params.pnl,
    fee: params.fee,
    net_pnl: params.netPnl,
    quantity: params.quantity,
    position_size_pct: params.positionSizePct,
    istest: params.isTest,
    executedat: params.executedAt,
  };

  const { error } = await supabase.from("trades").insert(tradeRow);

  if (error) {
    console.error("[SUPABASE INSERT ERROR]", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
      payload: params,
    });
    return false;
  }

  if (BOT_VERBOSE_LOGS) {
    console.log(
      `[SUPABASE INSERT OK] side=${params.side} symbol=${params.symbol} price=${formatSpotUsd(params.price)}`
    );
  }
  return true;
}

/**
 * ボットの待機理由スナップショットを `bot_status`（単一行）へ上書き保存する。
 * ダッシュボードが「なぜノーポジションか」を表示するために読む。
 * テーブル未作成でも運用は止めないため、失敗は一度だけ警告して以後は黙る。
 */
let botStatusWriteWarned = false;
async function upsertBotStatus(payload: {
  symbols: BotStatusSymbol[];
  globalBlock: string | null;
}): Promise<void> {
  if (!isSupabaseConfigured || !supabase) return;

  let symbols = payload.symbols;
  if (!symbols.some((s) => s.symbol === DELTA_BOOK_SYMBOL)) {
    const kept = await readDeltaBookSymbol();
    if (kept) symbols = [...symbols, kept];
  }

  const { error } = await supabase.from("bot_status").upsert(
    {
      id: 1,
      symbols,
      global_block: payload.globalBlock,
      updatedat: new Date().toISOString(),
    },
    { onConflict: "id" }
  );

  if (error && !botStatusWriteWarned) {
    botStatusWriteWarned = true;
    console.warn(
      `[BOT STATUS] bot_status の更新に失敗しました（ダッシュボードの理由表示のみ影響、売買は継続）: ${error.message}` +
        ` — supabase/migrations/20260829100000_bot_status_entry_reasons.sql を適用してください`
    );
  }
}

/** 日足の状態書き込みが、別ペーパーのスナップショットを消さないようにする */
async function readDeltaBookSymbol(): Promise<BotStatusSymbol | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  const { data, error } = await supabase
    .from("bot_status")
    .select("symbols")
    .eq("id", 1)
    .maybeSingle();
  if (error || !data) return null;
  return (
    parseBotStatusRow({ symbols: data.symbols })?.symbols.find(
      (s) => s.symbol === DELTA_BOOK_SYMBOL
    ) ?? null
  );
}

/** ペーパー現金の唯一のソース。取引所 fetchBalance の成否に依存しない。 */
async function loadLatestBalance(defaultBalance: number): Promise<number> {
  if (!isSupabaseConfigured || !supabase) {
    return defaultBalance;
  }

  const { data, error } = await supabase
    .from("balances")
    .select("balance")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("[SUPABASE BALANCE LOAD ERROR]", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
    });
    return defaultBalance;
  }

  if (!data || typeof data.balance !== "number") {
    return defaultBalance;
  }

  return data.balance;
}

async function insertBalance(row: BalanceInsert) {
  if (!isSupabaseConfigured || !supabase) {
    console.error(
      "[SUPABASE BALANCE INSERT ERROR] Supabase is not configured. Check .env.local values."
    );
    return false;
  }

  const { error } = await supabase.from("balances").insert(row);
  if (error) {
    console.error("[SUPABASE BALANCE INSERT ERROR]", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
      payload: row,
    });
    return false;
  }

  if (BOT_VERBOSE_LOGS) {
    console.log(
      `[SUPABASE BALANCE INSERT OK] balance=${row.balance.toFixed(2)} reason=${row.reason}`
    );
  }
  return true;
}

async function loadPnlBaselineAt(): Promise<string | null> {
  if (!isSupabaseConfigured || !supabase) {
    return null;
  }
  const { data, error } = await supabase
    .from("bot_settings")
    .select("pnl_baseline_at")
    .eq("id", 1)
    .maybeSingle();
  if (error) {
    console.error("[SUPABASE PNL BASELINE LOAD ERROR]", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
    });
    return null;
  }
  const raw = (data as { pnl_baseline_at?: unknown } | null)?.pnl_baseline_at;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw.trim();
  }
  return null;
}

async function safeLoadPnlBaselineAt(): Promise<string | null> {
  try {
    return await loadPnlBaselineAt();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[BOT CONFIG WARNING] failed to load pnl_baseline_at: ${msg}`);
    return null;
  }
}

async function loadOpenPositionForPair(
  pairSymbol: string,
  pnlBaselineAtIso: string | null
): Promise<RestoredPosition> {
  if (!isSupabaseConfigured || !supabase) {
    return { positionType: null, entryPrice: null, quantity: null };
  }
  let q = supabase
    .from("trades")
    .select("*")
    .eq("symbol", pairSymbol)
    .order("executedat", { ascending: true })
    .order("id", { ascending: true })
    .limit(2000);
  if (pnlBaselineAtIso) {
    q = q.gte("executedat", pnlBaselineAtIso);
  }
  const { data, error } = await q;

  if (error) {
    console.error("[SUPABASE POSITION LOAD ERROR]", {
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
    });
    return { positionType: null, entryPrice: null, quantity: null };
  }

  let positionType: PositionType = null;
  let entryPrice: number | null = null;
  let quantity: number | null = null;
  for (const row of data ?? []) {
    const side = String((row as { side?: unknown }).side ?? "").toUpperCase();
    const price = Number((row as { price?: unknown }).price);
    const rowQty = Number((row as { quantity?: unknown }).quantity);
    const qSafe =
      Number.isFinite(rowQty) && rowQty > 0 ? rowQty : DEFAULT_POSITION_QTY;
    if (!Number.isFinite(price) || price <= 0) continue;
    if (side === "BUY") {
      positionType = "LONG";
      entryPrice = price;
      quantity = qSafe;
      continue;
    }
    if (side === "SHORT") {
      positionType = "SHORT";
      entryPrice = price;
      quantity = qSafe;
      continue;
    }
    if (side === "SELL" && positionType === "LONG") {
      positionType = null;
      entryPrice = null;
      quantity = null;
      continue;
    }
    if (side === "COVER" && positionType === "SHORT") {
      positionType = null;
      entryPrice = null;
      quantity = null;
    }
  }
  return { positionType, entryPrice, quantity };
}

async function safeLoadOpenPositionForPair(
  pairSymbol: string,
  pnlBaselineAtIso: string | null
): Promise<RestoredPosition> {
  try {
    return await loadOpenPositionForPair(pairSymbol, pnlBaselineAtIso);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[BOT POSITION WARNING] failed to restore position: ${msg}`);
    return { positionType: null, entryPrice: null, quantity: null };
  }
}

/** スロットル用の 1 行（run-bot のターミナル向け） */
function buildWaitingStatusLine(params: {
  symbol: string;
  lastPrice: number;
  cashBalance: number;
  positionType: PositionType;
  entryPrice: number | null;
  openSlPrice: number | null;
  openTpPrice: number | null;
  closesLen: number;
  ohlcvBarsOk: boolean;
  ohlcvLastFetchError: string | null;
  perfectLong: boolean;
  perfectShort: boolean;
  entryCooldownActive: boolean;
  lastClosedAtMs: number | null;
  nowMs: number;
  entryBlockedByFeeFloor: boolean;
  entryBlockedInvalidBracket: boolean;
  entryBlockedMaxSymbols?: boolean;
  entryBlockedPortfolio?: boolean;
  entryBlockedBtcRegime?: boolean;
  entryBlockedTrendFilter?: boolean;
  entryBlockedCircuitBreaker?: boolean;
  entryBlockedByTradableList?: boolean;
  entryBlockedQuality?: boolean;
  entryBlockedCexInflow?: boolean;
}): string {
  const {
    symbol,
    lastPrice,
    cashBalance,
    positionType,
    entryPrice,
    openSlPrice,
    openTpPrice,
    closesLen,
    ohlcvBarsOk,
    ohlcvLastFetchError,
    perfectLong,
    perfectShort,
    entryCooldownActive,
    lastClosedAtMs,
    nowMs,
    entryBlockedByFeeFloor,
    entryBlockedInvalidBracket,
    entryBlockedMaxSymbols = false,
    entryBlockedPortfolio = false,
    entryBlockedBtcRegime = false,
    entryBlockedTrendFilter = false,
    entryBlockedCircuitBreaker = false,
    entryBlockedByTradableList = false,
    entryBlockedQuality = false,
    entryBlockedCexInflow = false,
  } = params;

  if (!ohlcvBarsOk) {
    const err = ohlcvLastFetchError ? ` fetchError=${ohlcvLastFetchError}` : "";
    return `[WAITING] OHLCV 未準備（closes=${closesLen}, 要≥${MIN_CLOSED_BARS}）${err} · ${symbol} 価格≈${formatSpotUsd(lastPrice)} 残高=$${cashBalance.toFixed(2)}`;
  }

  if (positionType === null && entryCooldownActive && lastClosedAtMs !== null) {
    const remainingMs = Math.max(0, TRADE_COOLDOWN_MS - (nowMs - lastClosedAtMs));
    const remH = Math.floor(remainingMs / 3_600_000);
    const remMin = Math.floor((remainingMs % 3_600_000) / 60_000);
    const remSec = Math.floor((remainingMs % 60_000) / 1000);
    const remLabel =
      remH > 0
        ? `${remH}h ${remMin}m`
        : remMin > 0
          ? `${remMin}m ${remSec}s`
          : `${remSec}s`;
    return `[WAITING] 決済後クールダウン 残り ${remLabel}（設定 ${TRADE_COOLDOWN_LABEL}） · ${symbol} ${formatSpotUsd(lastPrice)}`;
  }

  if (positionType === null) {
    const sig = `パーフェクトL=${perfectLong} S=${perfectShort}`;
    const filt = [
      entryBlockedByFeeFloor ? "粗利が手数料×閾値未満" : "",
      entryBlockedInvalidBracket ? "スイングSL/TPが価格と不成立" : "",
      entryBlockedMaxSymbols ? `同時建て上限（${BOT_MAX_CONCURRENT_POSITIONS}銘柄）` : "",
      entryBlockedPortfolio
        ? `合計名目上限（${BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION * 100}%）`
        : "",
      entryBlockedBtcRegime ? "BTC地合い（アルトロング見送り）" : "",
      entryBlockedTrendFilter ? "EMA長期トレンド逆行" : "",
      entryBlockedCircuitBreaker
        ? CIRCUIT_LOSS_STREAK > 0
          ? `${CIRCUIT_LOSS_STREAK}連敗サーキット（本日UTC停止）`
          : "サーキット（本日UTC停止）"
        : "",
      entryBlockedByTradableList ? "BOT_TRADE_SYMBOLS 対象外" : "",
      entryBlockedQuality ? "ADX/RSI/スコア/EMA20乖離/鮮度のいずれか不足" : "",
      entryBlockedCexInflow
        ? "ETH: 大口→CEX流入が強くロング見送り"
        : "",
      !ALLOW_SHORTS && perfectShort ? "ショート新規は停止中（BOT_ALLOW_SHORTS）" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const filtSuffix = filt ? ` | 見送り: ${filt}` : "";
    return `[WAITING] シグナル待ち — ${sig}${filtSuffix} · ${symbol} 残高=$${cashBalance.toFixed(2)}`;
  }

  if (
    positionType === "LONG" &&
    entryPrice !== null &&
    openSlPrice !== null &&
    openTpPrice !== null
  ) {
    const gapTp = Math.max(0, openTpPrice - lastPrice);
    const gapSl = Math.max(0, lastPrice - openSlPrice);
    return `[WAITING] ロング保有 建値=${formatSpotUsd(entryPrice)} 現在=${formatSpotUsd(lastPrice)} 利確=${formatSpotUsd(openTpPrice)}（あと${formatSpotUsd(gapTp)}） 損切=${formatSpotUsd(openSlPrice)}（あと${formatSpotUsd(gapSl)}） 残高=$${cashBalance.toFixed(2)}`;
  }

  if (
    positionType === "SHORT" &&
    entryPrice !== null &&
    openSlPrice !== null &&
    openTpPrice !== null
  ) {
    const gapTp = Math.max(0, lastPrice - openTpPrice);
    const gapSl = Math.max(0, openSlPrice - lastPrice);
    return `[WAITING] ショート保有 建値=${formatSpotUsd(entryPrice)} 現在=${formatSpotUsd(lastPrice)} 利確=${formatSpotUsd(openTpPrice)}（あと${formatSpotUsd(gapTp)}） 損切=${formatSpotUsd(openSlPrice)}（あと${formatSpotUsd(gapSl)}） 残高=$${cashBalance.toFixed(2)}`;
  }

  return `[WAITING] ${symbol} 価格=${formatSpotUsd(lastPrice)} 残高=$${cashBalance.toFixed(2)} ポジ=${positionType ?? "なし"}`;
}

type SymbolLeg = {
  positionType: PositionType;
  entryPrice: number | null;
  positionQty: number;
  openSlPrice: number | null;
  openTpPrice: number | null;
  /** 当該シンボルで決済した時刻（銘柄別クールダウン） */
  lastClosedAtMs: number | null;
  /** 含み益が閾値超え後に SL を建値へ移動済み */
  breakEvenArmed: boolean;
  priceHistory: number[];
  lastOhlcvFetchAt: number;
  cachedOhlcv: number[][];
  ohlcvLastFetchError: string | null;
};

function defaultSymbolLeg(): SymbolLeg {
  return {
    positionType: null,
    entryPrice: null,
    positionQty: DEFAULT_POSITION_QTY,
    openSlPrice: null,
    openTpPrice: null,
    lastClosedAtMs: null,
    breakEvenArmed: false,
    priceHistory: [],
    lastOhlcvFetchAt: 0,
    cachedOhlcv: [],
    ohlcvLastFetchError: null,
  };
}

/** SOL/ZEC のロングのみ BTC 地合いフィルター対象（ETH/BTC は除外） */
const ALT_SYMBOLS_BTC_LONG_FILTER: readonly string[] = [
  TRADING_PAIRS.SOL,
  TRADING_PAIRS.ZEC,
];

function isAltSymbolForBtcLongFilter(sym: string): boolean {
  const t = sym.trim();
  return ALT_SYMBOLS_BTC_LONG_FILTER.includes(t);
}

/** BTC 確定終値が EMA20 以下なら下落トレンド → アルトの新規ロング不可 */
function btcAllowsAltLongFromBtcLeg(btcLeg: SymbolLeg | undefined): boolean {
  if (!btcLeg) return true;
  const { closes, ohlcvBarsOk, lastClosedIdx } = ohlcvDerivedFromCache(btcLeg.cachedOhlcv);
  if (!ohlcvBarsOk || lastClosedIdx < 0 || lastClosedIdx >= closes.length) return true;
  const ema20 = emaAtEnd(closes, lastClosedIdx, EMA_FAST);
  const cc = closes[lastClosedIdx];
  if (ema20 === null || !Number.isFinite(cc) || cc <= 0) return true;
  return cc > ema20;
}

type PlannedEntry = {
  sym: string;
  side: "LONG" | "SHORT";
  score: number;
  lastPrice: number;
  ctxAvg: number;
  bracket: SwingBracket;
};

function deployedEntryNotionalUsd(legs: Map<string, SymbolLeg>): number {
  let n = 0;
  for (const st of legs.values()) {
    if (st.positionType !== null && st.entryPrice !== null && st.entryPrice > 0) {
      n += st.positionQty * st.entryPrice;
    }
  }
  return n;
}

function openPositionSymbolCount(legs: Map<string, SymbolLeg>): number {
  let c = 0;
  for (const st of legs.values()) {
    if (st.positionType !== null) c += 1;
  }
  return c;
}

function roughEquityUsd(
  cash: number,
  legs: Map<string, SymbolLeg>,
  marks: Record<string, number>
): number {
  let v = cash;
  for (const [sym, st] of legs) {
    if (st.positionType === null || st.entryPrice === null) continue;
    const mark = marks[sym] ?? st.entryPrice;
    if (st.positionType === "LONG") {
      v += st.positionQty * (mark - st.entryPrice);
    } else {
      v += st.positionQty * (st.entryPrice - mark);
    }
  }
  return v;
}

function marketMinAmount(exchange: Exchange, sym: string): number {
  const m = exchange.markets[sym];
  const min = m?.limits?.amount?.min;
  return typeof min === "number" && Number.isFinite(min) && min > 0 ? min : 0;
}

function amountToQtyFloat(exchange: Exchange, sym: string, qty: number): number {
  try {
    const s = exchange.amountToPrecision(sym, qty);
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function ohlcvDerivedFromCache(cachedOhlcv: number[][]): {
  closes: number[];
  highs: number[];
  lows: number[];
  n: number;
  ohlcvBarsOk: boolean;
  lastClosedIdx: number;
} {
  const closes: number[] = [];
  const highs: number[] = [];
  const lows: number[] = [];
  for (const row of cachedOhlcv) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || c <= 0 || h < l) {
      continue;
    }
    highs.push(h);
    lows.push(l);
    closes.push(c);
  }
  const n = closes.length;
  const ohlcvBarsOk = n >= MIN_CLOSED_BARS;
  const lastClosedIdx = n >= 2 ? n - 2 : -1;
  return { closes, highs, lows, n, ohlcvBarsOk, lastClosedIdx };
}

/** ポートフォリオの残り名目枠・取引所最小数量・amountToPrecision を適用 */
function applyQtyPrecisionAndMin(
  exchange: Exchange,
  sym: string,
  qtyIn: number,
  lastPrice: number,
  paperTakerRate: number,
  cashBalance: number,
  headroomNotionalUsd: number
): { qty: number; positionSizePct: number } {
  let q = roundCryptoQty(qtyIn);
  if (!(lastPrice > 0)) return { qty: 0, positionSizePct: 0 };
  const headCapQty = headroomNotionalUsd / lastPrice;
  q = roundCryptoQty(Math.min(q, headCapQty));
  const minAmt = marketMinAmount(exchange, sym);
  if (minAmt > 0 && q > 0 && q < minAmt) {
    const needCash = minAmt * lastPrice * (1 + paperTakerRate);
    const needNotional = minAmt * lastPrice;
    if (needCash <= cashBalance && needNotional <= headroomNotionalUsd + 1e-8) {
      q = minAmt;
    } else {
      q = 0;
    }
  }
  q = amountToQtyFloat(exchange, sym, q);
  if (!(q > 0) || !(cashBalance > 0)) return { qty: 0, positionSizePct: 0 };
  const notional = q * lastPrice;
  const positionSizePct = (notional / cashBalance) * 100;
  return { qty: q, positionSizePct };
}

const globalUnsinkable = globalThis as typeof globalThis & { __botUnsinkableShip?: boolean };

function registerUnsinkableShipGuards(): void {
  if (globalUnsinkable.__botUnsinkableShip) return;
  globalUnsinkable.__botUnsinkableShip = true;

  let processFatalCount = 0;
  const onProcessFatal = (kind: string, err: unknown) => {
    processFatalCount += 1;
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    console.error(
      `[BOT UNSINKABLE] ${kind} (${processFatalCount}/${BOT_UNSINKABLE_MAX_PROCESS_FATALS})\n${msg}`
    );
    appendBotLogFileRaw(`[BOT UNSINKABLE] ${kind} (${processFatalCount}/${BOT_UNSINKABLE_MAX_PROCESS_FATALS}) ${msg}`);
    if (processFatalCount >= BOT_UNSINKABLE_MAX_PROCESS_FATALS) {
      const fin = `[BOT UNSINKABLE] max process fatal events (${BOT_UNSINKABLE_MAX_PROCESS_FATALS}) reached — exiting with code 1`;
      console.error(fin);
      appendBotLogFileRaw(fin);
      process.exit(1);
    }
  };

  process.on("uncaughtException", (e) => {
    onProcessFatal("uncaughtException", e);
  });
  process.on("unhandledRejection", (reason) => {
    onProcessFatal("unhandledRejection", reason);
  });
}

export function startBot() {
  installBotFileLogger(process.env.BOT_LOG_FILE?.trim() ?? "");
  registerUnsinkableShipGuards();

  if (!PAPER_TRADE_ONLY) {
    throw new Error(
      "PAPER_TRADE_ONLY=false is not allowed in this project. Set PAPER_TRADE_ONLY=true."
    );
  }
  const ccxtConfigRaw = readCcxtExchangeEnvConfig();
  const paperFeeExchangeId = ccxtConfigRaw.exchangeId;
  const ccxtConfig = exchangeConfigForPaperMode(ccxtConfigRaw);
  const exchange = createCcxtExchange(ccxtConfig);
  const isExchangeTestnet =
    (process.env.USE_TESTNET ?? "false").trim().toLowerCase() === "true";
  if (PAPER_TRADE_ONLY) {
    const auth =
      ccxtConfigRaw.apiKey && ccxtConfigRaw.secret ? "apiKey+secret→ccxt" : "public (keys unset)";
    console.log(
      `[BOT MODE] PAPER_TRADE_ONLY=true: ${auth}（実注文は出さない）`
    );
    if (!ccxtConfigRaw.apiKey || !ccxtConfigRaw.secret) {
      console.log(
        "[BOT PAPER] APIキー未設定でも公開ティッカー/OHLCVで仮想残高シミュレーションを継続します"
      );
    }
  }
  console.log(
    `[BOT MODE] paper-trade only / ccxt network=${(process.env.USE_TESTNET ?? "false").toLowerCase() === "true" ? "sandbox" : "mainnet (USE_TESTNET=false)"}`
  );
  console.log(`[BOT ORDER PROFILE] ${paperOrderEngineNotes(paperFeeExchangeId)}`);
  const paperTakerRate = getPaperTakerFeeRate(paperFeeExchangeId);
  const roundTripFeeRate = paperTakerRate * 2;
  const minGrossTpFromFee = MIN_TP_TO_TAKER_FEE_MULT * paperTakerRate;
  console.log(
    `[BOT SIM FEE] ${paperFeeExchangeId}: Taker ${(paperTakerRate * 100).toFixed(4)}%/片道 · 往復 ≈ ${(roundTripFeeRate * 100).toFixed(4)}%（名目） | 利確粗利の下限 ≥ Taker×${MIN_TP_TO_TAKER_FEE_MULT} = ${(minGrossTpFromFee * 100).toFixed(3)}%（期待値フィルター）`
  );
  console.log(
    `[BOT ENTRY] watch=${parseWatchSymbolsFromEnv().join(",")} tradable=${Array.from(BOT_TRADABLE_SYMBOLS).join(",")} tickMs=${INTERVAL_MS} OHLCV=${BOT_OHLCV_TIMEFRAME} pollMs=${BOT_OHLCV_POLL_MS} EMA=${EMA_FAST}/${EMA_SLOW}/trend${EMA_TREND_FILTER} minBars=${MIN_CLOSED_BARS} ohlcvLimit=${OHLCV_BAR_LIMIT} スイング参照=${SWING_LOOKBACK_BARS}本 RR=1:${RR_REWARD_MULT} BE=${(BREAK_EVEN_UNREALIZED_FRAC * 100).toFixed(2)}% ADX≥${MIN_ADX} RSI-L=${RSI_LONG_MIN}-${RSI_LONG_MAX} RSI-S=${RSI_SHORT_MIN}-${RSI_SHORT_MAX} score≥${MIN_ENTRY_SCORE} EMA20乖離≤${(MAX_EMA20_STRETCH_FRAC * 100).toFixed(2)}% シグナル鮮度≤${MAX_SIGNAL_AGE_BARS}本 ショート=${ALLOW_SHORTS ? "許可" : "停止"} ${ethCexInflowGuardConfigLabel()} ${btcCexInflowGuardConfigLabel()} maxGrossLoss=$${MAX_GROSS_LOSS_USD_PER_TRADE.toFixed(2)}/trade riskEnv=${(BOT_RISK_PER_TRADE * 100).toFixed(2)}%→実効${(effectiveRiskFraction * 100).toFixed(2)}% 1トレード≤${(BOT_MAX_RISK_PER_TRADE_CAP * 100).toFixed(0)}% 同時≤${BOT_MAX_CONCURRENT_POSITIONS}銘柄 合計名目≤${(BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION * 100).toFixed(0)}% クールダウンMs=${TRADE_COOLDOWN_MS}（銘柄別） circuit=${CIRCUIT_LOSS_STREAK > 0 ? `${CIRCUIT_LOSS_STREAK}連敗で当日UTC新規停止` : "off"} waitLogMs=${WAIT_STATUS_LOG_MS} verbose=${BOT_VERBOSE_LOGS} logFile=${process.env.BOT_LOG_FILE?.trim() || "off"} initAttempts≤${BOT_INIT_MAX_ATTEMPTS} tickFailExit≤${BOT_UNSINKABLE_MAX_TICK_FAILURES} processFatalExit≤${BOT_UNSINKABLE_MAX_PROCESS_FATALS}`
  );
  console.log(
    BOT_STRATEGY_MODE === "swing"
      ? "[BOT STRATEGY] swing: 従来の時間足スイング。現金の年7%積算は行わない"
      : `[BOT STRATEGY] profit_tactic/yield_trend: 現金は年${(YIELD_TREND_APR * 100).toFixed(2)}%複利。ロングは EMA200 上が${YIELD_TREND_CONFIRM_DAYS}日連続＋名目${(YIELD_TREND_WEIGHT * 100).toFixed(0)}%。手仕舞いは日足EMA割れまたはエントリー後ピークから${(YIELD_TREND_PEAK_DRAWDOWN_FRAC * 100).toFixed(0)}%下落。1hスイング新規は停止。デルタ両建て=${BOT_DELTA_NEUTRAL_ENABLED ? `on（年利≥${(MIN_APR_THRESHOLD * 100).toFixed(0)}%・名目${(DELTA_NEUTRAL_SLEEVE * 50).toFixed(0)}%）` : "off"}。実注文は出さない`
  );
  const legFee = (price: number, amount: number = DEFAULT_POSITION_QTY) =>
    paperTakerLegFeeUsd(paperFeeExchangeId, price, amount);

  const symbolLegs = new Map<string, SymbolLeg>();
  let cashBalance = INITIAL_BALANCE_USD;
  const yieldTrendState: YieldTrendState = {
    cashBalance: INITIAL_BALANCE_USD,
    lastYieldAtMs: 0,
    pendingYieldUsd: 0,
    lastYieldPersistAtMs: 0,
    dailyCache: new Map(),
  };
  const deltaLegs = new Map<string, DeltaNeutralLeg>();
  for (const sym of DELTA_NEUTRAL_SYMBOLS) {
    deltaLegs.set(sym, {
      positionType: null,
      entryPrice: null,
      positionQty: 1,
      openSlPrice: null,
      openTpPrice: null,
      breakEvenArmed: false,
      lastClosedAtMs: null,
    });
  }
  const deltaNeutralState: DeltaNeutralState = {
    cashBalance: INITIAL_BALANCE_USD,
    hydrated: false,
    hedges: new Map(),
    fundingCache: new Map(),
    events: [],
  };
  let tickInFlight = false;
  let lastWaitStatusLogAt = 0;
  /** 外側 catch に入った連続回数（不沈艦: 上限で終了） */
  let consecutiveTickFailures = 0;
  /** 純損ベースの連敗カウント（グローバル・銘柄横断） */
  let consecutiveLossStreak = 0;
  /** 連敗後に新規を止める UTC 暦日（YYYY-MM-DD）。翌 UTC 日で解除 */
  let circuitBreakerUtcDay: string | null = null;

  const recordClosedTradeForCircuit = (netPnl: number, nowMs: number) => {
    if (!(CIRCUIT_LOSS_STREAK > 0)) return;
    const day = utcCalendarDayIso(nowMs);
    if (netPnl < 0) {
      consecutiveLossStreak += 1;
      if (consecutiveLossStreak >= CIRCUIT_LOSS_STREAK) {
        circuitBreakerUtcDay = day;
        consecutiveLossStreak = 0;
        console.warn(
          `[BOT CIRCUIT] ${CIRCUIT_LOSS_STREAK}連敗により UTC日 ${circuitBreakerUtcDay} の新規エントリーを停止します（翌UTC日0時以降に再開）`
        );
      }
    } else {
      consecutiveLossStreak = 0;
    }
  };

  const fetchAndLog = async () => {
    const nowTick = Date.now();
    if (tickInFlight) {
      if (BOT_VERBOSE_LOGS && nowTick - lastWaitStatusLogAt >= WAIT_STATUS_LOG_MS) {
        lastWaitStatusLogAt = nowTick;
        console.warn(
          `[BOT] previous cycle still running (tick=${INTERVAL_MS}ms); skipping overlapping tick`
        );
      }
      return;
    }
    tickInFlight = true;
    let tickOuterError = false;
    let watchSymbols: string[] = [];
    try {
      watchSymbols = parseWatchSymbolsFromEnv();
      for (const ws of watchSymbols) {
        if (!symbolLegs.has(ws)) symbolLegs.set(ws, defaultSymbolLeg());
      }

      const nowMs = Date.now();
      /** 同一 tick 内の INSERT が同じ timestamptz にならないよう 1ms ずつ進める */
      let insertTsMs = nowMs;
      const nextInsertIso = () => new Date(insertTsMs++).toISOString();
      const todayUtc = utcCalendarDayIso(nowMs);
      if (circuitBreakerUtcDay !== null && circuitBreakerUtcDay !== todayUtc) {
        circuitBreakerUtcDay = null;
        consecutiveLossStreak = 0;
        console.log("[BOT CIRCUIT] UTC日付が変わったため取引停止を解除しました");
      }
      const marks: Record<string, number> = {};

      const tickerResults = await Promise.all(
        watchSymbols.map((sym) =>
          fetchTickerFresh(exchange, sym, {
            timeoutMs: TICKER_TIMEOUT_MS,
            maxRetries: TICKER_MAX_RETRIES,
          })
            .then((t) => ({ sym, t, err: null as null }))
            .catch((err: unknown) => ({ sym, t: null as null, err }))
        )
      );

      for (const row of tickerResults) {
        if (row.err != null) {
          const msg = row.err instanceof Error ? row.err.message : String(row.err);
          console.warn(`[BOT TICKER] ${row.sym} fetch failed: ${msg}`);
          continue;
        }
        const t = row.t;
        if (!t) continue;
        const lp = Number(t.last ?? t.close ?? 0);
        if (Number.isFinite(lp) && lp > 0) marks[row.sym] = lp;
      }

      if (Object.keys(marks).length === 0) {
        if (nowMs - lastWaitStatusLogAt >= WAIT_STATUS_LOG_MS) {
          lastWaitStatusLogAt = nowMs;
          console.log(
            `[WAITING] 全銘柄で有効な last が取得できませんでした: ${watchSymbols.join(", ")}`
          );
        }
        return;
      }

      if (BOT_STRATEGY_MODE !== "swing") {
        yieldTrendState.cashBalance = cashBalance;
        const lines = await runYieldTrendTick({
          exchange,
          nowMs,
          marks,
          watchSymbols,
          takerFeeRate: paperTakerRate,
          isTest: isExchangeTestnet,
          legs: symbolLegs as unknown as Map<string, YieldTrendLeg>,
          state: yieldTrendState,
          insertTrade,
          insertBalance,
          upsertStatus: upsertBotStatus,
        });
        cashBalance = yieldTrendState.cashBalance;
        const deltaLines: string[] = [];
        if (BOT_DELTA_NEUTRAL_ENABLED) {
          deltaLines.push(
            ...(await runDeltaNeutralTick({
              isolated: true,
              exchange,
              nowMs,
              marks,
              watchSymbols: [...DELTA_NEUTRAL_SYMBOLS],
              takerFeeRate: paperTakerRate,
              isTest: isExchangeTestnet,
              legs: deltaLegs,
              state: deltaNeutralState,
              insertTrade: async () => true,
              insertBalance: async () => true,
              upsertStatus: async () => {},
            }))
          );
        }
        if (nowMs - lastWaitStatusLogAt >= WAIT_STATUS_LOG_MS) {
          lastWaitStatusLogAt = nowMs;
          for (const line of lines) console.log(line);
          for (const line of deltaLines) console.log(line);
        } else {
          for (const line of deltaLines) {
            if (!line.startsWith("[DELTA NEUTRAL]")) console.log(line);
          }
        }
        return;
      }

      for (const sym of watchSymbols) {
        const lastPrice = marks[sym];
        if (!(lastPrice > 0)) continue;
        const st = symbolLegs.get(sym)!;

        st.priceHistory.push(lastPrice);
        if (st.priceHistory.length > HISTORY_LIMIT) st.priceHistory.shift();

        const tickerMicroAvg =
          st.priceHistory.reduce((s, p) => s + p, 0) / st.priceHistory.length;

        if (nowMs - st.lastOhlcvFetchAt >= BOT_OHLCV_POLL_MS || st.cachedOhlcv.length === 0) {
          st.lastOhlcvFetchAt = nowMs;
          try {
            const rows = await withCcxtRateLimitRetries(() =>
              exchange.fetchOHLCV(sym, BOT_OHLCV_TIMEFRAME, undefined, OHLCV_BAR_LIMIT)
            );
            st.ohlcvLastFetchError = null;
            if (Array.isArray(rows) && rows.length >= MIN_CLOSED_BARS) {
              st.cachedOhlcv = rows as number[][];
            }
          } catch (ohlcvErr) {
            const om = ohlcvErr instanceof Error ? ohlcvErr.message : String(ohlcvErr);
            st.ohlcvLastFetchError = om;
            console.warn(`[BOT OHLCV] ${sym} (${BOT_OHLCV_TIMEFRAME}): ${om}`);
          }
        }

        const { closes, highs, lows, n, ohlcvBarsOk, lastClosedIdx } = ohlcvDerivedFromCache(
          st.cachedOhlcv
        );
        const sig =
          ohlcvBarsOk && lastClosedIdx >= 0
            ? evaluateSwingTrendSignal({
                closes,
                highs,
                lows,
                lastClosedIdx,
                lookback: SWING_LOOKBACK_BARS,
              })
            : {
                perfectLong: false,
                perfectShort: false,
                closedClose: null,
                ema20: null,
                ema50: null,
                emaTrend: null,
                trendBlocksShort: false,
                trendBlocksLong: false,
                swingLowForLong: null,
                swingHighForShort: null,
                ema20StretchFrac: null,
                perfectLongAgeBars: null,
                perfectShortAgeBars: null,
              };

        const ctxAvg =
          sig.ema20 !== null && sig.ema50 !== null
            ? (sig.ema20 + sig.ema50) / 2
            : tickerMicroAvg;

        if (
          st.positionType !== null &&
          st.entryPrice !== null &&
          (st.openSlPrice === null || st.openTpPrice === null) &&
          ohlcvBarsOk &&
          lastClosedIdx >= 0
        ) {
          if (st.positionType === "LONG") {
            const slLo = swingLowInRange(lows, lastClosedIdx, SWING_LOOKBACK_BARS);
            const bracket =
              slLo !== null ? buildLongBracket(st.entryPrice, slLo) : null;
            if (bracket) {
              st.openSlPrice = bracket.sl;
              st.openTpPrice = bracket.tp;
              console.log(
                `[BOT] ${sym} 復元ロング SL=${formatSpotUsd(st.openSlPrice)} TP=${formatSpotUsd(st.openTpPrice)}`
              );
            } else {
              const fb = fallbackBracketForRestore("LONG", st.entryPrice);
              st.openSlPrice = fb.sl;
              st.openTpPrice = fb.tp;
              console.warn(
                `[BOT] ${sym} 復元ロング: 仮ブラケット SL=${formatSpotUsd(st.openSlPrice)} TP=${formatSpotUsd(st.openTpPrice)}`
              );
            }
          } else {
            const shHi = swingHighInRange(highs, lastClosedIdx, SWING_LOOKBACK_BARS);
            const bracket =
              shHi !== null ? buildShortBracket(st.entryPrice, shHi) : null;
            if (bracket) {
              st.openSlPrice = bracket.sl;
              st.openTpPrice = bracket.tp;
              console.log(
                `[BOT] ${sym} 復元ショート SL=${formatSpotUsd(st.openSlPrice)} TP=${formatSpotUsd(st.openTpPrice)}`
              );
            } else {
              const fb = fallbackBracketForRestore("SHORT", st.entryPrice);
              st.openSlPrice = fb.sl;
              st.openTpPrice = fb.tp;
              console.warn(
                `[BOT] ${sym} 復元ショート: 仮ブラケット SL=${formatSpotUsd(st.openSlPrice)} TP=${formatSpotUsd(st.openTpPrice)}`
              );
            }
          }
        }

        if (
          st.positionType === "LONG" &&
          st.entryPrice !== null &&
          st.entryPrice > 0 &&
          st.openSlPrice !== null &&
          st.openTpPrice !== null &&
          BREAK_EVEN_UNREALIZED_FRAC > 0
        ) {
          const uL = (lastPrice - st.entryPrice) / st.entryPrice;
          if (!st.breakEvenArmed && uL >= BREAK_EVEN_UNREALIZED_FRAC) {
            /** 建値＋往復手数料相当まで引き上げ（純微損の手数料負けを避ける） */
            const feeAwareBe = st.entryPrice * (1 + roundTripFeeRate);
            const newSl = Math.max(st.openSlPrice, feeAwareBe);
            if (Math.abs(newSl - st.openSlPrice) > st.entryPrice * 1e-9) {
              console.log(
                `[BOT BE] ${sym} LONG 手数料込みロック 含み+${(uL * 100).toFixed(2)}% SL→${formatSpotUsd(newSl)}`
              );
            }
            st.openSlPrice = newSl;
            st.breakEvenArmed = true;
          }
        }
        if (
          st.positionType === "SHORT" &&
          st.entryPrice !== null &&
          st.entryPrice > 0 &&
          st.openSlPrice !== null &&
          st.openTpPrice !== null &&
          BREAK_EVEN_UNREALIZED_FRAC > 0
        ) {
          const uS = (st.entryPrice - lastPrice) / st.entryPrice;
          if (!st.breakEvenArmed && uS >= BREAK_EVEN_UNREALIZED_FRAC) {
            const feeAwareBe = st.entryPrice * (1 - roundTripFeeRate);
            const newSl = Math.min(st.openSlPrice, feeAwareBe);
            if (Math.abs(newSl - st.openSlPrice) > st.entryPrice * 1e-9) {
              console.log(
                `[BOT BE] ${sym} SHORT 手数料込みロック 含み+${(uS * 100).toFixed(2)}% SL→${formatSpotUsd(newSl)}`
              );
            }
            st.openSlPrice = newSl;
            st.breakEvenArmed = true;
          }
        }

        if (
          st.positionType === "LONG" &&
          st.entryPrice !== null &&
          st.openSlPrice !== null &&
          st.openTpPrice !== null
        ) {
          const qty = st.positionQty > 0 ? st.positionQty : DEFAULT_POSITION_QTY;
          const floatGross = (lastPrice - st.entryPrice) * qty;
          const maxUsdStop = floatGross <= -MAX_GROSS_LOSS_USD_PER_TRADE;
          if (lastPrice >= st.openTpPrice || lastPrice <= st.openSlPrice || maxUsdStop) {
            const isTakeProfit = !maxUsdStop && lastPrice >= st.openTpPrice;
            const triggerPrice = isTakeProfit
              ? st.openTpPrice
              : maxUsdStop
                ? lastPrice
                : st.openSlPrice;
            const grossPnl = (lastPrice - st.entryPrice) * qty;
            const entryLegFee = legFee(st.entryPrice, qty);
            const exitLegFee = legFee(lastPrice, qty);
            const netPnl = grossPnl - entryLegFee - exitLegFee;
            cashBalance += lastPrice * qty - exitLegFee;

            const exitTs = nextInsertIso();
            await insertTrade({
              side: "SELL",
              symbol: sym,
              price: lastPrice,
              averagePrice: ctxAvg,
              triggerPrice,
              pnl: grossPnl,
              fee: exitLegFee,
              netPnl,
              quantity: qty,
              positionSizePct: null,
              isTest: isExchangeTestnet,
              executedAt: exitTs,
            });
            const closeReason = isTakeProfit
              ? "SELL_TAKE_PROFIT"
              : maxUsdStop
                ? "SELL_MAX_USD_LOSS_STOP"
                : "SELL_STOP_LOSS";
            await insertBalance({
              balance: cashBalance,
              reason: closeReason,
              side: "SELL",
              price: lastPrice,
              executedat: exitTs,
            });
            const exitLabel = isTakeProfit ? "利確" : maxUsdStop ? "最大USD損失成行" : "損切";
            console.log(
              `[${exitTs}] [決済・ロング] ${sym} ${exitLabel} トリガー=${formatSpotUsd(triggerPrice)} 約定=${formatSpotUsd(lastPrice)} 粗利益=${grossPnl.toFixed(2)} 手数料=${(entryLegFee + exitLegFee).toFixed(2)} 純益=${netPnl.toFixed(2)} 残高=$${cashBalance.toFixed(2)}`
            );
            if (maxUsdStop) {
              console.warn(
                `[BOT RISK] ${sym} LONG 含みグロス $${floatGross.toFixed(2)} が -$${MAX_GROSS_LOSS_USD_PER_TRADE.toFixed(2)} 以下 → 成行相当で強制決済`
              );
            }
            recordClosedTradeForCircuit(netPnl, nowMs);
            st.positionType = null;
            st.entryPrice = null;
            st.positionQty = DEFAULT_POSITION_QTY;
            st.openSlPrice = null;
            st.openTpPrice = null;
            st.breakEvenArmed = false;
            st.lastClosedAtMs = nowMs;
          }
        }

        if (
          st.positionType === "SHORT" &&
          st.entryPrice !== null &&
          st.openSlPrice !== null &&
          st.openTpPrice !== null
        ) {
          const qty = st.positionQty > 0 ? st.positionQty : DEFAULT_POSITION_QTY;
          const floatGross = (st.entryPrice - lastPrice) * qty;
          const maxUsdStop = floatGross <= -MAX_GROSS_LOSS_USD_PER_TRADE;
          if (lastPrice <= st.openTpPrice || lastPrice >= st.openSlPrice || maxUsdStop) {
            const isTakeProfit = !maxUsdStop && lastPrice <= st.openTpPrice;
            const triggerPrice = isTakeProfit
              ? st.openTpPrice
              : maxUsdStop
                ? lastPrice
                : st.openSlPrice;
            const grossPnl = (st.entryPrice - lastPrice) * qty;
            const entryLegFee = legFee(st.entryPrice, qty);
            const exitLegFee = legFee(lastPrice, qty);
            const netPnl = grossPnl - entryLegFee - exitLegFee;
            cashBalance -= lastPrice * qty + exitLegFee;

            const exitTs = nextInsertIso();
            await insertTrade({
              side: "COVER",
              symbol: sym,
              price: lastPrice,
              averagePrice: ctxAvg,
              triggerPrice,
              pnl: grossPnl,
              fee: exitLegFee,
              netPnl,
              quantity: qty,
              positionSizePct: null,
              isTest: isExchangeTestnet,
              executedAt: exitTs,
            });
            const closeReason = isTakeProfit
              ? "SHORT_COVER_TAKE_PROFIT"
              : maxUsdStop
                ? "SHORT_COVER_MAX_USD_LOSS_STOP"
                : "SHORT_COVER_STOP_LOSS";
            await insertBalance({
              balance: cashBalance,
              reason: closeReason,
              side: "BUY",
              price: lastPrice,
              executedat: exitTs,
            });
            const exitLabel = isTakeProfit ? "利確" : maxUsdStop ? "最大USD損失成行" : "損切";
            console.log(
              `[${exitTs}] [決済・ショート] ${sym} ${exitLabel} トリガー=${formatSpotUsd(triggerPrice)} 約定=${formatSpotUsd(lastPrice)} 粗利益=${grossPnl.toFixed(2)} 手数料=${(entryLegFee + exitLegFee).toFixed(2)} 純益=${netPnl.toFixed(2)} 残高=$${cashBalance.toFixed(2)}`
            );
            if (maxUsdStop) {
              console.warn(
                `[BOT RISK] ${sym} SHORT 含みグロス $${floatGross.toFixed(2)} が -$${MAX_GROSS_LOSS_USD_PER_TRADE.toFixed(2)} 以下 → 成行相当で強制決済`
              );
            }
            recordClosedTradeForCircuit(netPnl, nowMs);
            st.positionType = null;
            st.entryPrice = null;
            st.positionQty = DEFAULT_POSITION_QTY;
            st.openSlPrice = null;
            st.openTpPrice = null;
            st.breakEvenArmed = false;
            st.lastClosedAtMs = nowMs;
          }
        }
      }

      // メモリ上の cashBalance を正とする。ここで DB 再読込すると、同一時刻の古い balances 行で
      // 正しい現金（例: 買付後）が上書きされ、次の決済で約1ポジション分が二重計上される。

      const btcLegForFilter = symbolLegs.get(TRADING_PAIRS.BTC);
      type EntrySnap = {
        sym: string;
        lastPrice: number;
        ctxAvg: number;
        n: number;
        ohlcvBarsOk: boolean;
        ohlcvLastFetchError: string | null;
        perfectLong: boolean;
        perfectShort: boolean;
        entryCooldownActive: boolean;
        entryBlockedByFeeFloor: boolean;
        entryBlockedInvalidBracket: boolean;
        entryBlockedBtcRegime: boolean;
        entryBlockedTrendFilter: boolean;
        entryBlockedCircuitBreaker: boolean;
        entryBlockedByTradableList: boolean;
        entryBlockedMaxSymbols: boolean;
        entryBlockedPortfolio: boolean;
        entryBlockedQuality: boolean;
        entryBlockedCexInflow: boolean;
        candidate: PlannedEntry | null;
      };

      const waitLines: string[] = [];
      const snaps: EntrySnap[] = [];
      /** 連敗サーキット: 当日 UTC の新規のみ停止（建玉の決済は上段で継続） */
      const haltNewEntries = circuitBreakerUtcDay === todayUtc;

      /** ETH/BTC ロング専用: 大口→CEX 流入ガード（結果は数分キャッシュ） */
      const ethCexGuard = await evaluateEthCexInflowGuard();
      const btcCexGuard = await evaluateBtcCexInflowGuard();

      for (const sym of watchSymbols) {
        const lastPrice = marks[sym];
        if (!(lastPrice > 0)) {
          waitLines.push(`[WAITING] ${sym} 価格未取得`);
          continue;
        }
        const st = symbolLegs.get(sym)!;
        const { closes, highs, lows, n, ohlcvBarsOk, lastClosedIdx } =
          ohlcvDerivedFromCache(st.cachedOhlcv);
        const sig =
          ohlcvBarsOk && lastClosedIdx >= 0
            ? evaluateSwingTrendSignal({
                closes,
                highs,
                lows,
                lastClosedIdx,
                lookback: SWING_LOOKBACK_BARS,
              })
            : {
                perfectLong: false,
                perfectShort: false,
                closedClose: null,
                ema20: null,
                ema50: null,
                emaTrend: null,
                trendBlocksShort: false,
                trendBlocksLong: false,
                swingLowForLong: null,
                swingHighForShort: null,
                ema20StretchFrac: null,
                perfectLongAgeBars: null,
                perfectShortAgeBars: null,
              };

        const tickerMicroAvg =
          st.priceHistory.length > 0
            ? st.priceHistory.reduce((s, p) => s + p, 0) / st.priceHistory.length
            : lastPrice;
        const ctxAvg =
          sig.ema20 !== null && sig.ema50 !== null
            ? (sig.ema20 + sig.ema50) / 2
            : tickerMicroAvg;

        const entryCooldownActive =
          st.positionType === null &&
          st.lastClosedAtMs !== null &&
          nowMs - st.lastClosedAtMs < TRADE_COOLDOWN_MS;

        let entryBlockedByFeeFloor = false;
        let entryBlockedInvalidBracket = false;
        let entryBlockedBtcRegime = false;
        let entryBlockedTrendFilter = false;
        let entryBlockedQuality = false;
        let entryBlockedCexInflow = false;
        const entryBlockedCircuitBreaker = haltNewEntries && st.positionType === null;
        const entryBlockedByTradableList =
          st.positionType === null && !BOT_TRADABLE_SYMBOLS.has(sym);
        const entryBlockedMaxSymbols = false;
        const entryBlockedPortfolio = false;
        let candidate: PlannedEntry | null = null;

        if (
          st.positionType === null &&
          !entryBlockedByTradableList &&
          !entryCooldownActive &&
          ohlcvBarsOk &&
          lastClosedIdx >= 0
        ) {
          const longBracket =
            sig.perfectLong && sig.swingLowForLong !== null
              ? buildLongBracket(lastPrice, sig.swingLowForLong)
              : null;
          const shortBracket =
            sig.perfectShort && sig.swingHighForShort !== null
              ? buildShortBracket(lastPrice, sig.swingHighForShort)
              : null;

          if (sig.perfectLong && sig.swingLowForLong !== null && !longBracket) {
            entryBlockedInvalidBracket = true;
          }
          if (sig.perfectShort && sig.swingHighForShort !== null && !shortBracket) {
            entryBlockedInvalidBracket = true;
          }

          const longPathFeeFail =
            Boolean(longBracket) &&
            !grossTpMeetsFeeFloor(
              "LONG",
              lastPrice,
              longBracket!.tp,
              paperTakerRate,
              MIN_TP_TO_TAKER_FEE_MULT
            );
          const shortPathFeeFail =
            Boolean(shortBracket) &&
            !grossTpMeetsFeeFloor(
              "SHORT",
              lastPrice,
              shortBracket!.tp,
              paperTakerRate,
              MIN_TP_TO_TAKER_FEE_MULT
            );
          if (sig.perfectLong && sig.swingLowForLong !== null && longBracket && longPathFeeFail) {
            entryBlockedByFeeFloor = true;
          }
          if (
            sig.perfectShort &&
            sig.swingHighForShort !== null &&
            shortBracket &&
            shortPathFeeFail
          ) {
            entryBlockedByFeeFloor = true;
          }

          const longReadyBase =
            Boolean(sig.perfectLong && sig.swingLowForLong !== null && longBracket) &&
            !longPathFeeFail &&
            !haltNewEntries;
          const shortReadyBase =
            Boolean(sig.perfectShort && sig.swingHighForShort !== null && shortBracket) &&
            !shortPathFeeFail &&
            !haltNewEntries;

          entryBlockedTrendFilter =
            (sig.perfectLong && sig.trendBlocksLong) || (sig.perfectShort && sig.trendBlocksShort);

          const longBtcBlocked =
            longReadyBase &&
            isAltSymbolForBtcLongFilter(sym) &&
            !btcAllowsAltLongFromBtcLeg(btcLegForFilter);
          if (longBtcBlocked) {
            entryBlockedBtcRegime = true;
          }

          const closedC =
            sig.closedClose !== null &&
            Number.isFinite(sig.closedClose) &&
            sig.closedClose > 0
              ? sig.closedClose
              : closes[lastClosedIdx] ?? lastPrice;
          const rsi = rsiAtEnd(closes, lastClosedIdx);
          const adx = adxAtEnd(highs, lows, closes, lastClosedIdx);

          const adxOk = MIN_ADX <= 0 || (adx !== null && adx >= MIN_ADX);
          const rsiLongOk =
            rsi !== null && rsi >= RSI_LONG_MIN && rsi <= RSI_LONG_MAX;
          const rsiShortOk =
            rsi !== null && rsi >= RSI_SHORT_MIN && rsi <= RSI_SHORT_MAX;

          const longScoreRaw = trendEntryStrengthScore({
            side: "LONG",
            rsi,
            adx,
            closedClose: closedC,
            ema20: sig.ema20,
            ema50: sig.ema50,
          });
          const shortScoreRaw = trendEntryStrengthScore({
            side: "SHORT",
            rsi,
            adx,
            closedClose: closedC,
            ema20: sig.ema20,
            ema50: sig.ema50,
          });
          const longScoreOk = MIN_ENTRY_SCORE <= 0 || longScoreRaw >= MIN_ENTRY_SCORE;
          const shortScoreOk = MIN_ENTRY_SCORE <= 0 || shortScoreRaw >= MIN_ENTRY_SCORE;

          /** EMA20 から伸び切った所での飛び乗りを拒否（押し戻しで即 SL になりやすい） */
          const stretch = sig.ema20StretchFrac;
          const stretchOk =
            MAX_EMA20_STRETCH_FRAC <= 0 ||
            (stretch !== null && Math.abs(stretch) <= MAX_EMA20_STRETCH_FRAC);

          /** パーフェクトオーダー成立からの経過本数が浅いものだけ（トレンド終盤の参加を避ける） */
          const freshOk = (age: number | null): boolean =>
            MAX_SIGNAL_AGE_BARS <= 0 || (age !== null && age <= MAX_SIGNAL_AGE_BARS);
          const longFreshOk = freshOk(sig.perfectLongAgeBars);
          const shortFreshOk = freshOk(sig.perfectShortAgeBars);

          const longQualityOk = adxOk && rsiLongOk && longScoreOk && stretchOk && longFreshOk;
          const shortQualityOk =
            ALLOW_SHORTS && adxOk && rsiShortOk && shortScoreOk && stretchOk && shortFreshOk;

          if (
            (longReadyBase && !longBtcBlocked && !sig.trendBlocksLong && !longQualityOk) ||
            (shortReadyBase && !sig.trendBlocksShort && !shortQualityOk)
          ) {
            entryBlockedQuality = true;
          }

          const ethLongCexBlocked =
            sym === "ETH/USDT" && ethCexGuard.blocked;
          const btcLongCexBlocked =
            sym === "BTC/USDT" && btcCexGuard.blocked;
          if (
            (ethLongCexBlocked || btcLongCexBlocked) &&
            longReadyBase &&
            !longBtcBlocked &&
            !sig.trendBlocksLong &&
            longQualityOk
          ) {
            entryBlockedCexInflow = true;
          }

          const longOk =
            longReadyBase &&
            !longBtcBlocked &&
            !sig.trendBlocksLong &&
            longQualityOk &&
            !ethLongCexBlocked &&
            !btcLongCexBlocked;
          const shortOk = shortReadyBase && !sig.trendBlocksShort && shortQualityOk;

          const longScore = longOk ? longScoreRaw : -Infinity;
          const shortScore = shortOk ? shortScoreRaw : -Infinity;

          if (longOk && shortOk) {
            if (longScore >= shortScore) {
              candidate = {
                sym,
                side: "LONG",
                score: longScore,
                lastPrice,
                ctxAvg,
                bracket: longBracket!,
              };
            } else {
              candidate = {
                sym,
                side: "SHORT",
                score: shortScore,
                lastPrice,
                ctxAvg,
                bracket: shortBracket!,
              };
            }
          } else if (longOk) {
            candidate = {
              sym,
              side: "LONG",
              score: longScore,
              lastPrice,
              ctxAvg,
              bracket: longBracket!,
            };
          } else if (shortOk) {
            candidate = {
              sym,
              side: "SHORT",
              score: shortScore,
              lastPrice,
              ctxAvg,
              bracket: shortBracket!,
            };
          }
        }

        snaps.push({
          sym,
          lastPrice,
          ctxAvg,
          n,
          ohlcvBarsOk,
          ohlcvLastFetchError: st.ohlcvLastFetchError,
          perfectLong: sig.perfectLong,
          perfectShort: sig.perfectShort,
          entryCooldownActive,
          entryBlockedByFeeFloor,
          entryBlockedInvalidBracket,
          entryBlockedBtcRegime,
          entryBlockedTrendFilter,
          entryBlockedCircuitBreaker,
          entryBlockedByTradableList,
          entryBlockedMaxSymbols,
          entryBlockedPortfolio,
          entryBlockedQuality,
          entryBlockedCexInflow,
          candidate,
        });
      }

      const candidatesSorted = snaps
        .map((s) => s.candidate)
        .filter((c): c is PlannedEntry => c !== null)
        .sort((a, b) => b.score - a.score);

      const executedSyms = new Set<string>();
      const skippedDueToCap = new Set<string>();
      const failPortfolioExec = new Set<string>();

      for (const c of candidatesSorted) {
        if (openPositionSymbolCount(symbolLegs) >= BOT_MAX_CONCURRENT_POSITIONS) {
          skippedDueToCap.add(c.sym);
          continue;
        }
        const st = symbolLegs.get(c.sym)!;
        if (st.positionType !== null) continue;
        if (
          st.lastClosedAtMs !== null &&
          nowMs - st.lastClosedAtMs < TRADE_COOLDOWN_MS
        ) {
          continue;
        }

        const deployed = deployedEntryNotionalUsd(symbolLegs);
        const equity = roughEquityUsd(cashBalance, symbolLegs, marks);
        const headroom = Math.max(
          0,
          BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION * equity - deployed
        );
        if (headroom <= 0) {
          failPortfolioExec.add(c.sym);
          continue;
        }

        const { qty: qtyBase } = computeSpotOrderQtyUsdNotional({
          cashUsd: cashBalance,
          price: c.lastPrice,
          takerRate: paperTakerRate,
          riskFraction: effectiveRiskFraction,
        });
        const { qty, positionSizePct } = applyQtyPrecisionAndMin(
          exchange,
          c.sym,
          qtyBase,
          c.lastPrice,
          paperTakerRate,
          cashBalance,
          headroom
        );
        if (!(qty > 0)) {
          if (headroom > 0 && qtyBase > 0) failPortfolioExec.add(c.sym);
          continue;
        }

        const bracketExec = clampSwingBracketToMaxGrossUsdLoss(
          c.side,
          c.lastPrice,
          c.bracket,
          qty,
          MAX_GROSS_LOSS_USD_PER_TRADE
        );
        if (!bracketExec) {
          failPortfolioExec.add(c.sym);
          continue;
        }
        if (
          !grossTpMeetsFeeFloor(
            c.side,
            c.lastPrice,
            bracketExec.tp,
            paperTakerRate,
            MIN_TP_TO_TAKER_FEE_MULT
          )
        ) {
          failPortfolioExec.add(c.sym);
          continue;
        }

        if (c.side === "LONG") {
          const entryLegFee = legFee(c.lastPrice, qty);
          const requiredCash = c.lastPrice * qty + entryLegFee;
          if (cashBalance < requiredCash) {
            if (BOT_VERBOSE_LOGS) {
              console.log(
                `[WAITING] ${c.sym} ロング見送り — 残高不足 balance=$${cashBalance.toFixed(2)} 必要=$${requiredCash.toFixed(2)}`
              );
            }
            continue;
          }
          st.positionType = "LONG";
          st.entryPrice = c.lastPrice;
          st.positionQty = qty;
          st.openSlPrice = bracketExec.sl;
          st.openTpPrice = bracketExec.tp;
          st.breakEvenArmed = false;
          cashBalance -= requiredCash;
          const entryTs = nextInsertIso();
          await insertTrade({
            side: "BUY",
            symbol: c.sym,
            price: c.lastPrice,
            averagePrice: c.ctxAvg,
            triggerPrice: bracketExec.sl,
            pnl: null,
            fee: entryLegFee,
            netPnl: null,
            quantity: qty,
            positionSizePct,
            isTest: isExchangeTestnet,
            executedAt: entryTs,
          });
          await insertBalance({
            balance: cashBalance,
            reason: "BUY_EXECUTED",
            side: "BUY",
            price: c.lastPrice,
            executedat: entryTs,
          });
          console.log(
            `[STRATEGY] ${c.sym} RR 1:${RR_REWARD_MULT} LONG スイング安 (+${bracketExec.takeProfitPct.toFixed(2)}% / -${bracketExec.stopLossPct.toFixed(2)}%) 勢いスコア=${c.score.toFixed(1)}`
          );
          console.log(
            `[${entryTs}] [新規・ロング] ${c.sym} qty=${qty} 名目≈${positionSizePct.toFixed(2)}% 建値=${formatSpotUsd(c.lastPrice)} SL=${formatSpotUsd(st.openSlPrice!)} TP=${formatSpotUsd(st.openTpPrice!)} 残高=$${cashBalance.toFixed(2)}`
          );
          executedSyms.add(c.sym);
        } else {
          const shortEntryLegFee = legFee(c.lastPrice, qty);
          st.positionType = "SHORT";
          st.entryPrice = c.lastPrice;
          st.positionQty = qty;
          st.openSlPrice = bracketExec.sl;
          st.openTpPrice = bracketExec.tp;
          st.breakEvenArmed = false;
          cashBalance += c.lastPrice * qty - shortEntryLegFee;
          const entryTs = nextInsertIso();
          await insertTrade({
            side: "SHORT",
            symbol: c.sym,
            price: c.lastPrice,
            averagePrice: c.ctxAvg,
            triggerPrice: bracketExec.sl,
            pnl: null,
            fee: shortEntryLegFee,
            netPnl: null,
            quantity: qty,
            positionSizePct,
            isTest: isExchangeTestnet,
            executedAt: entryTs,
          });
          await insertBalance({
            balance: cashBalance,
            reason: "SHORT_ENTRY_EXECUTED",
            side: "SHORT",
            price: c.lastPrice,
            executedat: entryTs,
          });
          console.log(
            `[STRATEGY] ${c.sym} RR 1:${RR_REWARD_MULT} SHORT スイング高 (+${bracketExec.takeProfitPct.toFixed(2)}% / SL+${bracketExec.stopLossPct.toFixed(2)}%) 勢いスコア=${c.score.toFixed(1)}`
          );
          console.log(
            `[${entryTs}] [新規・ショート] ${c.sym} qty=${qty} 名目≈${positionSizePct.toFixed(2)}% 建値=${formatSpotUsd(c.lastPrice)} SL=${formatSpotUsd(st.openSlPrice!)} TP=${formatSpotUsd(st.openTpPrice!)} 残高=$${cashBalance.toFixed(2)}`
          );
          executedSyms.add(c.sym);
        }
      }

      const statusSymbols: BotStatusSymbol[] = [];

      for (const s of snaps) {
        const st = symbolLegs.get(s.sym)!;
        let maxSym = s.entryBlockedMaxSymbols;
        let portSym = s.entryBlockedPortfolio;
        if (s.candidate !== null && !executedSyms.has(s.sym)) {
          if (skippedDueToCap.has(s.sym)) maxSym = true;
          if (failPortfolioExec.has(s.sym)) portSym = true;
        }

        /** 待機ログと同じ判定を、ダッシュボード向けに理由コードとして残す */
        const blocks: BotBlockReason[] = [];
        let cooldownRemainingMs: number | undefined;
        if (st.positionType === null) {
          if (!s.ohlcvBarsOk) {
            blocks.push("OHLCV_NOT_READY");
          } else if (s.entryCooldownActive && st.lastClosedAtMs !== null) {
            blocks.push("COOLDOWN");
            cooldownRemainingMs = Math.max(
              0,
              TRADE_COOLDOWN_MS - (nowMs - st.lastClosedAtMs)
            );
          } else {
            if (s.entryBlockedByTradableList) blocks.push("NOT_TRADABLE");
            if (s.entryBlockedCircuitBreaker) blocks.push("CIRCUIT_BREAKER");
            if (maxSym) blocks.push("MAX_SYMBOLS");
            if (portSym) blocks.push("PORTFOLIO_CAP");
            if (s.entryBlockedTrendFilter) blocks.push("TREND_FILTER");
            if (s.entryBlockedBtcRegime) blocks.push("BTC_REGIME");
            if (s.entryBlockedQuality) blocks.push("QUALITY");
            if (s.entryBlockedCexInflow) blocks.push("CEX_INFLOW");
            if (s.entryBlockedByFeeFloor) blocks.push("FEE_FLOOR");
            if (s.entryBlockedInvalidBracket) blocks.push("INVALID_BRACKET");
            if (!ALLOW_SHORTS && s.perfectShort) blocks.push("SHORTS_DISABLED");
            if (blocks.length === 0 && !s.perfectLong && !s.perfectShort) {
              blocks.push("NO_SIGNAL");
            }
          }
        }
        statusSymbols.push({
          symbol: s.sym,
          position: st.positionType,
          perfectLong: s.perfectLong,
          perfectShort: s.perfectShort,
          blocks,
          cooldownRemainingMs,
        });

        waitLines.push(
          buildWaitingStatusLine({
            symbol: s.sym,
            lastPrice: s.lastPrice,
            cashBalance,
            positionType: st.positionType,
            entryPrice: st.entryPrice,
            openSlPrice: st.openSlPrice,
            openTpPrice: st.openTpPrice,
            closesLen: s.n,
            ohlcvBarsOk: s.ohlcvBarsOk,
            ohlcvLastFetchError: s.ohlcvLastFetchError,
            perfectLong: s.perfectLong,
            perfectShort: s.perfectShort,
            entryCooldownActive: s.entryCooldownActive,
            lastClosedAtMs: st.lastClosedAtMs,
            nowMs,
            entryBlockedByFeeFloor: s.entryBlockedByFeeFloor,
            entryBlockedInvalidBracket: s.entryBlockedInvalidBracket,
            entryBlockedMaxSymbols: maxSym,
            entryBlockedPortfolio: portSym,
            entryBlockedBtcRegime: s.entryBlockedBtcRegime,
            entryBlockedTrendFilter: s.entryBlockedTrendFilter,
            entryBlockedCircuitBreaker: s.entryBlockedCircuitBreaker,
            entryBlockedByTradableList: s.entryBlockedByTradableList,
            entryBlockedQuality: s.entryBlockedQuality,
            entryBlockedCexInflow: s.entryBlockedCexInflow,
          })
        );
      }

      const circuitBlocksAll =
        statusSymbols.length > 0 &&
        statusSymbols.every((s) => s.blocks.includes("CIRCUIT_BREAKER"));
      await upsertBotStatus({
        symbols: statusSymbols,
        globalBlock: circuitBlocksAll
          ? `${CIRCUIT_LOSS_STREAK}連敗のサーキットブレーカーが作動中のため、本日（UTC）は新規エントリーを停止しています`
          : null,
      });

      if (nowMs - lastWaitStatusLogAt >= WAIT_STATUS_LOG_MS) {
        lastWaitStatusLogAt = nowMs;
        const persistHint = !isSupabaseConfigured
          ? " | Supabase 未設定 — 約定は永続化されません"
          : "";
        for (const line of waitLines) {
          console.log(line + persistHint);
        }
      }
    } catch (error) {
      tickOuterError = true;
      consecutiveTickFailures += 1;
      const detail =
        error instanceof Error
          ? `${error.name}: ${error.message}${error.stack ? "\n" + error.stack.split("\n").slice(0, 4).join("\n") : ""}`
          : String(error);
      const symLabel = watchSymbols.length > 0 ? watchSymbols.join(",") : "n/a";
      console.error(`[BOT TICK ERROR] ${exchange.id} watch=${symLabel} — ${detail}`);
      appendBotLogFileRaw(
        `[BOT TICK ERROR] consecutiveTickFailures=${consecutiveTickFailures}/${BOT_UNSINKABLE_MAX_TICK_FAILURES} ${exchange.id} ${symLabel} ${detail.replace(/\s+/g, " ").slice(0, 500)}`
      );
      if (consecutiveTickFailures >= BOT_UNSINKABLE_MAX_TICK_FAILURES) {
        const fin = `[BOT UNSINKABLE] consecutive tick failures (${consecutiveTickFailures}) reached — exiting code 1`;
        console.error(fin);
        appendBotLogFileRaw(fin);
        process.exit(1);
      }
      const errNow = Date.now();
      if (errNow - lastWaitStatusLogAt >= WAIT_STATUS_LOG_MS) {
        lastWaitStatusLogAt = errNow;
        const shortDetail = detail.replace(/\s+/g, " ").slice(0, 220);
        console.log(`[WAITING] market fetch failed — ${shortDetail} · watch=${symLabel}`);
      }
    } finally {
      tickInFlight = false;
      if (!tickOuterError) {
        consecutiveTickFailures = 0;
      }
    }
  };

  void (async () => {
    for (let attempt = 1; attempt <= BOT_INIT_MAX_ATTEMPTS; attempt += 1) {
      try {
        cashBalance = await safeLoadLatestBalance(INITIAL_BALANCE_USD);
        const watchInit = parseWatchSymbolsFromEnv();
        for (const ws of watchInit) {
          if (!symbolLegs.has(ws)) symbolLegs.set(ws, defaultSymbolLeg());
        }
        await exchange.loadMarkets();
        const pnlBaselineAtIso = await safeLoadPnlBaselineAt();
        for (const sym of watchInit) {
          const restored = await safeLoadOpenPositionForPair(sym, pnlBaselineAtIso);
          const leg = symbolLegs.get(sym)!;
          leg.positionType = restored.positionType;
          leg.entryPrice = restored.entryPrice;
          leg.positionQty =
            restored.quantity !== null && restored.quantity > 0
              ? restored.quantity
              : DEFAULT_POSITION_QTY;
          leg.openSlPrice = null;
          leg.openTpPrice = null;
          if (restored.positionType && restored.entryPrice !== null) {
            console.log(
              `[BOT INIT] restored ${sym} position=${restored.positionType} entry=${formatSpotUsd(restored.entryPrice)} qty=${leg.positionQty}`
            );
          }
        }
        console.log(
          `[BOT INIT] ccxt=${formatCcxtExchangeLabel(ccxtConfigRaw)} loaded_balance=${cashBalance.toFixed(2)} watch=${watchInit.join(",")}`
        );
        await probeExchangeBalanceWithoutMutatingPaperCash(exchange);
        await fetchAndLog();
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[BOT INIT] attempt ${attempt}/${BOT_INIT_MAX_ATTEMPTS} failed: ${msg}`);
        appendBotLogFileRaw(`[BOT INIT] attempt ${attempt}/${BOT_INIT_MAX_ATTEMPTS} failed: ${msg}`);
        if (attempt >= BOT_INIT_MAX_ATTEMPTS) {
          const fin = `[BOT UNSINKABLE] init failed after ${BOT_INIT_MAX_ATTEMPTS} attempts — exiting code 1`;
          console.error(fin);
          appendBotLogFileRaw(fin);
          process.exit(1);
        }
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  })();
  const timer = setInterval(() => {
    void fetchAndLog().catch((e) => {
      console.error("[BOT] unhandled rejection in fetchAndLog:", e);
      appendBotLogFileRaw(`[BOT] unhandled rejection in fetchAndLog: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    });
  }, INTERVAL_MS);

  return () => {
    clearInterval(timer);
  };
}
