import { NextResponse } from "next/server";
import { btcExchangeDirectoryStats } from "@/src/lib/btc-exchange-lookup";
import {
  scanBtcCexInflows,
  selectBtcCexWatchAddresses,
} from "@/src/lib/btc-onchain-cex";

export const maxDuration = 60;

const FRESH_TTL_MS = 3 * 60 * 1000;
/** 鮮度切れでも最後の成功結果を返し、裏で更新する */
const STALE_MAX_MS = 60 * 60 * 1000;

const LOOKBACK_MS = (() => {
  const d = Number.parseInt(process.env.BTC_CEX_INFLOW_LOOKBACK_MS ?? "", 10);
  return Number.isFinite(d) && d >= 60_000 ? d : 8 * 60 * 60 * 1000;
})();

/** ダッシュボードは件数を抑えてタイムアウトしにくくする */
const DASHBOARD_WATCH_LIMIT = (() => {
  const d = Number.parseInt(process.env.BTC_CEX_WATCH_LIMIT ?? "", 10);
  if (Number.isFinite(d) && d >= 1) return Math.min(d, 12);
  return 8;
})();

type Body = Awaited<ReturnType<typeof scanBtcCexInflows>> & {
  directory: ReturnType<typeof btcExchangeDirectoryStats>;
  stale?: boolean;
};

type CacheBox = { at: number; body: Body };

let cache: CacheBox | null = null;
let refreshing = false;

function skeletonBody(error?: string): Body {
  const watched = selectBtcCexWatchAddresses(DASHBOARD_WATCH_LIMIT).map((w) => ({
    address: w.address,
    exchange: w.exchange,
    label: w.label,
    priority: w.priority,
  }));
  return {
    watched,
    transfers: [],
    sumInflowBtc: 0,
    maxSingleInflowBtc: 0,
    hitCount: 0,
    lookbackMs: LOOKBACK_MS,
    scannedAt: new Date().toISOString(),
    note: "mempool / blockstream から主要 CEX への外部入金を集計中です。初回は数十秒かかることがあります。",
    directory: btcExchangeDirectoryStats(),
    error,
  };
}

async function refreshCache(): Promise<Body> {
  const scan = await scanBtcCexInflows({
    lookbackMs: LOOKBACK_MS,
    watchLimit: DASHBOARD_WATCH_LIMIT,
  });
  const body: Body = {
    ...scan,
    directory: btcExchangeDirectoryStats(),
    stale: false,
  };
  cache = { at: Date.now(), body };
  return body;
}

function kickBackgroundRefresh() {
  if (refreshing) return;
  refreshing = true;
  void refreshCache()
    .catch((e) => {
      console.warn(
        "[api/whales/onchain-btc] background refresh failed",
        e instanceof Error ? e.message : e
      );
    })
    .finally(() => {
      refreshing = false;
    });
}

export async function GET() {
  const now = Date.now();

  if (cache && now - cache.at < FRESH_TTL_MS) {
    return NextResponse.json(cache.body);
  }

  if (cache && now - cache.at < STALE_MAX_MS) {
    kickBackgroundRefresh();
    return NextResponse.json({ ...cache.body, stale: true });
  }

  try {
    const body = await refreshCache();
    return NextResponse.json(body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (cache?.body) {
      return NextResponse.json({
        ...cache.body,
        stale: true,
        error: msg,
      });
    }
    return NextResponse.json(skeletonBody(msg), { status: 200 });
  }
}
