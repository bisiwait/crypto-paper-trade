/**
 * BTC ロング用: 主要 CEX へのオンチェーン大口流入が強いときは新規を見送る。
 */
import { scanBtcCexInflows } from "./btc-onchain-cex";

export type BtcCexInflowGuardResult = {
  enabled: boolean;
  blocked: boolean;
  unavailable: boolean;
  lookbackMs: number;
  sumInflowBtc: number;
  maxSingleInflowBtc: number;
  hitCount: number;
  detail: string;
  checkedAt: string;
};

const LOOKBACK_MS = (() => {
  const d = Number.parseInt(process.env.BOT_BTC_CEX_INFLOW_LOOKBACK_MS ?? "", 10);
  return Number.isFinite(d) && d >= 60_000 ? d : 8 * 60 * 60 * 1000;
})();

const SUM_BTC = (() => {
  const d = Number.parseFloat(process.env.BOT_BTC_CEX_INFLOW_SUM_BTC ?? "");
  return Number.isFinite(d) && d > 0 ? d : 100;
})();

const SINGLE_BTC = (() => {
  const d = Number.parseFloat(process.env.BOT_BTC_CEX_INFLOW_SINGLE_BTC ?? "");
  return Number.isFinite(d) && d > 0 ? d : 50;
})();

const GUARD_ENABLED =
  (process.env.BOT_BTC_CEX_INFLOW_GUARD ?? "true").toLowerCase() !== "false";

const CACHE_TTL_MS = (() => {
  const d = Number.parseInt(process.env.BOT_BTC_CEX_INFLOW_CACHE_MS ?? "", 10);
  return Number.isFinite(d) && d >= 60_000 ? d : 5 * 60 * 1000;
})();

type CacheBox = { at: number; result: BtcCexInflowGuardResult };
let cache: CacheBox | null = null;

/**
 * BTC ロングをブロックすべきか（キャッシュ付き）。
 * 取得失敗時はブロックしない（売買継続優先）。
 */
export async function evaluateBtcCexInflowGuard(): Promise<BtcCexInflowGuardResult> {
  const checkedAt = new Date().toISOString();
  if (!GUARD_ENABLED) {
    return {
      enabled: false,
      blocked: false,
      unavailable: false,
      lookbackMs: LOOKBACK_MS,
      sumInflowBtc: 0,
      maxSingleInflowBtc: 0,
      hitCount: 0,
      detail: "BOT_BTC_CEX_INFLOW_GUARD=false",
      checkedAt,
    };
  }

  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.result;

  try {
    const scan = await scanBtcCexInflows({ lookbackMs: LOOKBACK_MS });
    if (scan.error && scan.hitCount === 0 && scan.transfers.length === 0) {
      const result: BtcCexInflowGuardResult = {
        enabled: true,
        blocked: false,
        unavailable: true,
        lookbackMs: LOOKBACK_MS,
        sumInflowBtc: 0,
        maxSingleInflowBtc: 0,
        hitCount: 0,
        detail: `error: ${scan.error.slice(0, 120)}`,
        checkedAt,
      };
      cache = { at: now, result };
      console.warn(`[BTC CEX INFLOW] 判定失敗（ブロックしない）: ${scan.error}`);
      return result;
    }

    const blocked =
      scan.sumInflowBtc >= SUM_BTC || scan.maxSingleInflowBtc >= SINGLE_BTC;
    const samples = scan.transfers.slice(0, 3).map(
      (t) => `${t.valueBtc.toFixed(1)}BTC→${t.exchange}`
    );
    const result: BtcCexInflowGuardResult = {
      enabled: true,
      blocked,
      unavailable: false,
      lookbackMs: LOOKBACK_MS,
      sumInflowBtc: scan.sumInflowBtc,
      maxSingleInflowBtc: scan.maxSingleInflowBtc,
      hitCount: scan.hitCount,
      detail: blocked
        ? `CEX流入 合計${scan.sumInflowBtc.toFixed(1)}BTC / 最大単発${scan.maxSingleInflowBtc.toFixed(1)}BTC（閾値 合計≥${SUM_BTC} or 単発≥${SINGLE_BTC}） ${samples.join(" · ")}`
        : `CEX流入軽微 合計${scan.sumInflowBtc.toFixed(1)}BTC 単発最大${scan.maxSingleInflowBtc.toFixed(1)}BTC`,
      checkedAt,
    };
    cache = { at: now, result };
    if (blocked) {
      console.log(`[BTC CEX INFLOW] ロング見送り: ${result.detail}`);
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[BTC CEX INFLOW] 判定失敗（ブロックしない）: ${msg}`);
    const result: BtcCexInflowGuardResult = {
      enabled: true,
      blocked: false,
      unavailable: true,
      lookbackMs: LOOKBACK_MS,
      sumInflowBtc: 0,
      maxSingleInflowBtc: 0,
      hitCount: 0,
      detail: `error: ${msg.slice(0, 120)}`,
      checkedAt,
    };
    cache = { at: now, result };
    return result;
  }
}

export function btcCexInflowGuardConfigLabel(): string {
  if (!GUARD_ENABLED) return "BTC-CEX流入ガード=off";
  return `BTC-CEX流入ガード=on lookback=${(LOOKBACK_MS / 3_600_000).toFixed(0)}h sum≥${SUM_BTC} single≥${SINGLE_BTC}`;
}
