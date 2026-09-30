/**
 * ETH ロング用: 大口 → 主要 CEX へのオンチェーン流入が強いときは新規を見送る。
 * ダッシュボードのオンチェーン監視と同じ名簿・リッチリスト系データを使う。
 */
import {
  ETH_RICH_LIST_PAGE_SIZE,
  ETH_RICH_LIST_PAGES,
  ETH_TRANSFER_WATCH_LIMIT,
  ETH_TX_PER_ADDRESS,
  ETH_WHALE_MIN_BALANCE,
  parseEtherscanAccountsHtml,
  type EthRichAccount,
} from "./eth-onchain-whales";
import { classifyCounterparty } from "./eth-exchange-lookup";

export type EthCexInflowGuardResult = {
  enabled: boolean;
  blocked: boolean;
  /** API キー無しなどで判定不能 */
  unavailable: boolean;
  lookbackMs: number;
  sumOutToCexEth: number;
  maxSingleOutToCexEth: number;
  hitCount: number;
  detail: string;
  checkedAt: string;
};

const LOOKBACK_MS = (() => {
  const d = Number.parseInt(process.env.BOT_ETH_CEX_INFLOW_LOOKBACK_MS ?? "", 10);
  return Number.isFinite(d) && d >= 60_000 ? d : 8 * 60 * 60 * 1000;
})();

const SUM_ETH = (() => {
  const d = Number.parseFloat(process.env.BOT_ETH_CEX_INFLOW_SUM_ETH ?? "");
  return Number.isFinite(d) && d > 0 ? d : 500;
})();

const SINGLE_ETH = (() => {
  const d = Number.parseFloat(process.env.BOT_ETH_CEX_INFLOW_SINGLE_ETH ?? "");
  return Number.isFinite(d) && d > 0 ? d : 200;
})();

const GUARD_ENABLED =
  (process.env.BOT_ETH_CEX_INFLOW_GUARD ?? "true").toLowerCase() !== "false";

const CACHE_TTL_MS = (() => {
  const d = Number.parseInt(process.env.BOT_ETH_CEX_INFLOW_CACHE_MS ?? "", 10);
  return Number.isFinite(d) && d >= 60_000 ? d : 5 * 60 * 1000;
})();

const ETHERSCAN_GAP_MS = 400;

type CacheBox = { at: number; result: EthCexInflowGuardResult };
let cache: CacheBox | null = null;
let richCache: { at: number; accounts: EthRichAccount[] } | null = null;
let warnedNoKey = false;

function etherscanApiKey(): string | null {
  const k = process.env.ETHERSCAN_API_KEY?.trim();
  return k && k.length > 8 ? k : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function weiToEth(wei: string): number {
  const n = Number(wei);
  if (!Number.isFinite(n)) return 0;
  return n / 1e18;
}

async function loadRichAccounts(): Promise<EthRichAccount[]> {
  const now = Date.now();
  if (richCache && now - richCache.at < 60 * 60 * 1000) return richCache.accounts;

  const pages: EthRichAccount[] = [];
  const seen = new Set<string>();
  for (let p = 1; p <= ETH_RICH_LIST_PAGES; p += 1) {
    const url = `https://etherscan.io/accounts?ps=${ETH_RICH_LIST_PAGE_SIZE}&p=${p}`;
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; crypto-paper-trade-bot/1.0; +local)",
        Accept: "text/html",
      },
    });
    if (!res.ok) throw new Error(`etherscan accounts HTTP ${res.status}`);
    const html = await res.text();
    for (const row of parseEtherscanAccountsHtml(html)) {
      const key = row.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      pages.push(row);
    }
    if (p < ETH_RICH_LIST_PAGES) await sleep(500);
  }
  if (pages.length === 0) throw new Error("rich list empty");
  richCache = { at: now, accounts: pages };
  return pages;
}

type EtherscanTx = {
  hash: string;
  from: string;
  to: string;
  value: string;
  timeStamp: string;
  isError?: string;
};

async function fetchRecentTxs(address: string, apiKey: string): Promise<EtherscanTx[]> {
  const qs = new URLSearchParams({
    chainid: "1",
    module: "account",
    action: "txlist",
    address,
    startblock: "0",
    endblock: "99999999",
    page: "1",
    offset: String(ETH_TX_PER_ADDRESS),
    sort: "desc",
    apikey: apiKey,
  });
  const url = `https://api.etherscan.io/v2/api?${qs}`;
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`txlist HTTP ${res.status}`);
  const body = (await res.json()) as {
    message?: string;
    result?: EtherscanTx[] | string;
  };
  if (Array.isArray(body.result)) return body.result;
  const lastErr =
    typeof body.result === "string" ? body.result : body.message ?? "txlist failed";
  throw new Error(lastErr.slice(0, 160));
}

/**
 * ETH ロングをブロックすべきか（キャッシュ付き）。
 * キー未設定・取得失敗時はブロックしない（売買継続優先）。失敗は detail に残す。
 */
