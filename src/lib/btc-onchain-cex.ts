/**
 * mempool.space 経由で主要 CEX BTC アドレスへの外部流入を集計する。
 * ダッシュボード表示とボットガードで共用。
 */
import {
  btcExchangeDirectoryEntries,
  isKnownBtcExchangeAddress,
  lookupBtcExchangeDirectory,
  type BtcExchangeDirectoryEntry,
} from "./btc-exchange-lookup";

export const BTC_CEX_WATCH_LIMIT = (() => {
  const d = Number.parseInt(process.env.BTC_CEX_WATCH_LIMIT ?? "", 10);
  return Number.isFinite(d) && d >= 1 ? Math.min(d, 30) : 10;
})();

export const BTC_MIN_INFLOW_DISPLAY = (() => {
  const d = Number.parseFloat(process.env.BTC_MIN_INFLOW_DISPLAY ?? "");
  return Number.isFinite(d) && d > 0 ? d : 10;
})();

const MEMPOOL_GAP_MS = 250;
const MEMPOOL_BASE =
  (process.env.MEMPOOL_API_BASE ?? "https://mempool.space/api").replace(/\/$/, "");
const BLOCKSTREAM_BASE = "https://blockstream.info/api";

export type BtcCexInflowTransfer = {
  txid: string;
  timestamp: string;
  exchange: string;
  cexAddress: string;
  cexLabel: string;
  valueBtc: number;
  /** 入力側の代表アドレス（名簿外を優先） */
  fromAddress: string | null;
  confirmed: boolean;
  explorerTxUrl: string;
  explorerAddrUrl: string;
};

export type BtcCexInflowScanResult = {
  watched: Array<{
    address: string;
    exchange: string;
    label: string;
    priority: number;
  }>;
  transfers: BtcCexInflowTransfer[];
  sumInflowBtc: number;
  maxSingleInflowBtc: number;
  hitCount: number;
  lookbackMs: number;
  scannedAt: string;
  note: string;
  error?: string;
};

type MempoolVout = {
  scriptpubkey_address?: string;
  value?: number;
};

type MempoolVin = {
  prevout?: {
    scriptpubkey_address?: string;
    value?: number;
  };
};

