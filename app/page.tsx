"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { isSupabaseConfigured, supabase } from "../src/lib/supabase";
import { useCurrency } from "./currency-context";
import { clientMarketExchangeId } from "./lib/market-chart-cache";
import { formatSpotUnitPrice } from "./lib/format-spot-price";
import { fetchMarketTickerFromApi } from "./lib/market-api-client";
import {
  readAllMarkPricesFromLocalCache,
  writeMarkPriceToLocalCache,
} from "./lib/mark-price-local-cache";
import {
  DASHBOARD_TIME_ZONE_SHORT_LABEL,
  formatBangkokDateTime,
  formatBangkokTimeOnly,
  formatRelativeAgoBangkok,
} from "./lib/dashboard-datetime";
import { getPaperTakerFeeRate, paperTakerLegFeeUsd } from "../src/exchanges/paper-fee-rates";
import { MarketPricesProvider } from "./market-prices-context";
import {
  TRADING_PAIRS,
  TRADING_PAIR_KEYS_ORDERED,
  type TradingPairKey,
  DEFAULT_TRADING_PAIR_KEY,
} from "../src/lib/trading-pairs";
import WhaleMovesClient from "./whale-moves-client";
import BtcOnchainCexClient from "./btc-onchain-cex-client";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";
import { DELTA_BOOK_SYMBOL, parseDeltaBookSnapshot, type DeltaBookQuote } from "../src/lib/delta-book";
import {
  botBlockReasonLabel,
  parseBotStatusRow,
  shortSymbol,
  summarizeNoPositionReason,
  type BotStatusPayload,
} from "../src/lib/bot-status";
import {
  type RoundTripSettlementMaps,
  type TradeSettlementRow,
  buildRoundTripSettlementMaps,
  displayNetPnlForClosingRow,
  feeUsdForExecution,
  floatingPnlUsdForOpenEntryRow,
  isClosingTradeSide,
  isOpenEntryRow,
  legFeeUsd,
  toFiniteNumber,
  tradeQuantity,
  tradeRowKey,
} from "@/src/lib/trade-settlement-maps";
import { DASHBOARD_SUPABASE_POLL_MS, MARKET_TICKER_POLL_MS } from "./lib/dashboard-poll-config";
/** Supabase ダッシュボード取得のクライアント側待ち上限（ms）。settings は単独、他は Promise.all で同一 signal 共有 */
const DASHBOARD_SUPABASE_FETCH_TIMEOUT_MS = 60_000;
/** タイムアウト等の一時失敗後、`fetchDashboardData` を再試行するまでの待ち（ms） */
const DASHBOARD_RETRY_AFTER_TRANSIENT_MS = 5_000;

function isTransientSupabaseFetchFailure(err: unknown): boolean {
  if (typeof DOMException !== "undefined" && err instanceof DOMException) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  }
  if (err instanceof Error && err.name === "TimeoutError") return true;
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  return (
    lower.includes("abort") ||
    raw.includes("aborted") ||
    raw.includes("signal has been aborted") ||
    lower.includes("timed out") ||
    raw === "Failed to fetch" ||
    raw === "Load failed" ||
    raw.includes("NetworkError") ||
    lower.includes("failed to fetch")
  );
}
const DASHBOARD_FEE_EXCHANGE_ID = clientMarketExchangeId();
const DASHBOARD_MARKET_LABEL = DASHBOARD_FEE_EXCHANGE_ID.toUpperCase();
const DASHBOARD_TAKER_FEE_PCT = getPaperTakerFeeRate(DASHBOARD_FEE_EXCHANGE_ID) * 100;
const DASHBOARD_FEE_HINT = `${DASHBOARD_MARKET_LABEL} 現物 Taker ${DASHBOARD_TAKER_FEE_PCT.toFixed(2)}%`;

function deltaQuoteDecision(quote: DeltaBookQuote, quotes: DeltaBookQuote[]): string {
  if (quote.hedged) return "両建て中";
  if (quotes.some((item) => item.hedged)) return "保有中は乗り換えない";
  if (quote.apr === null || quote.apr < 0.08) return "見送り";
  let best: DeltaBookQuote | null = null;
  for (const item of quotes) {
    if (item.apr === null || item.apr < 0.08) continue;
    if (!best || (best.apr !== null && item.apr > best.apr)) best = item;
  }
  if (best?.symbol === quote.symbol) return "新規候補";
  return "より高い銘柄があるため見送り";
}

function deltaEventLabel(reason: string): string {
  if (reason === "FUNDING_FEE_RECEIVED") return "ファンディング受取";
  if (reason === "HEDGE_OPENED") return "両建て開始";
  if (reason === "SAFETY_CLOSE_PRICE_SPIKE") return "価格が建値から30%上がったためクローズ";
  if (reason === "FUNDING_APR_EXIT") return "年利が8%を下回ったためクローズ";
  if (reason === "FUNDING_NEGATIVE_EXIT") return "ファンディングがマイナスのためクローズ";
  return reason;
}

type TradeRow = TradeSettlementRow;

function roundUsd2(value: number): number {
  return Math.round(value * 100) / 100;
}

function laterIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (!Number.isFinite(ta)) return b;
  if (!Number.isFinite(tb)) return a;
  return ta >= tb ? a : b;
}

/** エントリー行の「エントリー時現金に対する名目割合」（DB position_size_pct） */
function positionSizePctDisplay(trade: TradeRow): string {
  const side = String(trade.side).toUpperCase();
  if (side !== "BUY" && side !== "SHORT") return "—";
  const v = toFiniteNumber(trade.position_size_pct);
  if (v === null) return "—";
  return `${v.toFixed(1)}%`;
}

type PnlPercentCell = { text: string; tone: "up" | "down" | "flat" | "muted" };

/**
 * 決済行: 往復 Net ÷（エントリー価格×数量）の実現利損率（%）。
 * 未決済 BUY/SHORT: 現在 Ticker ベースの含み利損率（「含み」表記）。
 */
function pnlPercentCellForTradeRow(
  trade: TradeRow,
  maps: RoundTripSettlementMaps,
  net: number | null,
  floatPnl: number | null
): PnlPercentCell {
  const side = String(trade.side).toUpperCase();
  if (isClosingTradeSide(trade.side) && net !== null) {
    const key = tradeRowKey(trade);
    let pct = maps.pnlPercentByClosingKey.get(key);
    if (typeof pct !== "number" || !Number.isFinite(pct)) {
      const entryPx = maps.entryPriceByClosingKey.get(key);
      const denom =
        typeof entryPx === "number" && Number.isFinite(entryPx) && entryPx > 0
          ? entryPx * tradeQuantity(trade)
          : 0;
      pct = denom > 0 ? Math.round((net / denom) * 10_000) / 100 : NaN;
    }
    if (!Number.isFinite(pct)) {
      return { text: "—", tone: "muted" };
    }
    const text = `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`;
    const tone = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
    return { text, tone };
  }
  if ((side === "BUY" || side === "SHORT") && floatPnl !== null) {
    const denom = trade.price * tradeQuantity(trade);
    if (denom > 0) {
      const raw = (floatPnl / denom) * 100;
      const pct = Math.round(raw * 100) / 100;
      const text = `${pct > 0 ? "+" : ""}${pct.toFixed(2)}% 含み`;
      const tone = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
      return { text, tone };
    }
  }
  return { text: "—", tone: "muted" };
}

type BalanceRow = {
  id?: number;
  balance: number;
  executedat: string;
};

/** 残り時間（ms）を「1h 5m」「45s」のような短いラベルにする */
function formatRemainingLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function normalizeLatestBalance(row: unknown): BalanceRow | null {
  if (!row || typeof row !== "object") return null;
  const o = row as Record<string, unknown>;
  const executedat =
    typeof o.executedat === "string"
      ? o.executedat
      : typeof o.executed_at === "string"
        ? o.executed_at
        : null;
  if (!executedat) return null;
  const raw = o.balance;
  const balance =
    typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(balance)) return null;
  return { balance, executedat };
}