export async function evaluateEthCexInflowGuard(): Promise<EthCexInflowGuardResult> {
  const checkedAt = new Date().toISOString();
  if (!GUARD_ENABLED) {
    return {
      enabled: false,
      blocked: false,
      unavailable: false,
      lookbackMs: LOOKBACK_MS,
      sumOutToCexEth: 0,
      maxSingleOutToCexEth: 0,
      hitCount: 0,
      detail: "BOT_ETH_CEX_INFLOW_GUARD=false",
      checkedAt,
    };
  }

  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.result;

  const apiKey = etherscanApiKey();
  if (!apiKey) {
    if (!warnedNoKey) {
      warnedNoKey = true;
      console.warn(
        "[ETH CEX INFLOW] ETHERSCAN_API_KEY 未設定のためガード無効（ETH ロングは従来どおり）"
      );
    }
    const result: EthCexInflowGuardResult = {
      enabled: true,
      blocked: false,
      unavailable: true,
      lookbackMs: LOOKBACK_MS,
      sumOutToCexEth: 0,
      maxSingleOutToCexEth: 0,
      hitCount: 0,
      detail: "ETHERSCAN_API_KEY missing",
      checkedAt,
    };
    cache = { at: now, result };
    return result;
  }

  try {
    const rich = await loadRichAccounts();
    const whales = rich
      .filter((a) => a.balanceEth >= ETH_WHALE_MIN_BALANCE)
      .filter((a) => !a.likelyContract)
      .slice(0, ETH_TRANSFER_WATCH_LIMIT);

    const cutoffSec = Math.floor((now - LOOKBACK_MS) / 1000);
    let sumOutToCexEth = 0;
    let maxSingleOutToCexEth = 0;
    let hitCount = 0;
    const samples: string[] = [];

    for (const acc of whales) {
      try {
        const txs = await fetchRecentTxs(acc.address, apiKey);
        for (const tx of txs) {
          if (tx.isError === "1") continue;
          const ts = Number(tx.timeStamp);
          if (!Number.isFinite(ts) || ts < cutoffSec) continue;
          const from = (tx.from ?? "").toLowerCase();
          if (from !== acc.address.toLowerCase()) continue;
          const valueEth = weiToEth(tx.value);
          if (!(valueEth > 0)) continue;
          const cp = classifyCounterparty({
            direction: "OUT",
            counterpartyAddress: tx.to ?? "",
          });
          if (cp.kind !== "exchange") continue;
          sumOutToCexEth += valueEth;
          hitCount += 1;
          if (valueEth > maxSingleOutToCexEth) maxSingleOutToCexEth = valueEth;
          if (samples.length < 3) {
            samples.push(
              `${valueEth.toFixed(0)}ETH→${cp.exchange ?? "?"}@${acc.nameTag ?? acc.address.slice(0, 8)}`
            );
          }
        }
      } catch (e) {
        console.warn(
          `[ETH CEX INFLOW] txlist fail ${acc.address.slice(0, 10)}…`,
          e instanceof Error ? e.message : e
        );
      }
      await sleep(ETHERSCAN_GAP_MS);
    }

    const blocked =
      sumOutToCexEth >= SUM_ETH || maxSingleOutToCexEth >= SINGLE_ETH;
    const result: EthCexInflowGuardResult = {
      enabled: true,
      blocked,
      unavailable: false,
      lookbackMs: LOOKBACK_MS,
      sumOutToCexEth,
      maxSingleOutToCexEth,
      hitCount,
      detail: blocked
        ? `CEX流入 合計${sumOutToCexEth.toFixed(0)}ETH / 最大単発${maxSingleOutToCexEth.toFixed(0)}ETH（閾値 合計≥${SUM_ETH} or 単発≥${SINGLE_ETH}） ${samples.join(" · ")}`
        : `CEX流入軽微 合計${sumOutToCexEth.toFixed(0)}ETH 単発最大${maxSingleOutToCexEth.toFixed(0)}ETH`,
      checkedAt,
    };
    cache = { at: now, result };
    if (blocked) {
      console.log(`[ETH CEX INFLOW] ロング見送り: ${result.detail}`);
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[ETH CEX INFLOW] 判定失敗（ブロックしない）: ${msg}`);
    const result: EthCexInflowGuardResult = {
      enabled: true,
      blocked: false,
      unavailable: true,
      lookbackMs: LOOKBACK_MS,
      sumOutToCexEth: 0,
      maxSingleOutToCexEth: 0,
      hitCount: 0,
      detail: `error: ${msg.slice(0, 120)}`,
      checkedAt,
    };
    cache = { at: now, result };
    return result;
  }
}

export function ethCexInflowGuardConfigLabel(): string {
  if (!GUARD_ENABLED) return "ETH-CEX流入ガード=off";
  return `ETH-CEX流入ガード=on lookback=${(LOOKBACK_MS / 3_600_000).toFixed(0)}h sum≥${SUM_ETH} single≥${SINGLE_ETH}`;
}
