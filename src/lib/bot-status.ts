/**
 * ボットの「今なぜエントリーしないか」をダッシュボードへ渡すための共有型とラベル整形。
 *
 * ボット（`src/bot/engine.ts`）が Supabase の `bot_status`（単一行）へ upsert し、
 * ダッシュボード（`app/page.tsx`）が既存のポーリングで読む。
 * 履歴は持たないため行数は増えない。
 * `DELTA_BOOK` は日足口座とは別のペーパー両建てのスナップショットで、見送り理由の集計からは外す。
 */

import { DELTA_BOOK_SYMBOL } from "./delta-book";

/** 銘柄ごとの状態。理由コードは表示ラベルと分離して保存する */
export type BotStatusSymbol = {
  symbol: string;
  /** 建玉あり（LONG / SHORT）なら見送り理由は無関係になる */
  position: "LONG" | "SHORT" | null;
  /** パーフェクトオーダーの成立状況（シグナル自体が無いのか、条件で弾かれたのかの区別に使う） */
  perfectLong: boolean;
  perfectShort: boolean;
  /** 見送り理由コード。空配列なら「シグナル待ち」 */
  blocks: BotBlockReason[];
  /** クールダウン残り ms（クールダウン中のみ） */
  cooldownRemainingMs?: number;
  /** 別ペーパー両建ての JSON。日足の銘柄行では空 */
  detail?: string;
};

export type BotStatusPayload = {
  symbols: BotStatusSymbol[];
  /** 全銘柄共通の停止要因（サーキットブレーカー等）。無ければ null */
  globalBlock: string | null;
  updatedAt: string;
};

/**
 * 見送り理由コード。
 * ラベル文言を変えても DB の値は変わらないよう、コードで保存する。
 */
export type BotBlockReason =
  | "OHLCV_NOT_READY"
  | "COOLDOWN"
  | "NO_SIGNAL"
  | "FEE_FLOOR"
  | "INVALID_BRACKET"
  | "MAX_SYMBOLS"
  | "PORTFOLIO_CAP"
  | "BTC_REGIME"
  | "TREND_FILTER"
  | "CIRCUIT_BREAKER"
  | "NOT_TRADABLE"
  | "QUALITY"
  | "SHORTS_DISABLED"
  | "CEX_INFLOW"
  | "YIELD_HOLD"
  | "FUNDING_HOLD"
  | "FUNDING_NOT_BEST";

const BLOCK_LABELS: Record<BotBlockReason, string> = {
  OHLCV_NOT_READY: "ローソク足データの準備中",
  COOLDOWN: "決済後のクールダウン中",
  NO_SIGNAL: "エントリーシグナルなし（EMA のパーフェクトオーダー未成立）",
  FEE_FLOOR: "狙える利幅が手数料に対して小さすぎる",
  INVALID_BRACKET: "スイング高安から損切／利確が成立しない",
  MAX_SYMBOLS: "同時保有銘柄数の上限に到達",
  PORTFOLIO_CAP: "合計ポジション名目の上限に到達",
  BTC_REGIME: "BTC の地合いが弱くアルトのロングを見送り",
  TREND_FILTER: "長期 EMA に対して逆行（順張りフィルター）",
  CIRCUIT_BREAKER: "連敗によるサーキットブレーカー作動中（本日は新規停止）",
  NOT_TRADABLE: "売買対象の銘柄リスト外（監視のみ）",
  QUALITY: "エントリー品質が基準未満（ADX／RSI／勢いスコア／EMA20 乖離／シグナル鮮度）",
  SHORTS_DISABLED: "下降シグナルだがショート新規は停止中",
  CEX_INFLOW: "主要取引所へのオンチェーン大口流入が強くロングを見送り（BTC/ETH）",
  YIELD_HOLD: "日足終値がEMA200の下のため、現金で年7%を積算中",
  FUNDING_HOLD: "ファンディングの年利が8%未満のため両建てを見送り",
  FUNDING_NOT_BEST: "年利がいちばん高い1銘柄だけ両建てする（保有中は乗り換えない）",
};

/** 表示用の短い日本語ラベル */
export function botBlockReasonLabel(reason: BotBlockReason): string {
  return BLOCK_LABELS[reason] ?? reason;
}

/**
 * 「なぜノーポジションか」の要約文を作る。
 * 銘柄ごとに列挙すると冗長なので、最も支配的な理由を1つ選んで文章化する。
 */
export function summarizeNoPositionReason(status: BotStatusPayload | null): string | null {
  if (status === null) return null;
  if (status.globalBlock !== null && status.globalBlock !== "") {
    return status.globalBlock;
  }
  const waiting = status.symbols.filter(
    (s) => s.position === null && s.symbol !== DELTA_BOOK_SYMBOL
  );
  if (waiting.length === 0) return null;

  /** 同じ理由の銘柄数を数え、最多の理由を代表として選ぶ */
  const counts = new Map<BotBlockReason, string[]>();
  for (const s of waiting) {
    const reasons = s.blocks.length > 0 ? s.blocks : (["NO_SIGNAL"] as BotBlockReason[]);
    for (const r of reasons) {
      const list = counts.get(r) ?? [];
      list.push(s.symbol);
      counts.set(r, list);
    }
  }
  if (counts.size === 0) return null;

  const ranked = [...counts.entries()].sort((a, b) => b[1].length - a[1].length);
  const [topReason, topSymbols] = ranked[0];
  const head = botBlockReasonLabel(topReason);
  const symbolLabel = topSymbols.map(shortSymbol).join("・");

  if (ranked.length === 1) {
    return `${head}（${symbolLabel}）`;
  }
  const others = ranked
    .slice(1, 3)
    .map(([r, syms]) => `${botBlockReasonLabel(r)}（${syms.map(shortSymbol).join("・")}）`);
  return [`${head}（${symbolLabel}）`, ...others].join(" / ");
}

/** BTC/USDT → BTC */
export function shortSymbol(symbol: string): string {
  const slash = symbol.indexOf("/");
  return slash > 0 ? symbol.slice(0, slash) : symbol;
}

/** DB の jsonb / 文字列から安全に payload を組み立てる */
export function parseBotStatusRow(row: {
  symbols?: unknown;
  global_block?: unknown;
  updatedat?: unknown;
} | null): BotStatusPayload | null {
  if (row === null) return null;
  const rawSymbols = typeof row.symbols === "string" ? safeJson(row.symbols) : row.symbols;
  if (!Array.isArray(rawSymbols)) return null;

  const symbols: BotStatusSymbol[] = [];
  for (const item of rawSymbols) {
    if (typeof item !== "object" || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.symbol !== "string") continue;
    symbols.push({
      symbol: o.symbol,
      position:
        o.position === "LONG" || o.position === "SHORT" ? o.position : null,
      perfectLong: o.perfectLong === true,
      perfectShort: o.perfectShort === true,
      blocks: Array.isArray(o.blocks)
        ? o.blocks.filter((b): b is BotBlockReason => typeof b === "string" && b in BLOCK_LABELS)
        : [],
      cooldownRemainingMs:
        typeof o.cooldownRemainingMs === "number" && o.cooldownRemainingMs > 0
          ? o.cooldownRemainingMs
          : undefined,
      detail: typeof o.detail === "string" && o.detail.length > 0 ? o.detail : undefined,
    });
  }

  return {
    symbols,
    globalBlock: typeof row.global_block === "string" ? row.global_block : null,
    updatedAt: typeof row.updatedat === "string" ? row.updatedat : new Date().toISOString(),
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