type MempoolTx = {
  txid: string;
  status?: {
    confirmed?: boolean;
    block_time?: number;
  };
  vin?: MempoolVin[];
  vout?: MempoolVout[];
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function satsToBtc(sats: number): number {
  return sats / 1e8;
}

async function fetchAddressTxs(address: string): Promise<MempoolTx[]> {
  const bases = [MEMPOOL_BASE, BLOCKSTREAM_BASE];
  let lastErr: unknown = null;
  for (const base of bases) {
    const url = `${base}/address/${encodeURIComponent(address)}/txs`;
    try {
      const res = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
        headers: {
          Accept: "application/json",
          "User-Agent": "crypto-paper-trade/1.0 (btc-cex-inflow)",
        },
      });
      if (!res.ok) throw new Error(`${base} txs HTTP ${res.status}`);
      const body = (await res.json()) as MempoolTx[];
      return Array.isArray(body) ? body : [];
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function txTimestampMs(tx: MempoolTx, nowMs: number): number | null {
  const bt = tx.status?.block_time;
  if (typeof bt === "number" && Number.isFinite(bt) && bt > 0) {
    return bt * 1000;
  }
  if (tx.status?.confirmed === false) return nowMs;
  return null;
}

function inflowToAddress(tx: MempoolTx, address: string): number {
  let sats = 0;
  for (const o of tx.vout ?? []) {
    if (o.scriptpubkey_address === address && typeof o.value === "number") {
      sats += o.value;
    }
  }
  return sats;
}

/** 取引所同士の振替や自己振替を除外するため、名簿外入力があるか見る */
function hasExternalFunding(tx: MempoolTx, cexAddress: string): boolean {
  const vins = tx.vin ?? [];
  if (vins.length === 0) return false;
  let sawExternal = false;
  for (const v of vins) {
    const a = v.prevout?.scriptpubkey_address;
    if (!a) continue;
    if (a === cexAddress) continue;
    if (isKnownBtcExchangeAddress(a)) continue;
    sawExternal = true;
    break;
  }
  return sawExternal;
}

function pickFromAddress(tx: MempoolTx, cexAddress: string): string | null {
  for (const v of tx.vin ?? []) {
    const a = v.prevout?.scriptpubkey_address;
    if (!a || a === cexAddress) continue;
    if (!isKnownBtcExchangeAddress(a)) return a;
  }
  for (const v of tx.vin ?? []) {
    const a = v.prevout?.scriptpubkey_address;
    if (a && a !== cexAddress) return a;
  }
  return null;
}

export function selectBtcCexWatchAddresses(
  limit = BTC_CEX_WATCH_LIMIT
): Array<BtcExchangeDirectoryEntry & { address: string }> {
  return btcExchangeDirectoryEntries().slice(0, limit);
}

/**
 * 主要 CEX ウォレットへの外部流入を lookback 内で集計。
 */
export async function scanBtcCexInflows(params: {
  lookbackMs: number;
  minDisplayBtc?: number;
  watchLimit?: number;
}): Promise<BtcCexInflowScanResult> {
  const nowMs = Date.now();
  const scannedAt = new Date(nowMs).toISOString();
  const minDisplay = params.minDisplayBtc ?? BTC_MIN_INFLOW_DISPLAY;
  const watched = selectBtcCexWatchAddresses(params.watchLimit ?? BTC_CEX_WATCH_LIMIT);
  const cutoffMs = nowMs - params.lookbackMs;

  const transfers: BtcCexInflowTransfer[] = [];
  let sumInflowBtc = 0;
  let maxSingleInflowBtc = 0;
  let hitCount = 0;
  const errors: string[] = [];

  const CONCURRENCY = 3;
  for (let i = 0; i < watched.length; i += CONCURRENCY) {
    const batch = watched.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (w) => {
        try {
          const txs = await fetchAddressTxs(w.address);
          return { w, txs, error: null as string | null };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return { w, txs: [] as MempoolTx[], error: msg };
        }
      })
    );

    for (const { w, txs, error } of results) {
      if (error) {
        errors.push(`${w.address.slice(0, 10)}…: ${error}`);
        continue;
      }
      for (const tx of txs) {
        const tsMs = txTimestampMs(tx, nowMs);
        if (tsMs === null || tsMs < cutoffMs) continue;
        const sats = inflowToAddress(tx, w.address);
        if (!(sats > 0)) continue;
        if (!hasExternalFunding(tx, w.address)) continue;
        const valueBtc = satsToBtc(sats);
        sumInflowBtc += valueBtc;
        hitCount += 1;
        if (valueBtc > maxSingleInflowBtc) maxSingleInflowBtc = valueBtc;
        if (valueBtc >= minDisplay) {
          const meta = lookupBtcExchangeDirectory(w.address);
          transfers.push({
            txid: tx.txid,
            timestamp: new Date(tsMs).toISOString(),
            exchange: meta?.exchange ?? w.exchange,
            cexAddress: w.address,
            cexLabel: meta?.label ?? w.label,
            valueBtc,
            fromAddress: pickFromAddress(tx, w.address),
            confirmed: tx.status?.confirmed === true,
            explorerTxUrl: `https://mempool.space/tx/${tx.txid}`,
            explorerAddrUrl: `https://mempool.space/address/${w.address}`,
          });
        }
      }
    }
    if (i + CONCURRENCY < watched.length) await sleep(MEMPOOL_GAP_MS);
  }

  transfers.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );

  return {
    watched: watched.map((w) => ({
      address: w.address,
      exchange: w.exchange,
      label: w.label,
      priority: w.priority,
    })),
    transfers: transfers.slice(0, 40),
    sumInflowBtc,
    maxSingleInflowBtc,
    hitCount,
    lookbackMs: params.lookbackMs,
    scannedAt,
    note:
      "mempool.space の公開 API で主要 CEX アドレスへの外部入金を集計。名簿は graphsense 等の公開タグ＋補完。API 制限のため監視は優先度上位のみ。",
    error: errors.length > 0 ? errors.slice(0, 3).join(" · ") : undefined,
  };
}
