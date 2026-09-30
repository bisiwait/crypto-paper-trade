"use client";

import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import useSWR from "swr";
import type {
  AutoscaleInfoProvider,
  IChartApi,
  ISeriesApi,
  SeriesMarker,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  PriceScaleMode,
  createChart,
  createSeriesMarkers,
  isBusinessDay,
} from "lightweight-charts";
import type { ISeriesMarkersPluginApi } from "lightweight-charts";
import {
  type ChartTimeframe,
  CHART_OHLCV_LIMIT as OHLCV_LIMIT,
  CHART_TIMEFRAMES,
  DEFAULT_CHART_TIMEFRAME,
  clientChartOhlcvExchangeId,
  clientMarketExchangeId,
  marketOhlcvSwrKey,
  marketTickerSwrKey,
} from "./lib/market-chart-cache";
import { formatMarketFetchErrorMessage } from "@/src/lib/market-fetch-error-format";
import { fetchMarketOhlcvFromApi, fetchMarketTickerFromApi } from "./lib/market-api-client";
import { formatBangkokDateTime } from "./lib/dashboard-datetime";
import { MARKET_TICKER_POLL_MS } from "./lib/dashboard-poll-config";

const OHLCV_EXCHANGE_LABEL = clientChartOhlcvExchangeId().toUpperCase();
const TICKER_EXCHANGE_LABEL = clientMarketExchangeId().toUpperCase();
import type { CurrencyCode } from "./currency-context";
const DEFAULT_TICKER_POLL_MS = MARKET_TICKER_POLL_MS;
const TIMEFRAME_SWITCH_DEBOUNCE_MS = 160;
/** チャート用 SWR のみ。長すぎると時間足切替後も同一キャッシュで「変わらない」ように見える */
const OHLCV_CHART_SWR_DEDUP_MS = 15_000;
const OHLCV_CHART_ERROR_HEADING = "データ取得エラー";
const OHLCV_NO_DATA_MSG = "データがありません";

