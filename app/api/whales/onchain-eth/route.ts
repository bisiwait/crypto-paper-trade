import { NextResponse } from "next/server";
import {
  ETH_MIN_TRANSFER_DISPLAY,
  ETH_RICH_LIST_PAGE_SIZE,
  ETH_RICH_LIST_PAGES,
  ETH_TRANSFER_LOOKBACK_MS,
  ETH_TRANSFER_WATCH_LIMIT,
  ETH_TX_PER_ADDRESS,
  ETH_WHALE_MIN_BALANCE,
  parseEtherscanAccountsHtml,
  type EthOnchainTransfer,
  type EthOnchainWhalesResponse,
  type EthRichAccount,
} from "@/src/lib/eth-onchain-whales";
import {
  classifyCounterparty,
  exchangeDirectoryStats,
} from "@/src/lib/eth-exchange-lookup";

export const maxDuration = 60;

const RICH_CACHE_TTL_MS = 60 * 60 * 1000;
const FULL_CACHE_TTL_MS = 3 * 60 * 1000;
const ETHERSCAN_GAP_MS = 250;

type FullCache = { at: number; body: EthOnchainWhalesResponse };
type RichCache = { at: number; accounts: EthRichAccount[]; fetchedAt: string };

let fullCache: FullCache | null = null;
let richCache: RichCache | null = null;

function etherscanApiKey(): string | null {
  const k = process.env.ETHERSCAN_API_KEY?.trim();
  return k && k.length > 8 ? k : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchRichListPage(page: number): Promise<string> {
  const url = `https://etherscan.io/accounts?ps=${ETH_RICH_LIST_PAGE_SIZE}&p=${page}`;
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(25_000),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (compatible; crypto-paper-trade/1.0; +local-dashboard)",
      Accept: "text/html",
    },
  });
  if (!res.ok) throw new Error(`etherscan accounts HTTP ${res.status}`);
  return res.text();
}

async function loadRichAccounts(): Promise<{
  accounts: EthRichAccount[];
  fetchedAt: string;
}> {
  const now = Date.now();
  if (richCache && now - richCache.at < RICH_CACHE_TTL_MS) {
    return { accounts: richCache.accounts, fetchedAt: richCache.fetchedAt };
  }

  const pages: EthRichAccount[] = [];
  const seen = new Set<string>();
  for (let p = 1; p <= ETH_RICH_LIST_PAGES; p += 1) {
    const html = await fetchRichListPage(p);
    for (const row of parseEtherscanAccountsHtml(html)) {
      const key = row.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      pages.push(row);
    }
    if (p < ETH_RICH_LIST_PAGES) await sleep(500);
  }

  if (pages.length === 0) {
    throw new Error("リッチリストを解析できませんでした（Etherscan HTML 構造が変わった可能性）");
  }

  const fetchedAt = new Date().toISOString();
  richCache = { at: now, accounts: pages, fetchedAt };
  return { accounts: pages, fetchedAt };
}

type EtherscanTx = {
  hash: string;
  from: string;
  to: string;
  value: string;
  timeStamp: string;
  isError?: string;
};

async function fetchRecentTxs(
  address: string,
  apiKey: string
): Promise<EtherscanTx[]> {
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
    status?: string;
    message?: string;
    result?: EtherscanTx[] | string;
  };
  if (Array.isArray(body.result)) return body.result;
  const err =
    typeof body.result === "string"
      ? body.result
      : body.message ?? "txlist failed";
  throw new Error(err.slice(0, 160));
}

function weiToEth(wei: string): number {
  const n = Number(wei);
  if (!Number.isFinite(n)) return 0;
  return n / 1e18;
}