function ChartDisabledSpeedMode() {
  return (
    <section className="rounded-2xl border border-amber-400/25 bg-amber-950/20 px-4 py-3 text-center backdrop-blur-xl">
      <p className="text-sm font-medium text-amber-100/90">
        銘柄ローソク足チャートは Speed Mode で停止中（Ticker のみ）
      </p>
    </section>
  );
}

type PositionSnapshot = {
  symbol: string;
  quantity: number;
  entryPrice: number;
  markPrice: number | null;
  marketValue: number;
  floatingPnl: number;
  floatingPnlPercent: number;
};

export default function Home() {
  const { currency, setCurrency, usdJpyRate, fxFetchedAt, fxLoading, formatMoney, formatUsdOnly } =
    useCurrency();
  const [activePair, setActivePair] = useState<TradingPairKey>(DEFAULT_TRADING_PAIR_KEY);
  const [savingPair, setSavingPair] = useState(false);
  const [trades, setTrades] = useState<TradeRow[]>([]);
  const [latestBalance, setLatestBalance] = useState<BalanceRow | null>(null);
  const [latestTrade, setLatestTrade] = useState<TradeRow | null>(null);
  /** ボットの待機理由スナップショット（bot_status 未作成なら null のまま） */
  const [botStatus, setBotStatus] = useState<BotStatusPayload | null>(null);
  const [tradesLoading, setTradesLoading] = useState(true);
  /** 初回の Supabase ダッシュボード取得成功後 true（以降は前回データを表示しつつ再取得） */
  const [dashboardHydrated, setDashboardHydrated] = useState(false);
  /** タイムアウト等の一時失敗時のみ（全画面エラーにしない） */
  const [dashboardSoftNotice, setDashboardSoftNotice] = useState<string | null>(null);
  const dashboardHydratedRef = useRef(false);
  const dashboardRetryTimerRef = useRef<number | null>(null);
  /** ccxt の Ticker last（CCXT_EXCHANGE_ID）。Speed Mode ではチャートと独立して取得 */
  const [markPrices, setMarkPrices] = useState<Partial<Record<string, number>>>({});
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [debugText, setDebugText] = useState<string>("");
  /** ヘッダー表示ペアの Ticker 取得中（未取得時は「—」、取得済みなら前回価格を維持） */
  const [activePairTickerInFlight, setActivePairTickerInFlight] = useState(false);
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | "unsupported" | "unknown"
  >("unknown");
  const lastNotifiedTradeKeyRef = useRef<string>("");

  /** API 失敗時用の localStorage をマージ */
  useEffect(() => {
    const seeded = readAllMarkPricesFromLocalCache();
    if (Object.keys(seeded).length > 0) {
      queueMicrotask(() => {
        setMarkPrices((prev) => ({ ...seeded, ...prev }));
      });
    }
  }, [activePair]);

  /** 表示中ペアの Ticker のみ。Supabase ループとは別タイマーで非ブロッキング更新 */
  useEffect(() => {
    let cancelled = false;
    const sym = TRADING_PAIRS[activePair];

    let inFlight = false;
    const tick = () => {
      if (inFlight) return;
      inFlight = true;
      void (async () => {
        if (cancelled) return;
        setActivePairTickerInFlight(true);
        try {
          const last = await fetchMarketTickerFromApi(sym);
          if (cancelled || !Number.isFinite(last) || last <= 0) return;
          writeMarkPriceToLocalCache(sym, last);
          setMarkPrices((prev) => ({ ...prev, [sym]: last }));
          setUpdatedAt(new Date());
        } catch (e) {
          console.warn("[dashboard] primary ticker failed", e);
        } finally {
          inFlight = false;
          if (!cancelled) setActivePairTickerInFlight(false);
        }
      })();
    };

    tick();
    const id = window.setInterval(tick, MARKET_TICKER_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      setActivePairTickerInFlight(false);
    };
  }, [activePair]);

  useEffect(() => {
    let mounted = true;

    const clearScheduledDashboardRetry = () => {
      if (dashboardRetryTimerRef.current !== null) {
        clearTimeout(dashboardRetryTimerRef.current);
        dashboardRetryTimerRef.current = null;
      }
    };

    const scheduleDashboardRetry = () => {
      clearScheduledDashboardRetry();
      dashboardRetryTimerRef.current = window.setTimeout(() => {
        dashboardRetryTimerRef.current = null;
        void fetchDashboardData();
      }, DASHBOARD_RETRY_AFTER_TRANSIENT_MS);
    };

    const fetchDashboardData = async () => {
      if (!isSupabaseConfigured || !supabase) {
        if (mounted) {
          setError("Supabase が未設定です。.env.local を確認してください。");
          setTradesLoading(false);
          setDashboardHydrated(true);
          dashboardHydratedRef.current = true;
          setDashboardSoftNotice(null);
          clearScheduledDashboardRetry();
        }
        return;
      }

      try {
        const dashboardFetchSignal = () =>
          AbortSignal.timeout(DASHBOARD_SUPABASE_FETCH_TIMEOUT_MS);

        const { data: settingsData, error: settingsError } = await supabase
          .from("bot_settings")
          .select("active_pair, pnl_baseline_at")
          .eq("id", 1)
          .abortSignal(dashboardFetchSignal())
          .maybeSingle();

        if (settingsError) throw new Error(settingsError.message);

        const baselineRaw = (settingsData as { pnl_baseline_at?: unknown } | null)?.pnl_baseline_at;
        const pnlBaselineIsoFromSettings =
          typeof baselineRaw === "string" && baselineRaw.trim() !== ""
            ? baselineRaw.trim()
            : null;
        const { data: resetStartData, error: resetStartError } = await supabase
          .from("balances")
          .select("executedat")
          .ilike("reason", "RESET_START%")
          .order("executedat", { ascending: false })
          .limit(1)
          .abortSignal(dashboardFetchSignal())
          .maybeSingle();
        if (resetStartError) throw new Error(resetStartError.message);
        const resetStartIso =
          typeof (resetStartData as { executedat?: unknown } | null)?.executedat === "string"
            ? ((resetStartData as { executedat?: string }).executedat ?? null)
            : null;
        const pnlBaselineIso = laterIso(pnlBaselineIsoFromSettings, resetStartIso);

        let tradesQuery = supabase
          .from("trades")
          .select(
            "*"
          )
          .order("executedat", { ascending: false });
        if (pnlBaselineIso) {
          tradesQuery = tradesQuery.gte("executedat", pnlBaselineIso);
        }

        let latestTradeQuery = supabase
          .from("trades")
          .select(
            "*"
          )
          .order("executedat", { ascending: false })
          .limit(1);
        if (pnlBaselineIso) {
          latestTradeQuery = latestTradeQuery.gte("executedat", pnlBaselineIso);
        }

        const sig = dashboardFetchSignal();
        const [
          { data: tradesData, error: tradesError },
          { data: balanceData, error: balancesError },
          { data: latestTradeData, error: latestTradeError },
          { data: botStatusData, error: botStatusError },
        ] = await Promise.all([
          tradesQuery.abortSignal(sig),
          supabase
            .from("balances")
            .select("balance, executedat")
            .order("executedat", { ascending: false })
            .order("id", { ascending: false })
            .limit(1)
            .abortSignal(sig)
            .maybeSingle(),
          latestTradeQuery.abortSignal(sig).maybeSingle(),
          supabase
            .from("bot_status")
            .select("symbols, global_block, updatedat")
            .eq("id", 1)
            .abortSignal(sig)
            .maybeSingle(),
        ]);

        if (tradesError) throw new Error(tradesError.message);
        if (balancesError) throw new Error(balancesError.message);
        if (latestTradeError) throw new Error(latestTradeError.message);

        const pair = settingsData?.active_pair;
        if (pair && typeof pair === "string" && pair in TRADING_PAIRS && mounted) {
          setActivePair(pair as TradingPairKey);
        }

        if (mounted) {
          console.log("取得したデータ:", {
            activePair,
            activeSymbol: TRADING_PAIRS[activePair],
            tradesCount: tradesData?.length ?? 0,
            latestTradeData,
            /** maybeSingle: baseline 以降の約定が 0 件のとき null */
            latestTradeNote:
              latestTradeData == null
                ? "Supabase trades の最新1件が無し（pnl_baseline_at 適用後に行が0件）。取引所ローソク足 API とは別データ源です。"
                : "ok",
            latestBalanceData: balanceData,
            tradesPreview: (tradesData ?? []).slice(0, 3),
            tableNameCheck: "from('trades') / from('balances')",
          });
          setTrades((tradesData ?? []) as TradeRow[]);
          setLatestBalance(normalizeLatestBalance(balanceData) ?? null);
          setLatestTrade((latestTradeData ?? null) as TradeRow | null);
          /**
           * bot_status はダッシュボードの補助情報。マイグレーション未適用でも
           * 他の表示を落とさないため、エラー時は理由なし（null）として扱う。
           */
          setBotStatus(
            botStatusError ? null : parseBotStatusRow(botStatusData as never)
          );
          setTradesLoading(false);
          setError(null);
          clearScheduledDashboardRetry();
          setDashboardSoftNotice(null);
          dashboardHydratedRef.current = true;
          setDashboardHydrated(true);
          setDebugText(
            `trades=${tradesData?.length ?? 0}, latestTrade=${latestTradeData ? "ok" : "none"}, symbol=${TRADING_PAIRS[activePair]}`
          );
        }
      } catch (err) {
        if (!mounted) return;
        const raw = err instanceof Error ? err.message : String(err);
        console.error("fetchDashboardData error:", err);
        if (isTransientSupabaseFetchFailure(err)) {
          setError(null);
          setDashboardSoftNotice("接続を再試行しています…");
          scheduleDashboardRetry();
          setDebugText(
            `一時的な接続エラー（${DASHBOARD_RETRY_AFTER_TRANSIENT_MS / 1000}s 後に再フェッチ）: ${raw.slice(0, 120)}`
          );
          if (dashboardHydratedRef.current) {
            setTradesLoading(false);
          }
          return;
        }
        clearScheduledDashboardRetry();
        setDashboardSoftNotice(null);
        setError(`ダッシュボードデータの取得に失敗しました: ${raw}`);
        setDebugText(raw);
        setTradesLoading(false);
      }
    };

    void fetchDashboardData();
    const timer = window.setInterval(() => {
      void fetchDashboardData();
    }, DASHBOARD_SUPABASE_POLL_MS);

    return () => {
      mounted = false;
      window.clearInterval(timer);
      clearScheduledDashboardRetry();
    };
  }, [activePair]);

  /** 表示ペア以外の銘柄 Ticker。順次 fetch で API を同時多発させない */
  useEffect(() => {
    let cancelled = false;

    let secondaryInFlight = false;
    const pollSecondaryMarkPrices = async () => {
      if (secondaryInFlight) return;
      secondaryInFlight = true;
      try {
        const activeSym = TRADING_PAIRS[activePair];
        const pairKeys = [...TRADING_PAIR_KEYS_ORDERED];
        let anyOk = false;
        for (const pairKey of pairKeys) {
          if (cancelled) return;
          const symbol = TRADING_PAIRS[pairKey];
          if (symbol === activeSym) continue;
          try {
            const p = await fetchMarketTickerFromApi(symbol);
            if (cancelled) return;
            setMarkPrices((prev) => ({ ...prev, [symbol]: p }));
            anyOk = true;
          } catch {
            /* 直前の確定値を維持 */
          }
        }
        if (!cancelled && anyOk) setUpdatedAt(new Date());
      } finally {
        secondaryInFlight = false;
      }
    };

    void pollSecondaryMarkPrices();
    const id = window.setInterval(() => {
      void pollSecondaryMarkPrices();
    }, MARKET_TICKER_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [activePair]);

  useEffect(() => {
    queueMicrotask(() => {
      if (typeof window === "undefined" || !("Notification" in window)) {
        setNotificationPermission("unsupported");
        return;
      }
      setNotificationPermission(window.Notification.permission as NotificationPermission);
    });
  }, []);

  useEffect(() => {
    if (!latestTrade) return;
    if (notificationPermission !== "granted") return;

    const latestTradeKey = `${latestTrade.id ?? ""}-${latestTrade.executedat}-${latestTrade.side}-${latestTrade.price}`;
    if (lastNotifiedTradeKeyRef.current === latestTradeKey) return;
    lastNotifiedTradeKeyRef.current = latestTradeKey;

    const executedAtMs = new Date(latestTrade.executedat).getTime();
    if (!Number.isFinite(executedAtMs) || Date.now() - executedAtMs > 15_000) return;
    const sideU = String(latestTrade.side).toUpperCase();
    if (sideU !== "SELL" && sideU !== "COVER") return;
    const maps = buildRoundTripSettlementMaps(trades, DASHBOARD_FEE_EXCHANGE_ID);
    const net = displayNetPnlForClosingRow(latestTrade, maps);
    if (net === null || net <= 0) return;

    window.Notification?.requestPermission().then((permission) => {
      if (permission === "granted") {
        new window.Notification("利益確定しました", {
          body: `${latestTrade.symbol} ${latestTrade.side} / Net PnL ${net.toFixed(2)} USD`,
        });
      }
    });
  }, [latestTrade, notificationPermission, trades]);

  const updateActivePair = async (pair: TradingPairKey) => {
    setActivePair(pair);
    if (!isSupabaseConfigured || !supabase) {
      return;
    }
    setSavingPair(true);
    const { error: upsertError } = await supabase
      .from("bot_settings")
      .upsert({ id: 1, active_pair: pair }, { onConflict: "id" });
    if (upsertError) {
      setError(`通貨ペア更新に失敗しました: ${upsertError.message}`);
    }
    setSavingPair(false);
  };

  const activePairSymbol = TRADING_PAIRS[activePair];

  const closingSettlement = useMemo(
    () => buildRoundTripSettlementMaps(trades, DASHBOARD_FEE_EXCHANGE_ID),
    [trades]
  );

  const metrics = useMemo(() => {
    const chronological = [...trades].sort((a, b) => {
      const d =
        new Date(a.executedat).getTime() - new Date(b.executedat).getTime();
      if (d !== 0) return d;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

    let cashReplayed = INITIAL_BALANCE_USD;
    let cumulativeNetPnl = 0;
    let totalFees = 0;
    const positions = new Map<
      string,
      { quantity: number; entryPrice: number | null; hedged: boolean }
    >();

    for (const trade of chronological) {
      const current = positions.get(trade.symbol) ?? {
        quantity: 0,
        entryPrice: null,
        hedged: false,
      };
      const fee = legFeeUsd(trade, DASHBOARD_FEE_EXCHANGE_ID);
      const q = tradeQuantity(trade);
      totalFees += fee;
      const side = String(trade.side).toUpperCase();

      if (side === "BUY") {
        cashReplayed -= trade.price * q + fee;
        if (current.quantity < 0) {
          current.quantity = 0;
          current.entryPrice = null;
        } else {
          current.quantity = q;
          current.entryPrice = trade.price;
        }
      } else if (side === "SHORT") {
        if (current.quantity > 0 && current.entryPrice !== null) {
          current.hedged = true;
        } else {
          cashReplayed += trade.price * q - fee;
          current.quantity = -q;
          current.entryPrice = trade.price;
          current.hedged = false;
        }
      } else if (side === "SELL") {
        cashReplayed += trade.price * q - fee;
        current.quantity = 0;
        current.entryPrice = null;
        current.hedged = false;
      } else if (side === "COVER") {
        cashReplayed -= trade.price * q + fee;
        current.quantity = 0;
        current.entryPrice = null;
        current.hedged = false;
      }
      positions.set(trade.symbol, current);

      const net = displayNetPnlForClosingRow(trade, closingSettlement);
      if (net !== null) {
        cumulativeNetPnl += net;
      }
    }

    cumulativeNetPnl = roundUsd2(cumulativeNetPnl);
    totalFees = roundUsd2(totalFees);

    const openPositions: PositionSnapshot[] = Array.from(positions.entries())
      .filter(([, position]) => position.quantity !== 0 && position.entryPrice !== null)
      .map(([symbol, position]) => {
        const rawMark = markPrices[symbol];
        const markPrice =
          typeof rawMark === "number" && Number.isFinite(rawMark) ? rawMark : null;
        /** Ticker 優先。未取得時は建値で評価（資産カードが極端に崩れないように） */
        const safeMarkPrice = markPrice ?? position.entryPrice ?? 0;
        const quantity = position.quantity;
        const entryPrice = position.entryPrice as number;
        const hedged = position.hedged;
        const marketValue = hedged ? quantity * entryPrice : quantity * safeMarkPrice;
        const floatingPnl = hedged
          ? 0
          : quantity > 0
            ? (safeMarkPrice - entryPrice) * quantity
            : (entryPrice - safeMarkPrice) * Math.abs(quantity);
        const floatingPnlPercent = hedged
          ? 0
          : entryPrice > 0
            ? (quantity > 0
                ? (safeMarkPrice - entryPrice) / entryPrice
                : (entryPrice - safeMarkPrice) / entryPrice) * 100
            : 0;

        return {
          symbol,
          quantity,
          entryPrice,
          markPrice,
          marketValue,
          floatingPnl,
          floatingPnlPercent,
        };
      });

    const holdingsMarketValue = openPositions.reduce(
      (sum, position) => sum + position.marketValue,
      0
    );
    const floatingPnlTotal = roundUsd2(
      openPositions.reduce((sum, position) => sum + position.floatingPnl, 0)
    );
    const cashFromDb =
      latestBalance !== null && Number.isFinite(latestBalance.balance)
        ? latestBalance.balance
        : null;
    const cashBasis = cashFromDb !== null ? cashFromDb : cashReplayed;
    const cash = roundUsd2(cashBasis);
    const markToMarketTotalAsset = roundUsd2(cashBasis + holdingsMarketValue);
    const latestTradeForActivePair =
      latestTrade ?? trades.find((trade) => trade.symbol === activePairSymbol) ?? null;
    const activePairPosition =
      openPositions.find((position) => position.symbol === activePairSymbol) ?? null;
    const closedTrades = trades.filter(
      (trade) => displayNetPnlForClosingRow(trade, closingSettlement) !== null
    );
    const winTrades = closedTrades.filter(
      (trade) => (displayNetPnlForClosingRow(trade, closingSettlement) ?? 0) > 0
    );
    const winRate = closedTrades.length > 0 ? (winTrades.length / closedTrades.length) * 100 : 0;

    const perSymbolMap = new Map<
      string,
      { closed: number; wins: number; losses: number; breakeven: number; netPnl: number }
    >();
    for (const trade of closedTrades) {
      const sym = trade.symbol.trim();
      const net = displayNetPnlForClosingRow(trade, closingSettlement) ?? 0;
      const cur = perSymbolMap.get(sym) ?? {
        closed: 0,
        wins: 0,
        losses: 0,
        breakeven: 0,
        netPnl: 0,
      };
      cur.closed += 1;
      cur.netPnl += net;
      if (net > 0) cur.wins += 1;
      else if (net < 0) cur.losses += 1;
      else cur.breakeven += 1;
      perSymbolMap.set(sym, cur);
    }
    const perSymbolStats = TRADING_PAIR_KEYS_ORDERED.map((key) => {
      const symbol = TRADING_PAIRS[key];
      const row = perSymbolMap.get(symbol) ?? {
        closed: 0,
        wins: 0,
        losses: 0,
        breakeven: 0,
        netPnl: 0,
      };
      return {
        key,
        symbol,
        closed: row.closed,
        wins: row.wins,
        losses: row.losses,
        breakeven: row.breakeven,
        netPnl: roundUsd2(row.netPnl),
        winRate: row.closed > 0 ? (row.wins / row.closed) * 100 : null,
      };
    });

    return {
      cash,
      openPositions,
      holdingsMarketValue: roundUsd2(holdingsMarketValue),
      cumulativeNetPnl,
      totalFees,
      markToMarketTotalAsset,
      totalAsset: markToMarketTotalAsset,
      activePairPosition,
      latestTradeForActivePair,
      closedTradesCount: closedTrades.length,
      winTradesCount: winTrades.length,
      winRate,
      floatingPnlTotal,
      perSymbolStats,
    };
  }, [trades, markPrices, activePairSymbol, latestTrade, latestBalance, closingSettlement]);

  const activePairTrades = useMemo(
    () =>
      [...trades]
        .filter((trade) => trade.symbol.trim() === activePairSymbol)
        .sort(
          (a, b) => new Date(b.executedat).getTime() - new Date(a.executedat).getTime()
        ),
    [trades, activePairSymbol]
  );

  const formattedPrice = useMemo(() => {
    const activePrice = markPrices[activePairSymbol];
    if (typeof activePrice !== "number" || !Number.isFinite(activePrice)) return null;
    return formatSpotUnitPrice(activePrice, currency, usdJpyRate);
  }, [activePairSymbol, markPrices, currency, usdJpyRate]);

  const formattedTotalAsset = useMemo(() => {
    return formatMoney(metrics.totalAsset);
  }, [metrics.totalAsset, formatMoney]);

  /** 総資産（USD 建て現金＋建玉評価）− 軍資金。累計損益カードと一致させる */
  const lifetimeNetPnlUsd = useMemo(
    () => roundUsd2(metrics.totalAsset - INITIAL_BALANCE_USD),
    [metrics.totalAsset]
  );

  /** 初期資金 + 確定(資産整合) + 含み = 総資産（セント単位で検算） */
  const pnlAccounting = useMemo(() => {
    const floatingTotal = metrics.floatingPnlTotal;
    const lifetimeNet = roundUsd2(metrics.totalAsset - INITIAL_BALANCE_USD);
    const realizedAssetAligned = roundUsd2(lifetimeNet - floatingTotal);
    const fromCloses = metrics.cumulativeNetPnl;
    const reconstructed = roundUsd2(
      INITIAL_BALANCE_USD + realizedAssetAligned + floatingTotal
    );
    const residualCents = Math.round((metrics.totalAsset - reconstructed) * 100);
    const closureVsAlignedCents = Math.round((realizedAssetAligned - fromCloses) * 100);
    return {
      floatingTotal,
      lifetimeNet,
      realizedAssetAligned,
      fromCloses,
      reconstructed,
      residualCents,
      closureVsAlignedCents,
    };
  }, [metrics]);

  const formattedCumulativeNetPnl = useMemo(() => {
    return formatUsdOnly(lifetimeNetPnlUsd);
  }, [lifetimeNetPnlUsd, formatUsdOnly]);

  const formattedTotalFees = useMemo(() => {
    return formatUsdOnly(metrics.totalFees);
  }, [metrics.totalFees, formatUsdOnly]);

  /** 全銘柄の建玉評価額（絶対値の合計）÷ 総資産 */
  const positionMarginUsagePct = useMemo(() => {
    if (!Number.isFinite(metrics.totalAsset) || metrics.totalAsset <= 0) return null;
    const notion = metrics.openPositions.reduce(
      (s, p) => s + Math.abs(p.marketValue),
      0
    );
    if (notion <= 0) return null;
    return (notion / metrics.totalAsset) * 100;
  }, [metrics.openPositions, metrics.totalAsset]);

  /** ノーポジション時に「なぜ建てていないか」を1文で説明する */
  const noPositionReason = useMemo(
    () => summarizeNoPositionReason(botStatus),
    [botStatus]
  );

  const deltaBook = useMemo(() => {
    const row = botStatus?.symbols.find((s) => s.symbol === DELTA_BOOK_SYMBOL);
    return parseDeltaBookSnapshot(row?.detail);
  }, [botStatus]);

  const netProfitColorClass =
    lifetimeNetPnlUsd > 0
      ? "text-green-500"
      : lifetimeNetPnlUsd < 0
        ? "text-red-500"
        : "text-gray-400";

  /** 累計損益率（対軍資金・USD）。表示通貨が JPY でも為替レートは掛けない */
  const netPnlRate = useMemo(() => {
    if (!Number.isFinite(lifetimeNetPnlUsd) || INITIAL_BALANCE_USD <= 0) return 0;
    return (lifetimeNetPnlUsd / INITIAL_BALANCE_USD) * 100;
  }, [lifetimeNetPnlUsd]);
  const netPnlRateColorClass =
    netPnlRate > 0 ? "text-green-500" : netPnlRate < 0 ? "text-red-500" : "text-gray-400";
  const formattedNetPnlRate = `${netPnlRate > 0 ? "+" : ""}${netPnlRate.toFixed(2)}%`;

  const marketPricesContextValue = useMemo(
    () => ({ markPrices, activePairSymbol }),
    [markPrices, activePairSymbol]
  );

  return (
    <MarketPricesProvider value={marketPricesContextValue}>
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,_#1e293b,_#020617_45%)] p-6 text-zinc-100 md:p-10">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
        {dashboardSoftNotice ? (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-amber-400/40 bg-amber-950/60 px-4 py-2.5 text-sm text-amber-100 shadow-md backdrop-blur-sm"
          >
            {dashboardSoftNotice}
          </div>
        ) : null}
        <section className="overflow-hidden rounded-3xl border border-white/10 bg-white/5 p-6 shadow-2xl backdrop-blur-xl md:p-8">
          <div className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm uppercase tracking-[0.2em] text-sky-300/90">
                Crypto Paper Trade
              </p>
              <h1 className="mt-2 text-2xl font-bold md:text-4xl">
                Trading Performance Dashboard
              </h1>
              <p className="relative z-10 mt-3 flex flex-wrap gap-2">
                <a
                  href="/analytics"
                  className="inline-flex items-center rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-sm font-medium text-sky-200 underline-offset-4 transition hover:border-sky-400/60 hover:bg-sky-500/20 hover:underline"
                >
                  Analytics（全銘柄成績）→
                </a>
                <a
                  href="/equity"
                  className="inline-flex items-center rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-2 text-sm font-medium text-violet-200 underline-offset-4 transition hover:border-violet-400/60 hover:bg-violet-500/20 hover:underline"
                >
                  資産推移（試算別）→
                </a>
              </p>
              <p className="mt-2 max-w-xl text-sm text-zinc-300">
                ボットは BTC / SOL / ETH / ZEC を既定で並行監視（`BOT_WATCH_SYMBOLS` は既定に追加）。チャート・履歴はヘッダーの取引ペアで切り替え。表示ペアは
                Supabase の active_pair と同期されます（約 10 秒ごと）。
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <label htmlFor="header-pair-select" className="text-xs font-medium text-zinc-400">
                  表示する取引ペア（チャート・履歴）
                </label>
                <select
                  id="header-pair-select"
                  className="rounded-lg border border-white/20 bg-black/40 px-3 py-2 text-sm text-zinc-100 outline-none"
                  value={activePair}
                  onChange={(event) =>
                    void updateActivePair(event.target.value as TradingPairKey)
                  }
                  disabled={savingPair}
                >
                  {TRADING_PAIR_KEYS_ORDERED.map((pairKey) => (
                    <option key={pairKey} value={pairKey}>
                      {pairKey} ({TRADING_PAIRS[pairKey]})
                    </option>
                  ))}
                </select>
                <span className="text-xs text-zinc-500">
                  {savingPair ? "保存中…" : "保存済み"}
                </span>
                <div className="ml-2 flex items-center gap-1 rounded-lg border border-white/10 bg-black/20 p-1">
                  <span className="px-2 text-[11px] text-zinc-500">表示通貨</span>
                  {(["USD", "JPY"] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCurrency(c)}
                      aria-pressed={currency === c}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                        currency === c
                          ? "bg-sky-500/30 text-sky-200 ring-1 ring-sky-500/45"
                          : "text-zinc-300 hover:bg-white/10"
                      }`}
                    >
                      {c}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] text-zinc-500">
                  USD/JPY: {fxLoading ? "取得中…" : usdJpyRate.toFixed(2)}
                  {fxFetchedAt
                    ? ` (${formatBangkokTimeOnly(new Date(fxFetchedAt))} ${DASHBOARD_TIME_ZONE_SHORT_LABEL})`
                    : ""}
                </span>
              </div>
            </div>
            <div className="shrink-0 rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-right">
              <p className="text-xs text-zinc-400">{activePairSymbol} 現在価格</p>
              <p
                className={`text-2xl font-semibold text-sky-300 ${
                  activePairTickerInFlight && formattedPrice === null ? "animate-pulse text-zinc-400" : ""
                }`}
              >
                {formattedPrice ?? (activePairTickerInFlight ? "—" : "取得中…")}
              </p>
              <p className="mt-1 text-[11px] text-zinc-500">価格: {DASHBOARD_MARKET_LABEL} mainnet</p>
              <p className="mt-1 text-xs text-zinc-400" suppressHydrationWarning>
                更新:{" "}
                {updatedAt
                  ? `${formatBangkokDateTime(updatedAt)}（${formatRelativeAgoBangkok(updatedAt)}）`
                  : "--"}
                <span className="ml-1 text-[10px] text-zinc-500">{DASHBOARD_TIME_ZONE_SHORT_LABEL}</span>
              </p>
            </div>
          </div>
        </section>

        <section className="grid gap-4 md:grid-cols-3">
          <article className="rounded-2xl border border-emerald-400/30 bg-emerald-500/10 p-5 shadow-lg shadow-emerald-500/10">
            <p className="text-sm text-emerald-200">現在の資産合計</p>
            <p className="mt-2 text-3xl font-bold">{formattedTotalAsset}</p>
            <p className="mt-2 text-xs text-emerald-100/80">
              現金 {formatMoney(metrics.cash)} / 保有評価{" "}
              {formatMoney(metrics.holdingsMarketValue)}
            </p>
            <p className="mt-1 text-xs font-medium text-emerald-100/95">
              検算: {formatUsdOnly(INITIAL_BALANCE_USD)} + 確定{" "}
              {formatUsdOnly(pnlAccounting.realizedAssetAligned)} + 含み{" "}
              {formatUsdOnly(pnlAccounting.floatingTotal)} ={" "}
              {formatUsdOnly(pnlAccounting.reconstructed)}{" "}
              {pnlAccounting.residualCents === 0 ? (
                <span className="text-emerald-300/90">（総資産と一致）</span>
              ) : (
                <span className="text-amber-200">
                  （総資産との差: {pnlAccounting.residualCents}¢）
                </span>
              )}
            </p>
            <p className="mt-1 text-xs text-emerald-100/80">
              初期資金差分（USD・トレード成績）: {formatUsdOnly(lifetimeNetPnlUsd)}
            </p>
            {latestBalance ? (
              <p className="mt-1 text-[11px] text-emerald-100/70">
                balances更新: {formatBangkokDateTime(new Date(latestBalance.executedat))}{" "}
                <span className="text-zinc-500">({DASHBOARD_TIME_ZONE_SHORT_LABEL})</span>
              </p>
            ) : null}
          </article>

          <article className="rounded-2xl border border-indigo-400/30 bg-indigo-500/10 p-5 shadow-lg shadow-indigo-500/10">
            <p className="text-sm text-indigo-200">累計損益（対軍資金・USD）</p>
            <p className="mt-2 text-xs text-indigo-100/90">
              累計手数料（USD・DB 無し行は {DASHBOARD_FEE_HINT} で推定）:{" "}
              <span className="font-semibold text-amber-200">{formattedTotalFees}</span>
            </p>
            <p className="mt-3 text-xs uppercase tracking-wide text-indigo-300">
              総資産 − 初期 {formatUsdOnly(INITIAL_BALANCE_USD)}
            </p>
            <p className={`mt-1 text-4xl font-extrabold tracking-tight ${netProfitColorClass}`}>
              {formattedCumulativeNetPnl}{" "}
              <span className={`text-lg font-semibold align-middle ${netPnlRateColorClass}`}>
                ({formattedNetPnlRate})
              </span>
            </p>
            <p className="mt-2 space-y-0.5 text-xs leading-relaxed text-indigo-100/90">
              <span className="block">
                確定損益 (Realized · 資産整合):{" "}
                <span className="font-semibold tabular-nums text-indigo-50">
                  {formatUsdOnly(pnlAccounting.realizedAssetAligned)}
                </span>
              </span>
              <span className="block">
                含み損益 (Floating):{" "}
                <span className="font-semibold tabular-nums text-indigo-50">
                  {formatUsdOnly(pnlAccounting.floatingTotal)}
                </span>
              </span>
              <span className="block text-[11px] text-indigo-200/85">
                決済行 net 累計（トレード履歴のみ）: {formatUsdOnly(pnlAccounting.fromCloses)}
                {pnlAccounting.closureVsAlignedCents === 0
                  ? " — 資産整合の確定と一致"
                  : ` — 資産整合との差 ${pnlAccounting.closureVsAlignedCents}¢（現金・手数料の取り扱い差）`}
              </span>
            </p>
            <p className="mt-2 text-xs text-indigo-100/80">
              累計手数料は別行。メインの大きい数字は「総資産 − 初期」と内訳の和で同値です。
            </p>
            <p className="mt-1 text-xs text-indigo-100/80">
              勝率: {metrics.winRate.toFixed(1)}% ({metrics.winTradesCount}/
              {metrics.closedTradesCount})
            </p>
          </article>

          <article className="rounded-2xl border border-fuchsia-400/30 bg-fuchsia-500/10 p-5 shadow-lg shadow-fuchsia-500/10">
            <p className="text-sm text-fuchsia-200">ポジション状態（全銘柄）</p>
            <p className="mt-2 text-3xl font-bold">
              {metrics.openPositions.length === 0
                ? "NO POSITION"
                : `${metrics.openPositions.length} 銘柄 保有中`}
            </p>
            <p className="mt-2 text-xs text-fuchsia-100/80">
              {metrics.openPositions.length > 0 ? (
                <>
                  合計評価額（名目）{" "}
                  {formatMoney(
                    metrics.openPositions.reduce(
                      (s, p) => s + Math.abs(p.marketValue),
                      0
                    )
                  )}
                  {positionMarginUsagePct !== null ? (
                    <span className="text-fuchsia-200/95">
                      {" "}
                      · 資金使用率（対総資産）約 {Math.round(positionMarginUsagePct)}%
                    </span>
                  ) : null}
                  <br />
                  <span className="text-fuchsia-100/90">
                    {metrics.openPositions
                      .map((p) =>
                        p.quantity > 0
                          ? `${p.symbol} LONG`
                          : `${p.symbol} SHORT`
                      )
                      .join(" · ")}
                  </span>
                </>
              ) : metrics.latestTradeForActivePair ? (
                `選択ペアの最新: ${metrics.latestTradeForActivePair.side} @ ${formatSpotUnitPrice(metrics.latestTradeForActivePair.price, currency, usdJpyRate)}`
              ) : (
                "未保有"
              )}
            </p>
            {metrics.openPositions.length > 0 ? (
              <ul className="mt-2 space-y-1 text-[11px] text-fuchsia-100/85">
                {metrics.openPositions.map((p) => (
                  <li key={p.symbol}>
                    {p.symbol}{" "}
                    <span
                      className={
                        p.floatingPnlPercent >= 0 ? "text-emerald-300" : "text-rose-300"
                      }
                    >
                      Float {p.floatingPnlPercent.toFixed(2)}%
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="mt-3 rounded-xl border border-fuchsia-300/20 bg-black/20 p-3">
                <p className="text-[11px] font-semibold text-fuchsia-200">
                  ポジションを持っていない理由
                </p>
                {noPositionReason !== null ? (
                  <p className="mt-1 text-xs leading-relaxed text-fuchsia-50/90">
                    {noPositionReason}
                  </p>
                ) : (
                  <p className="mt-1 text-xs leading-relaxed text-fuchsia-100/70">
                    ボットの稼働状況を取得できていません。ボットが停止しているか、
                    `bot_status` テーブルが未作成の可能性があります。
                  </p>
                )}
                {botStatus !== null && botStatus.symbols.length > 0 ? (
                  <ul className="mt-2 space-y-1 text-[11px] text-fuchsia-100/85">
                    {botStatus.symbols
                      .filter((s) => s.position === null && s.symbol !== DELTA_BOOK_SYMBOL)
                      .map((s) => (
                        <li key={s.symbol}>
                          <span className="font-medium text-fuchsia-100">
                            {shortSymbol(s.symbol)}
                          </span>{" "}
                          {s.blocks.length === 0
                            ? "エントリー条件を判定中"
                            : s.blocks.map(botBlockReasonLabel).join(" / ")}
                          {typeof s.cooldownRemainingMs === "number"
                            ? `（残り ${formatRemainingLabel(s.cooldownRemainingMs)}）`
                            : ""}
                        </li>
                      ))}
                  </ul>
                ) : null}
                {botStatus !== null ? (
                  <p className="mt-2 text-[10px] text-fuchsia-200/60">
                    ボット更新: {formatBangkokTimeOnly(botStatus.updatedAt)}（
                    {DASHBOARD_TIME_ZONE_SHORT_LABEL}）
                  </p>
                ) : null}
              </div>
            )}
          </article>
        </section>

        <section className="rounded-2xl border border-teal-400/30 bg-teal-500/10 p-5 shadow-lg shadow-teal-500/10">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h3 className="text-base font-semibold text-teal-50">
                デルタニュートラル（別ペーパー）
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-teal-100/80">
                上の総資産とは別の {formatUsdOnly(INITIAL_BALANCE_USD)} です。BTC / ETH / SOL
                のうち、ファンディング年利が 8% 以上でいちばん高い 1 銘柄だけを両建てにします。現物名目は資産の半分です。保有中は乗り換えず、ファンディングがマイナスになったときと、建値から
                30% 上がったときだけ閉じます。実注文は出していません。
              </p>
            </div>
            {deltaBook?.updatedAt ? (
              <p className="text-[11px] text-teal-200/70 sm:shrink-0">
                更新: {formatBangkokTimeOnly(deltaBook.updatedAt)}（{DASHBOARD_TIME_ZONE_SHORT_LABEL}）
              </p>
            ) : null}
          </div>
          {deltaBook === null ? (
            <p className="mt-4 text-sm text-teal-50/90">
              ボットの次の更新から、現金残高と各銘柄の年利がここに出ます。年利が 8%
              以上でいちばん高い 1 銘柄だけ新規にします。建玉のあとは乗り換えません。
            </p>
          ) : (
            <>
              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                <div>
                  <p className="text-[11px] text-teal-200/80">現金</p>
                  <p className="text-2xl font-bold text-teal-50">{formatUsdOnly(deltaBook.cash)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-teal-200/80">評価（現金＋建値の現物）</p>
                  <p className="text-2xl font-bold text-teal-50">{formatUsdOnly(deltaBook.equity)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-teal-200/80">初期資金との差</p>
                  <p
                    className={`text-2xl font-bold ${
                      deltaBook.equity - INITIAL_BALANCE_USD >= 0
                        ? "text-emerald-300"
                        : "text-rose-300"
                    }`}
                  >
                    {formatUsdOnly(deltaBook.equity - INITIAL_BALANCE_USD)}
                  </p>
                </div>
              </div>
              <ul className="mt-4 space-y-1 text-xs text-teal-50/90">
                {deltaBook.quotes.map((q) => (
                  <li key={q.symbol}>
                    <span className="font-medium">{shortSymbol(q.symbol)}</span>{" "}
                    {q.apr === null || q.eightHourRate === null
                      ? "ファンディング取得待ち"
                      : `8時間 ${(q.eightHourRate * 100).toFixed(4)}% / 年利 ${(q.apr * 100).toFixed(2)}%`}
                    {" · "}
                    {deltaQuoteDecision(q, deltaBook.quotes)}
                  </li>
                ))}
              </ul>
              {deltaBook.hedges.length > 0 ? (
                <ul className="mt-3 space-y-1 text-[11px] text-teal-100/80">
                  {deltaBook.hedges.map((h) => (
                    <li key={h.symbol}>
                      {shortSymbol(h.symbol)} 数量 {h.qty} / 建値 {formatUsdOnly(h.entryPrice)} /
                      受取累計 {formatUsdOnly(h.accruedFundingUsd)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-[11px] text-teal-100/70">
                  いまは現金のままです。年利が 8% 以上で、いちばん高い 1 銘柄だけ両建てにします。
                </p>
              )}
              {deltaBook.events.length > 0 ? (
                <ul className="mt-3 space-y-1 text-[11px] text-teal-100/75">
                  {[...deltaBook.events].reverse().slice(0, 8).map((ev, i) => (
                    <li key={`${ev.at}-${i}`}>
                      {formatBangkokTimeOnly(ev.at)} {shortSymbol(ev.symbol)} {deltaEventLabel(ev.reason)}
                      {ev.amount !== 0 ? ` ${formatUsdOnly(ev.amount)}` : ""} / 現金 {formatUsdOnly(ev.cash)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </section>

        <ChartDisabledSpeedMode />

        <WhaleMovesClient
          formatPrice={(value) => formatSpotUnitPrice(value, currency, usdJpyRate)}
        />

        <BtcOnchainCexClient />

        <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
          <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h3 className="text-base font-semibold text-zinc-100">銘柄別勝率</h3>
              <p className="mt-1 text-xs text-zinc-500">
                決済（SELL/COVER）のみ。勝ち = 純損益 &gt; 0。より詳しい分析は{" "}
                <a href="/analytics" className="text-sky-300 underline-offset-2 hover:underline">
                  Analytics
                </a>
                。
              </p>
            </div>
            <p className="text-xs text-zinc-400 sm:shrink-0">
              全体勝率 {metrics.winRate.toFixed(1)}%（{metrics.winTradesCount}/
              {metrics.closedTradesCount}）
            </p>
          </div>
          {!dashboardHydrated && tradesLoading ? (
            <div className="h-28 animate-pulse rounded-xl border border-white/5 bg-zinc-800/35" />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-white/10 bg-black/20">
              <table className="w-full min-w-[520px] border-collapse text-left text-sm text-zinc-300">
                <thead>
                  <tr className="border-b border-white/10 text-xs uppercase tracking-wide text-zinc-500">
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">
                      銘柄
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium text-right">
                      決済数
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium text-right">
                      勝 / 負
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium text-right">
                      勝率
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium text-right">
                      確定純損益
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.perSymbolStats.map((row) => (
                    <tr key={row.symbol} className="border-b border-white/5 last:border-0">
                      <td className="whitespace-nowrap px-3 py-2.5 font-medium text-zinc-100">
                        <button
                          type="button"
                          className="text-left hover:text-sky-300"
                          onClick={() => void updateActivePair(row.key)}
                          disabled={savingPair}
                          title="この銘柄の取引履歴を表示"
                        >
                          {row.symbol}
                        </button>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">
                        {row.closed}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums">
                        <span className="text-emerald-300">{row.wins}</span>
                        <span className="text-zinc-500"> / </span>
                        <span className="text-rose-300">{row.losses}</span>
                        {row.breakeven > 0 ? (
                          <span className="text-zinc-500">（建値 {row.breakeven}）</span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums font-semibold text-zinc-100">
                        {row.winRate === null ? "—" : `${row.winRate.toFixed(1)}%`}
                      </td>
                      <td
                        className={`whitespace-nowrap px-3 py-2.5 text-right tabular-nums font-semibold ${
                          row.netPnl > 0
                            ? "text-emerald-300"
                            : row.netPnl < 0
                              ? "text-rose-300"
                              : "text-zinc-400"
                        }`}
                      >
                        {formatUsdOnly(row.netPnl)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-base font-semibold text-zinc-100">ポートフォリオ詳細</h3>
            <span className="text-xs text-zinc-400">全銘柄の未決済（表示ペア: {activePairSymbol}）</span>
          </div>
          {!dashboardHydrated && tradesLoading ? (
            <div
              className="space-y-3 py-2"
              aria-busy="true"
              aria-label="ポートフォリオ詳細を読み込み中"
            >
              <div className="h-4 w-56 animate-pulse rounded bg-zinc-600/35" />
              <div className="h-32 animate-pulse rounded-xl border border-white/5 bg-zinc-800/35" />
            </div>
          ) : metrics.openPositions.length === 0 ? (
            <p className="text-sm text-zinc-300">未決済ポジションはありません。</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-white/10 bg-black/20">
              <table className="w-full min-w-[640px] border-collapse text-left text-sm text-zinc-300">
                <thead>
                  <tr className="border-b border-white/10 text-xs uppercase tracking-wide text-zinc-500">
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">
                      銘柄
                    </th>
                    <th scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">
                      方向
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums"
                    >
                      数量
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums"
                    >
                      取得単価
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums"
                    >
                      現在価格
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums"
                    >
                      評価額
                    </th>
                    <th
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 text-right font-medium tabular-nums"
                    >
                      Floating PnL
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.openPositions.map((position) => {
                    const symKey = position.symbol.trim();
                    const fromLive = markPrices[symKey];
                    const markLive =
                      typeof fromLive === "number" &&
                      Number.isFinite(fromLive) &&
                      fromLive > 0
                        ? fromLive
                        : position.markPrice !== null &&
                            Number.isFinite(position.markPrice) &&
                            position.markPrice > 0
                          ? position.markPrice
                          : null;
                    const qtyStr =
                      Math.abs(position.quantity) >= 1e6
                        ? Math.abs(position.quantity).toLocaleString(undefined, {
                            maximumFractionDigits: 0,
                          })
                        : Math.abs(position.quantity).toFixed(6);
                    const entry = position.entryPrice;
                    const q = position.quantity;
                    const absQ = Math.abs(q);
                    const floatUsd =
                      markLive !== null
                        ? q > 0
                          ? (markLive - entry) * absQ
                          : (entry - markLive) * absQ
                        : null;
                    const floatPct =
                      markLive !== null && entry > 0
                        ? q > 0
                          ? ((markLive - entry) / entry) * 100
                          : ((entry - markLive) / entry) * 100
                        : null;
                    const pnlClass =
                      floatPct !== null && floatPct >= 0
                        ? "text-emerald-300"
                        : floatPct !== null
                          ? "text-rose-300"
                          : "text-zinc-500";
                    const sideClass =
                      position.quantity > 0 ? "text-emerald-300" : "text-rose-300";
                    const mtmUsd =
                      markLive !== null ? markLive * q : position.marketValue;
                    return (
                      <tr
                        key={position.symbol}
                        className="border-b border-white/5 last:border-b-0 hover:bg-white/[0.03]"
                      >
                        <td className="px-3 py-2.5 font-semibold text-zinc-100">
                          {position.symbol}
                        </td>
                        <td className={`px-3 py-2.5 font-medium ${sideClass}`}>
                          {position.quantity > 0 ? "LONG" : "SHORT"}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-zinc-200">
                          {qtyStr}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {formatSpotUnitPrice(entry, currency, usdJpyRate)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {markLive === null
                            ? "—"
                            : formatSpotUnitPrice(markLive, currency, usdJpyRate)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {markLive === null
                            ? "—"
                            : formatMoney(mtmUsd)}
                        </td>
                        <td className={`px-3 py-2.5 text-right tabular-nums ${pnlClass}`}>
                          {floatUsd === null || floatPct === null ? (
                            "—"
                          ) : (
                            <>
                              <span className="block">{formatMoney(floatUsd)}</span>
                              <span className="text-[11px] opacity-90">
                                ({floatPct.toFixed(3)}%)
                              </span>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-white/10 bg-white/5 p-3 text-xs text-zinc-200">
          通知設定:{" "}
          {notificationPermission === "unknown"
            ? "確認中…"
            : notificationPermission === "granted"
              ? "有効"
              : notificationPermission === "denied"
                ? "ブラウザでブロック中"
                : notificationPermission === "unsupported"
                  ? "このブラウザは非対応"
                  : "未許可"}
          {notificationPermission === "default" ? (
            <button
              type="button"
              className="ml-3 rounded border border-white/20 px-2 py-1"
              onClick={async () => {
                const permission = await window.Notification.requestPermission();
                setNotificationPermission(permission);
              }}
            >
              通知を許可
            </button>
          ) : null}
        </section>

        <section className="rounded-3xl border border-white/10 bg-white/5 p-4 shadow-xl backdrop-blur-xl md:p-6">
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0 flex-1">
              <h2 className="text-xl font-semibold">取引履歴（{activePairSymbol}）</h2>
              <p className="mt-1 max-w-2xl text-xs text-zinc-500">
                表示は選択中のペアのみ。下のセレクトでも切り替えできます（ヘッダーの表示ペアと同期）。ポジションサイズはエントリー（BUY/SHORT）時に記録した「エントリー直前の現金に対する名目
                %」。手数料額は各行の支出（fee 無しは Taker 推定）。純損益は決済行で確定値、OPEN 行は含み。金額は USD/JPY
                切替に連動。
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <label htmlFor="history-pair-select" className="text-xs font-medium text-zinc-400">
                  表示する取引ペア
                </label>
                <select
                  id="history-pair-select"
                  className="rounded-lg border border-white/20 bg-black/40 px-3 py-2 text-sm text-zinc-100 outline-none"
                  value={activePair}
                  onChange={(event) =>
                    void updateActivePair(event.target.value as TradingPairKey)
                  }
                  disabled={savingPair}
                >
                  {TRADING_PAIR_KEYS_ORDERED.map((pairKey) => (
                    <option key={pairKey} value={pairKey}>
                      {pairKey} ({TRADING_PAIRS[pairKey]})
                    </option>
                  ))}
                </select>
                <span className="text-xs text-zinc-500">
                  {savingPair ? "保存中…" : "ヘッダー・価格表示と同期"}
                </span>
              </div>
            </div>
            <p className="text-sm text-zinc-300 sm:shrink-0">
              {!dashboardHydrated && tradesLoading
                ? "読み込み中…"
                : `${activePairTrades.length} 件`}
            </p>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10">
            <table className="min-w-full divide-y divide-white/10 text-sm">
              <thead className="bg-white/10 text-zinc-200">
                <tr>
                  <th className="px-4 py-3 text-left font-medium">日時</th>
                  <th className="px-4 py-3 text-left font-medium">Side</th>
                  <th className="px-4 py-3 text-left font-medium">Symbol</th>
                  <th className="px-4 py-3 text-right font-medium">Price</th>
                  <th className="px-4 py-3 text-right font-medium">Average</th>
                  <th className="px-4 py-3 text-right font-medium">Trigger</th>
                  <th
                    className="px-4 py-3 text-right font-medium"
                    title="BUY/SHORT のみ。エントリー直前の現金残高に対する名目元本の割合（ボット BOT_RISK_PER_TRADE に基づく）"
                  >
                    ポジションサイズ (%)
                  </th>
                  <th
                    className="px-4 py-3 text-right font-medium"
                    title="当該約定で発生した手数料（支出としてマイナス表示）。fee 列が無い行は Taker で推定"
                  >
                    手数料額
                  </th>
                  <th
                    className="px-4 py-3 text-right font-medium"
                    title="決済済み: 往復手数料控除後の確定純損益。保有中（OPEN）のエントリー行: 現在価格ベースの含み損益"
                  >
                    純損益 (Net PnL)
                  </th>
                  <th
                    className="px-4 py-3 text-right font-medium"
                    title="決済行: 往復 Net ÷ エントリー名目元本。未決済: 建値比の含み損益率"
                  >
                    損益%
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 bg-black/10">
                {!dashboardHydrated && tradesLoading ? (
                  Array.from({ length: 8 }, (_, r) => (
                    <tr key={r} className="animate-pulse">
                      <td colSpan={10} className="px-4 py-3">
                        <div className="h-3.5 rounded bg-zinc-700/35" />
                      </td>
                    </tr>
                  ))
                ) : activePairTrades.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-4 py-10 text-center text-zinc-300">
                      {activePairSymbol} の取引データはまだありません。
                    </td>
                  </tr>
                ) : (
                  activePairTrades.map((trade) => {
                    const net = displayNetPnlForClosingRow(trade, closingSettlement);
                    const floatPnl = floatingPnlUsdForOpenEntryRow(
                      trade,
                      closingSettlement,
                      markPrices
                    );
                    const feeExpenseUsd = -feeUsdForExecution(trade, DASHBOARD_FEE_EXCHANGE_ID);
                    const pnlPct = pnlPercentCellForTradeRow(trade, closingSettlement, net, floatPnl);
                    const pnlPctClass =
                      pnlPct.tone === "up"
                        ? "text-emerald-400"
                        : pnlPct.tone === "down"
                          ? "text-rose-400"
                          : pnlPct.tone === "flat"
                            ? "text-zinc-400"
                            : "text-zinc-500";
                    const netPositiveClass = "text-sky-400";
                    const netNegativeClass = "text-rose-500";
                    const isOpenEntry = isOpenEntryRow(trade, closingSettlement);
                    const sideClass =
                      trade.side === "BUY" || trade.side === "COVER"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-rose-500/20 text-rose-300";
                    return (
                      <tr key={`${trade.id ?? ""}-${trade.executedat}-${trade.side}-${trade.price}`}>
                      <td className="whitespace-nowrap px-4 py-3 text-zinc-200">
                        {formatBangkokDateTime(new Date(trade.executedat))}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded-full px-2 py-1 text-xs font-semibold ${sideClass}`}
                        >
                          {trade.side}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-zinc-300">{trade.symbol}</td>
                      <td className="px-4 py-3 text-right">
                        {formatSpotUnitPrice(trade.price, currency, usdJpyRate)}
                      </td>
                      <td className="px-4 py-3 text-right text-zinc-300">
                        {formatSpotUnitPrice(trade.averageprice ?? trade.price, currency, usdJpyRate)}
                      </td>
                      <td className="px-4 py-3 text-right text-zinc-300">
                        {formatSpotUnitPrice(trade.triggerprice ?? trade.price, currency, usdJpyRate)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums text-zinc-300">
                        {positionSizePctDisplay(trade)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums text-amber-200/90">
                        {formatMoney(feeExpenseUsd)}
                      </td>
                      <td
                        className={`px-4 py-3 text-right tabular-nums ${
                          net !== null || (floatPnl !== null && isOpenEntry)
                            ? "font-semibold"
                            : "font-normal"
                        } ${
                          net !== null
                            ? net > 0
                              ? netPositiveClass
                              : net < 0
                                ? netNegativeClass
                                : "text-zinc-400"
                            : floatPnl !== null && isOpenEntry
                              ? floatPnl > 0
                                ? netPositiveClass
                                : floatPnl < 0
                                  ? netNegativeClass
                                  : "text-zinc-400"
                              : "text-zinc-500"
                        }`}
                      >
                        {net !== null ? (
                          formatMoney(net)
                        ) : floatPnl !== null && isOpenEntry ? (
                          <span className="inline-flex flex-col items-end gap-0.5 sm:inline-flex sm:flex-row sm:items-baseline sm:gap-1">
                            <span>{formatMoney(floatPnl)}</span>
                            <span className="text-[10px] font-normal uppercase tracking-wide text-zinc-500">
                              含み · OPEN
                            </span>
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className={`px-4 py-3 text-right text-xs tabular-nums font-medium ${pnlPctClass}`}>
                        {pnlPct.text}
                      </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {error ? (
          <section className="rounded-2xl border border-rose-400/40 bg-rose-500/10 p-4 text-sm text-rose-100">
            {error}
          </section>
        ) : null}
        <section className="rounded-2xl border border-amber-400/40 bg-amber-500/10 p-3 text-xs text-amber-100">
          DEBUG: {debugText || "データ取得待機中"}
        </section>
      </div>
    </main>
    </MarketPricesProvider>
  );
}