/** ccxt / MEXC の OHLCV バー始点: 通常は ms（例 1.77e12）。1e12 未満は秒とみなして ms に揃える */
function normalizeOhlcvOpenTimeToMs(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  if (raw > 1e15) return Math.round(raw / 1000);
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

/** filter 済み row[0]（ms）→ lightweight-charts の time（Unix 秒） */
/** ローソクの時間軸ラベル・十字線（Unix 秒 / BusinessDay をバンコク時刻で表示） */
function formatCandlestickTimeAxisBangkok(time: Time): string {
  if (typeof time === "number") {
    return formatBangkokDateTime(new Date(time * 1000));
  }
  if (typeof time === "string") {
    return formatBangkokDateTime(new Date(time));
  }
  if (isBusinessDay(time)) {
    return formatBangkokDateTime(new Date(Date.UTC(time.year, time.month - 1, time.day)));
  }
  return "";
}

function ohlcvOpenMsToUnixSeconds(openMs: number): UTCTimestamp {
  if (!Number.isFinite(openMs) || openMs <= 0) return 0 as UTCTimestamp;
  let ms = openMs;
  if (ms < 1e12) ms *= 1000;
  return Math.floor(ms / 1000) as UTCTimestamp;
}

function formatOhlcvChartErrorMessage(detail: string): string {
  const d = detail.trim();
  return d ? `${OHLCV_CHART_ERROR_HEADING}\n${d}` : OHLCV_CHART_ERROR_HEADING;
}

function isOhlcvNoDataMessage(msg: string | null): boolean {
  return msg === OHLCV_NO_DATA_MSG;
}
/** 既定の価格スケールが IQR ベースの本体帯より十分広いとき、外れ値で縦軸が潰れないようスケールを抑制 */
const OUTLIER_AUTOSCALE_RATIO = 2.5;
const ROBUST_SCALE_PAD = 0.08;

/**
 * 0 / null / 非有限・矛盾 OHLC を除外（左端の垂直変形の主因）
 */
function filterValidOhlcv(rows: unknown): number[][] {
  if (!Array.isArray(rows)) return [];
  const out: number[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const tsMs = normalizeOhlcvOpenTimeToMs(Number(row[0]));
    if (tsMs === null) continue;
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    if (![o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) continue;
    if (h < l) continue;
    if (o < l || o > h || c < l || c > h) continue;
    const vol =
      row.length > 5 && Number.isFinite(Number(row[5])) ? Number(row[5]) : 0;
    out.push([tsMs, o, h, l, c, vol]);
  }
  out.sort((a, b) => Number(a[0]) - Number(b[0]));
  return out;
}

/** 代表ペアのざっくりレンジ（別銘柄の取り違えや指数の取り違えの気づき用） */
function tickerSanityHint(symbol: string, last: number): string | null {
  const s = symbol.trim();
  const ranges: Record<string, [number, number]> = {
    "BTC/USDT": [2_000, 600_000],
    "ETH/USDT": [150, 50_000],
    "SOL/USDT": [1, 8_000],
  };
  const r = ranges[s];
  if (!r) return null;
  if (last < r[0] || last > r[1]) {
    return `${s} の last=${last.toFixed(2)} は想定レンジ [${r[0]}, ${r[1]}] 外です。${TICKER_EXCHANGE_LABEL} 本番の現物と ccxt のシンボル表記を確認してください。`;
  }
  return null;
}

function priceFormatForSymbol(symbol: string): { precision: number; minMove: number } {
  const s = symbol.trim();
  if (s.startsWith("BTC/")) return { precision: 2, minMove: 0.01 };
  if (s.startsWith("ETH/")) return { precision: 2, minMove: 0.01 };
  if (s.startsWith("SOL/")) return { precision: 2, minMove: 0.01 };
  return { precision: 2, minMove: 0.01 };
}

type TickerMasterCallback = (sym: string, last: number) => void;

function timeframeToPeriodMs(timeframe: string): number {
  const m = /^(\d+)m$/i.exec(timeframe);
  const h = /^(\d+)h$/i.exec(timeframe);
  const d = /^(\d+)d$/i.exec(timeframe);
  if (m) return Number(m[1]) * 60 * 1000;
  if (h) return Number(h[1]) * 60 * 60 * 1000;
  if (d) return Number(d[1]) * 24 * 60 * 60 * 1000;
  return 15 * 60 * 1000;
}

/** 約定時刻をローソクの始点時刻（ms）に揃える */
function snapOpenTimeMs(tradeMs: number, timeframe: string): number {
  const periodMs = timeframeToPeriodMs(timeframe);
  return Math.floor(tradeMs / periodMs) * periodMs;
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * 各バーの low/high をプールして Tukey fences（IQR×1.5）外れ値を除いた最小・最大（価格スケール調整用）
 */
function iqrRobustPriceRange(
  candles: readonly { low: number; high: number }[]
): { min: number; max: number } | null {
  const pts: number[] = [];
  for (const c of candles) {
    if (Number.isFinite(c.low) && Number.isFinite(c.high)) {
      pts.push(c.low, c.high);
    }
  }
  if (pts.length < 10) return null;
  pts.sort((a, b) => a - b);
  const q1 = quantileSorted(pts, 0.25);
  const q3 = quantileSorted(pts, 0.75);
  if (!Number.isFinite(q1) || !Number.isFinite(q3)) return null;
  const iqr = q3 - q1;
  const lowFence = q1 - 1.5 * iqr;
  const highFence = q3 + 1.5 * iqr;
  const inliers = pts.filter((p) => p >= lowFence && p <= highFence);
  if (inliers.length < 2) return { min: pts[0]!, max: pts[pts.length - 1]! };
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of inliers) {
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;
  return { min: lo, max: hi };
}

/** `row[0]` は filterValidOhlcv 済みのバー始点（ミリ秒 UTC）。time は必ず秒に正規化 */
function ohlcvToCandles(ohlcv: number[][]): {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
}[] {
  return ohlcv.map((row) => ({
    time: ohlcvOpenMsToUnixSeconds(Number(row[0])),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
  }));
}

type CandleInput = {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
};

/**
 * setData 前に lightweight-charts 向け形式を最終検証する。
 * 無効値を混ぜるとシリーズ描画が崩れるため、ここで安全に除外する。
 */
function sanitizeCandlesForSeries(rows: CandleInput[]): CandleInput[] {
  const out: CandleInput[] = [];
  for (const c of rows) {
    const time = Number(c.time);
    const open = Number(c.open);
    const high = Number(c.high);
    const low = Number(c.low);
    const close = Number(c.close);
    if (!Number.isFinite(time) || time <= 0) continue;
    if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
    if (high < low) continue;
    if (open < low || open > high || close < low || close > high) continue;
    out.push({
      time: Math.floor(time) as UTCTimestamp,
      open,
      high,
      low,
      close,
    });
  }
  out.sort((a, b) => (a.time as number) - (b.time as number));
  return out;
}

export type CandleChartTrade = {
  executedat: string;
  side: string;
  price: number;
};

type Props = {
  /** ccxt 形式 e.g. BTC/USDT */
  symbol: string;
  trades: CandleChartTrade[];
  openPosition: { entryPrice: number } | null;
  /** 画面上の評価額などで使う Ticker をチャート側が単一ソースとして親へ伝播 */
  onTickerMaster?: (symbol: string, last: number) => void;
  /** Ticker を親へ送るポーリング間隔。選択ペアの「正」となる更新のたびに呼ばれる。 */
  tickerPollMs?: number;
  displayCurrency: CurrencyCode;
  usdJpyRate: number;
};

type BoundaryState = { hasError: boolean; message: string };

class PairChartErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    const message = error instanceof Error ? error.message : "ローソク足描画中に不明なエラーが発生しました。";
    return { hasError: true, message };
  }

  componentDidCatch() {
    // ローカル表示で回復。画面全体を止めないために握りつぶす。
  }

  render() {
    if (this.state.hasError) {
      return (
        <section className="overflow-hidden rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 backdrop-blur-xl md:p-5">
          <h3 className="text-sm font-semibold text-amber-100">チャートの描画で問題が発生しました</h3>
          <p className="mt-1 text-xs text-amber-100/90">
            {this.state.message || "価格データの形式を確認してください。"}
          </p>
          <p className="mt-2 text-[11px] text-amber-100/80">
            他のカードやテーブル表示は継続しています。時間足を切り替えるか再読み込みしてください。
          </p>
        </section>
      );
    }
    return this.props.children;
  }
}

function PairCandlestickChartInner({
  symbol,
  trades,
  openPosition,
  onTickerMaster,
  tickerPollMs = DEFAULT_TICKER_POLL_MS,
  displayCurrency,
  usdJpyRate,
}: Props) {
  const tickerMasterRef = useRef<TickerMasterCallback | undefined>(undefined);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    tickerMasterRef.current = onTickerMaster;
  }, [onTickerMaster]);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick", Time> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const entryLineRef = useRef<ReturnType<ISeriesApi<"Candlestick", Time>["createPriceLine"]> | null>(
    null
  );
  const [status, setStatus] = useState<{ loading: boolean; error: string | null }>({
    loading: true,
    error: null,
  });
  const [ohlcvSlowBanner, setOhlcvSlowBanner] = useState<string | null>(null);
  const [ohlcvRows, setOhlcvRows] = useState<number[][] | null>(null);
  /** BUY/SELL/SHORT/COVER のシリーズマーカー表示（ローソク本体は常に表示） */
  const [showTradeMarkers, setShowTradeMarkers] = useState(true);
  /** ローソクの時間足（fetchOHLCV に渡す timeframe と一致） */
  const [chartTf, setChartTf] = useState<ChartTimeframe>(DEFAULT_CHART_TIMEFRAME);
  const [pendingChartTf, setPendingChartTf] = useState<ChartTimeframe>(DEFAULT_CHART_TIMEFRAME);
  /** autoscale が参照。ロード済みローソクの low/high から外れ値を除いた縦軸レンジを推定する。 */
  const candlesForScaleRef = useRef<Array<{ low: number; high: number }>>([]);
  /** development のみ、OHLCV 先頭バーの時刻（ms→秒）を一度ログする */
  const ohlcvTimeDebugKeyRef = useRef<string>("");
  /** ローソク・マーカーは USD 生値。軸ラベルのみ JPY 換算で読む */
  const chartAxisDisplayRef = useRef({ displayCurrency, usdJpyRate });

  useEffect(() => {
    chartAxisDisplayRef.current = { displayCurrency, usdJpyRate };
  }, [displayCurrency, usdJpyRate]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      queueMicrotask(() => {
        setChartTf(pendingChartTf);
      });
    }, TIMEFRAME_SWITCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [pendingChartTf]);

  /** SWR がキー単位で結果を捨てるため、fetch 内で abort しない（自前 abort が連続中断→永遠ロードの原因になる） */
  const ohlcvFetcher = useCallback(
    async ([, , sym, timeframe, limit]: ReturnType<typeof marketOhlcvSwrKey>) =>
      fetchMarketOhlcvFromApi(sym, timeframe, limit),
    []
  );

  const ohlcvSwrKey = useMemo(() => marketOhlcvSwrKey(symbol, chartTf), [symbol, chartTf]);

  const {
    data: rawOhlcv,
    error: ohlcvError,
    isLoading: ohlcvLoading,
    isValidating: ohlcvValidating,
    mutate: mutateOhlcv,
  } = useSWR(ohlcvSwrKey, ohlcvFetcher, {
    revalidateOnMount: true,
    dedupingInterval: OHLCV_CHART_SWR_DEDUP_MS,
    /** クライアント側タイムアウトの Abort は SWR が延々リトライしないようにする */
    shouldRetryOnError: (err) => {
      if (err instanceof DOMException && err.name === "TimeoutError") return false;
      if (err instanceof Error && err.name === "AbortError") return false;
      return true;
    },
  });

  const isTfDebouncing = pendingChartTf !== chartTf;
  /** 取得待ちでボタンを塞がない（MEXC 等で遅延しても別足へ切替・前リクエスト abort 可） */
  const disableTimeframeSwitch = isTfDebouncing;

  const { data: tickerLast } = useSWR(
    marketTickerSwrKey(symbol),
    ([, , sym]: readonly [string, string, string]) => fetchMarketTickerFromApi(sym),
    {
      refreshInterval: tickerPollMs > 0 ? tickerPollMs : undefined,
      revalidateOnFocus: false,
      dedupingInterval: tickerPollMs > 0 ? Math.min(tickerPollMs, 2_000) : 2_000,
    }
  );

  const tickerHintDisplay = useMemo(() => {
    if (tickerLast === undefined || !Number.isFinite(tickerLast)) return null;
    return tickerSanityHint(symbol, tickerLast);
  }, [symbol, tickerLast]);

  useEffect(() => {
    if (tickerLast === undefined || !Number.isFinite(tickerLast)) return;
    const sym = symbol;
    const last = tickerLast;
    queueMicrotask(() => {
      tickerMasterRef.current?.(sym, last);
    });
  }, [symbol, tickerLast]);

  /** 取得中はチャート上で操作を受け付けず、スピナーで視覚フィードバック */
  const showOhlcvSpinner =
    Boolean(ohlcvLoading && rawOhlcv === undefined && !ohlcvError);

  useEffect(() => {
    queueMicrotask(() => setOhlcvSlowBanner(null));
    if (!ohlcvLoading || rawOhlcv !== undefined || ohlcvError) return undefined;
    const t = window.setTimeout(() => {
      setOhlcvSlowBanner("一時的な接続エラーです。リトライ中...");
      void mutateOhlcv();
    }, 5_000);
    return () => window.clearTimeout(t);
  }, [ohlcvLoading, rawOhlcv, ohlcvError, mutateOhlcv, ohlcvSwrKey]);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;

    const chart = createChart(wrap, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "rgba(15, 23, 42, 0.95)" },
        textColor: "#cbd5e1",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "rgba(148, 163, 184, 0.12)" },
        horzLines: { color: "rgba(148, 163, 184, 0.12)" },
      },
      crosshair: { mode: CrosshairMode.Normal },
      localization: {
        locale: "ja-JP",
        timeFormatter: formatCandlestickTimeAxisBangkok,
      },
      timeScale: { borderColor: "rgba(255,255,255,0.1)", rightOffset: 4 },
      rightPriceScale: {
        borderColor: "rgba(255,255,255,0.1)",
        autoScale: true,
        mode: PriceScaleMode.Normal,
        scaleMargins: { top: 0.12, bottom: 0.18 },
        alignLabels: true,
      },
    });

    const pf = priceFormatForSymbol(symbol);
    const jpyAxisFormatter = new Intl.NumberFormat("ja-JP", {
      style: "currency",
      currency: "JPY",
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    });
    const usdAxisFormatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#34d399",
      downColor: "#fb7185",
      borderVisible: false,
      wickUpColor: "#6ee7b7",
      wickDownColor: "#fda4af",
      priceFormat: {
        type: "custom",
        minMove: pf.minMove,
        formatter: (p: number) => {
          if (!Number.isFinite(p)) return "";
          const { displayCurrency: cur, usdJpyRate: fxRaw } = chartAxisDisplayRef.current;
          if (cur === "JPY") {
            const fx = Number.isFinite(fxRaw) && fxRaw > 0 ? fxRaw : 150;
            return jpyAxisFormatter.format(p * fx);
          }
          return usdAxisFormatter.format(p);
        },
      },
      autoscaleInfoProvider: ((original) => {
        const res = original();
        if (!res?.priceRange) return res;

        const robust = iqrRobustPriceRange(candlesForScaleRef.current);
        const dMin = res.priceRange.minValue;
        const dMax = res.priceRange.maxValue;
        const spanDef = dMax - dMin;

        if (robust && robust.max > robust.min) {
          const spanRob = robust.max - robust.min;
          if (spanRob > 0 && spanDef > spanRob * OUTLIER_AUTOSCALE_RATIO) {
            const pad = spanRob * ROBUST_SCALE_PAD;
            return {
              priceRange: {
                minValue: robust.min - pad,
                maxValue: robust.max + pad,
              },
              margins: { above: 24, below: 28 },
            };
          }
        }

        return {
          priceRange: res.priceRange,
          margins: { above: 24, below: 28 },
        };
      }) satisfies AutoscaleInfoProvider,
    });

    const markersPlugin = createSeriesMarkers(series);

    chartRef.current = chart;
    seriesRef.current = series;
    markersPluginRef.current = markersPlugin;

    const ro = new ResizeObserver(() => {
      chart.timeScale().fitContent();
    });
    ro.observe(wrap);

    return () => {
      ro.disconnect();
      if (entryLineRef.current && seriesRef.current) {
        seriesRef.current.removePriceLine(entryLineRef.current);
      }
      entryLineRef.current = null;
      markersPlugin.detach();
      markersPluginRef.current = null;
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, [symbol]);

  /** 表示通貨・為替レート変更時に価格軸ラベル（formatter が ref を参照）を再描画しやすくする */
  useEffect(() => {
    chartRef.current?.timeScale().fitContent();
  }, [displayCurrency, usdJpyRate]);

  useEffect(() => {
    queueMicrotask(() => {
      candlesForScaleRef.current = [];
      const isAbortError =
        ohlcvError instanceof Error &&
        (ohlcvError.name === "AbortError" || /aborted/i.test(ohlcvError.message));
      const errMsg =
        isAbortError
          ? null
          : ohlcvError instanceof Error
            ? ohlcvError.message
            : ohlcvError
              ? String(ohlcvError)
              : null;

      if (errMsg) {
        setStatus({
          loading: false,
          error: formatOhlcvChartErrorMessage(formatMarketFetchErrorMessage(errMsg)),
        });
        setOhlcvRows(null);
        candlesForScaleRef.current = [];
        seriesRef.current?.setData([]);
        return;
      }

      if (rawOhlcv === undefined) {
        setOhlcvRows(null);
        candlesForScaleRef.current = [];
        seriesRef.current?.setData([]);
        if (ohlcvLoading) {
          setStatus({ loading: true, error: null });
        } else {
          const swallowedAbort =
            ohlcvError instanceof Error &&
            (ohlcvError.name === "AbortError" || /aborted/i.test(ohlcvError.message));
          if (swallowedAbort) {
            setStatus({ loading: false, error: null });
          } else {
            setStatus({
              loading: false,
              error: formatOhlcvChartErrorMessage(
                "応答がありませんでした。ネットワークまたは取引所の状態を確認してください。"
              ),
            });
          }
        }
        return;
      }

      try {
        if (!Array.isArray(rawOhlcv)) {
          setOhlcvRows(null);
          candlesForScaleRef.current = [];
          seriesRef.current?.setData([]);
          setStatus({
            loading: false,
            error: formatOhlcvChartErrorMessage("OHLCV のレスポンス形式が不正です（配列ではありません）。"),
          });
          return;
        }

        if (rawOhlcv.length === 0) {
          setOhlcvRows(null);
          candlesForScaleRef.current = [];
          seriesRef.current?.setData([]);
          setStatus({ loading: false, error: OHLCV_NO_DATA_MSG });
          return;
        }

        const cleaned = filterValidOhlcv(rawOhlcv);
        if (cleaned.length === 0) {
          setOhlcvRows(null);
          candlesForScaleRef.current = [];
          seriesRef.current?.setData([]);
          setStatus({
            loading: false,
            error: formatOhlcvChartErrorMessage(
              "有効な OHLCV がありません（欠損・矛盾バーを除外した結果が空）。"
            ),
          });
          return;
        }

        if (process.env.NODE_ENV === "development") {
          const dk = `${symbol}|${chartTf}`;
          if (ohlcvTimeDebugKeyRef.current !== dk) {
            ohlcvTimeDebugKeyRef.current = dk;
            const t0 = cleaned[0]![0]!;
            console.debug("[pair-candlestick-chart][OHLCV time]", {
              symbol,
              chartTf,
              barOpenStoredMs: t0,
              chartUnixSeconds: ohlcvOpenMsToUnixSeconds(t0),
              barCount: cleaned.length,
            });
          }
        }

        setOhlcvRows(cleaned);
        const candles = ohlcvToCandles(cleaned);
        const safeCandles = sanitizeCandlesForSeries(candles);
        if (safeCandles.length === 0) {
          setStatus({
            loading: false,
            error: formatOhlcvChartErrorMessage(
              "OHLCV の形式が不正です（time / OHLC がチャート用に使えません）。"
            ),
          });
          seriesRef.current?.setData([]);
          candlesForScaleRef.current = [];
          return;
        }
        candlesForScaleRef.current = safeCandles.map((c) => ({ low: c.low, high: c.high }));
        seriesRef.current?.setData(safeCandles);
        chartRef.current?.timeScale().fitContent();
        setStatus({ loading: false, error: null });
      } catch (e) {
        const message =
          e instanceof Error ? e.message : "チャートデータの変換時にエラーが発生しました。";
        setStatus({ loading: false, error: formatOhlcvChartErrorMessage(message) });
        seriesRef.current?.setData([]);
        candlesForScaleRef.current = [];
      }
    });
  }, [rawOhlcv, ohlcvError, ohlcvLoading, symbol, chartTf]);

  useEffect(() => {
    const series = seriesRef.current;
    const markersApi = markersPluginRef.current;
    if (!series || !markersApi) return;

    if (entryLineRef.current) {
      series.removePriceLine(entryLineRef.current);
      entryLineRef.current = null;
    }

    if (openPosition && Number.isFinite(openPosition.entryPrice) && openPosition.entryPrice > 0) {
      entryLineRef.current = series.createPriceLine({
        price: openPosition.entryPrice,
        color: "#38bdf8",
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "建値",
      });
    }

    if (!ohlcvRows?.length) {
      markersApi.setMarkers([]);
      return;
    }

    if (!showTradeMarkers) {
      markersApi.setMarkers([]);
      return;
    }

    const barTimes = new Set(ohlcvRows.map((row) => Math.floor(Number(row[0]) / 1000)));

    const markers: SeriesMarker<Time>[] = [];

    for (const t of trades) {
      const side = String(t.side).toUpperCase();
      const tradeMs = new Date(t.executedat).getTime();
      if (!Number.isFinite(tradeMs)) continue;
      const snappedMs = snapOpenTimeMs(tradeMs, chartTf);
      let timeSec = Math.floor(snappedMs / 1000) as UTCTimestamp;
      if (!barTimes.has(timeSec)) {
        const periodMs = timeframeToPeriodMs(chartTf);
        let found: number | null = null;
        for (let d = 1; d <= 6; d++) {
          const backward = Math.floor((snappedMs - d * periodMs) / 1000);
          const forward = Math.floor((snappedMs + d * periodMs) / 1000);
          if (barTimes.has(backward)) {
            found = backward;
            break;
          }
          if (barTimes.has(forward)) {
            found = forward;
            break;
          }
        }
        if (found !== null) timeSec = found as UTCTimestamp;
      }

      let shape: SeriesMarker<Time>["shape"];
      let color: string;
      let label: string;
      if (side === "BUY") {
        shape = "arrowUp";
        color = "#34d399";
        label = "▲ BUY";
      } else if (side === "COVER") {
        shape = "arrowUp";
        color = "#6ee7b7";
        label = "▲ COVER";
      } else if (side === "SELL") {
        shape = "arrowDown";
        color = "#fb7185";
        label = "▼ SELL";
      } else if (side === "SHORT") {
        shape = "arrowDown";
        color = "#fda4af";
        label = "▼ SHORT";
      } else continue;

      const px = Number(t.price);
      if (!Number.isFinite(px) || px <= 0) continue;
      markers.push({
        time: timeSec,
        position: "atPriceMiddle",
        price: px,
        shape,
        color,
        size: 2,
        text: label,
      });
    }

    markers.sort((a, b) => (a.time as number) - (b.time as number));
    markersApi.setMarkers(markers);
  }, [trades, openPosition, ohlcvRows, chartTf, showTradeMarkers]);

  return (
    <section className="overflow-hidden rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl md:p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">
            {symbol} ローソク足{" "}
            <span className="text-xs font-normal text-zinc-400">
              ({chartTf} · OHLC=USD · 軸 {displayCurrency} · OHLCV {OHLCV_EXCHANGE_LABEL} · Ticker{" "}
              {TICKER_EXCHANGE_LABEL} · ccxt)
            </span>
          </h3>
          <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="時間足">
            <span className="mr-1 text-[11px] uppercase tracking-wide text-zinc-500">時間足</span>
            {CHART_TIMEFRAMES.map((tf) => {
              const sel = pendingChartTf === tf;
              return (
                <button
                  key={tf}
                  type="button"
                  disabled={disableTimeframeSwitch}
                  aria-busy={disableTimeframeSwitch}
                  aria-pressed={sel}
                  onClick={() => setPendingChartTf(tf)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                    sel
                      ? "bg-teal-500/25 text-teal-200 ring-1 ring-teal-500/45"
                      : "bg-white/5 text-zinc-300 ring-1 ring-white/10 hover:bg-white/10 hover:text-zinc-100"
                  } disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  {tf}
                </button>
              );
            })}
            <span
              className="mx-1 hidden h-4 w-px shrink-0 bg-white/15 sm:inline-block"
              aria-hidden
            />
            <span className="mr-0.5 text-[11px] uppercase tracking-wide text-zinc-500 sm:ml-1">
              約定
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={showTradeMarkers}
              aria-label="約定マーカーの表示切替"
              onClick={() => setShowTradeMarkers((v) => !v)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                showTradeMarkers
                  ? "bg-sky-500/20 text-sky-100 ring-1 ring-sky-500/40"
                  : "bg-white/5 text-zinc-400 ring-1 ring-white/10 hover:bg-white/10 hover:text-zinc-200"
              }`}
            >
              {showTradeMarkers ? "マーカー ON" : "マーカー OFF"}
            </button>
          </div>
          <p className="mt-1 text-xs text-zinc-500">
            OHLCV は{" "}
            <span className="text-zinc-400">{OHLCV_EXCHANGE_LABEL}</span>、Ticker は{" "}
            <span className="text-zinc-400">{TICKER_EXCHANGE_LABEL}</span> の公開データ（API Route 経由）。ブラウザから
            ccxt は呼びません。
          </p>
          {tickerHintDisplay ? (
            <p className="mt-2 text-xs text-amber-200/90">{tickerHintDisplay}</p>
          ) : null}
          {!status.loading && !status.error && ohlcvRows != null && ohlcvRows.length > 0 ? (
            <p className="mt-1 text-xs text-zinc-500">
              表示中のバー数: {ohlcvRows.length}（要求 {OHLCV_LIMIT}、不正値は除外）
            </p>
          ) : null}
        </div>
        <div className="text-xs text-zinc-400">
          {showOhlcvSpinner ? (
            <span className="text-zinc-500">読み込み中…</span>
          ) : status.loading ? (
            "読み込み中…"
          ) : status.error ? (
            <span
              className={`whitespace-pre-line ${isOhlcvNoDataMessage(status.error) ? "text-zinc-400" : "text-rose-300"}`}
            >
              {status.error}
            </span>
          ) : (
            <span>
              サーバー API（OHLCV {OHLCV_EXCHANGE_LABEL} / Ticker {TICKER_EXCHANGE_LABEL} mainnet）
              {ohlcvValidating ? (
                <span className="text-zinc-600"> · キャッシュ更新中</span>
              ) : null}
            </span>
          )}
        </div>
      </div>
      <div className="relative h-[300px] w-full min-h-[260px]">
        <div ref={wrapRef} className="absolute inset-0 z-0 min-h-[260px]" />
        {status.error && !showOhlcvSpinner ? (
          <div
            className="absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-zinc-950/88 px-4 backdrop-blur-[2px]"
            role={isOhlcvNoDataMessage(status.error) ? "status" : "alert"}
          >
            <p
              className={`max-w-md text-center text-sm font-medium whitespace-pre-line ${
                isOhlcvNoDataMessage(status.error) ? "text-zinc-300" : "text-rose-200"
              }`}
            >
              {status.error}
            </p>
          </div>
        ) : null}
        {showOhlcvSpinner ? (
          <div
            aria-busy="true"
            aria-label="ローソク足を読み込み中です"
            className="absolute inset-0 z-10 flex cursor-wait items-center justify-center rounded-xl bg-zinc-950/80 backdrop-blur-[2px]"
          >
            <div className="pointer-events-none flex flex-col items-center gap-3 px-4">
              <div
                className="h-11 w-11 shrink-0 animate-spin rounded-full border-2 border-zinc-600 border-t-teal-400"
                role="status"
              />
              <p className="text-center text-xs font-medium text-zinc-300">OHLCV 取得中…</p>
              {ohlcvSlowBanner ? (
                <p className="max-w-[260px] text-center text-[11px] font-medium leading-snug text-amber-200/95">
                  {ohlcvSlowBanner}
                </p>
              ) : null}
              <p className="max-w-[220px] text-center text-[11px] leading-snug text-zinc-500">
                読み込み中でも時間足は切り替え可能です。
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default function PairCandlestickChart(props: Props) {
  return (
    <PairChartErrorBoundary>
      <PairCandlestickChartInner {...props} />
    </PairChartErrorBoundary>
  );
}