export async function GET(req: Request) {
  const now = Date.now();
  const refresh =
    typeof req.url === "string" &&
    new URL(req.url).searchParams.get("refresh") === "1";
  if (!refresh && fullCache && now - fullCache.at < FULL_CACHE_TTL_MS) {
    return NextResponse.json(fullCache.body);
  }

  const apiKey = etherscanApiKey();

  try {
    const { accounts: rich, fetchedAt: richListFetchedAt } = await loadRichAccounts();
    const whales = rich
      .filter((a) => a.balanceEth >= ETH_WHALE_MIN_BALANCE)
      .filter((a) => !a.likelyContract);

    const transfers: EthOnchainTransfer[] = [];
    let transfersFetchedAt: string | null = null;
    let transferNote = "";

    if (!apiKey) {
      transferNote =
        "直近送金の取得には .env.local に ETHERSCAN_API_KEY（無料）が必要です。残高一覧のみ表示しています。";
    } else {
      const watch = whales.slice(0, ETH_TRANSFER_WATCH_LIMIT);
      const cutoffMs = Date.now() - ETH_TRANSFER_LOOKBACK_MS;
      let fetchFails = 0;
      for (const acc of watch) {
        try {
          const txs = await fetchRecentTxs(acc.address, apiKey);
          for (const tx of txs) {
            if (tx.isError === "1") continue;
            const tsMs = Number(tx.timeStamp) * 1000;
            if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;
            const valueEth = weiToEth(tx.value);
            if (valueEth < ETH_MIN_TRANSFER_DISPLAY) continue;
            const from = (tx.from ?? "").toLowerCase();
            const watched = acc.address.toLowerCase();
            const direction: "IN" | "OUT" = from === watched ? "OUT" : "IN";
            const counterpartyAddress =
              direction === "OUT" ? (tx.to ?? "") : (tx.from ?? "");
            const cp = classifyCounterparty({
              direction,
              counterpartyAddress,
            });
            transfers.push({
              hash: tx.hash,
              from: tx.from,
              to: tx.to,
              valueEth,
              timestamp: new Date(tsMs).toISOString(),
              direction,
              watchedAddress: acc.address,
              watchedLabel: acc.nameTag,
              counterpartyAddress: cp.address,
              counterpartyKind: cp.kind,
              counterpartyExchange: cp.exchange,
              counterpartyLabel: cp.label,
              routeLabel: cp.routeLabel,
            });
          }
        } catch (e) {
          fetchFails += 1;
          console.warn(
            `[api/whales/onchain-eth] txlist ${acc.address.slice(0, 10)}…`,
            e instanceof Error ? e.message : e
          );
        }
        await sleep(ETHERSCAN_GAP_MS);
      }
      /** 新しい順（取引所向けを先頭固定すると古い送金が「直近」に見える） */
      transfers.sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      transfersFetchedAt = new Date().toISOString();
      const dir = exchangeDirectoryStats();
      const lookbackH = Math.round(ETH_TRANSFER_LOOKBACK_MS / 3_600_000);
      transferNote = `残高 ≥ ${ETH_WHALE_MIN_BALANCE.toLocaleString()} ETH のEOA系（上位${watch.length}件）について、直近${lookbackH}時間・≥ ${ETH_MIN_TRANSFER_DISPLAY} ETH の送金を新しい順で表示。相手が名簿の取引所なら「→ Binance」等（名簿 ${dir.total} 件）。${fetchFails > 0 ? `取得失敗 ${fetchFails} 件あり。` : ""}コールド寄りの大口は動きが疎なため、数日前の送金が先頭になることもあります。`;
    }

    const body: EthOnchainWhalesResponse = {
      accounts: whales.slice(0, 40),
      transfers: transfers.slice(0, 40),
      minBalanceEth: ETH_WHALE_MIN_BALANCE,
      richListFetchedAt,
      transfersFetchedAt,
      etherscanConfigured: Boolean(apiKey),
      exchangeDirectory: exchangeDirectoryStats(),
      note:
        transferNote ||
        `Etherscan リッチリストから残高 ≥ ${ETH_WHALE_MIN_BALANCE.toLocaleString()} ETH を抽出（コントラクト除外）。`,
    };

    fullCache = { at: now, body };
    return NextResponse.json(body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const fail: EthOnchainWhalesResponse = {
      accounts: [],
      transfers: [],
      minBalanceEth: ETH_WHALE_MIN_BALANCE,
      richListFetchedAt: null,
      transfersFetchedAt: null,
      etherscanConfigured: Boolean(apiKey),
      exchangeDirectory: exchangeDirectoryStats(),
      note: "",
      error: msg,
    };
    return NextResponse.json(fail, { status: 502 });
  }
}
