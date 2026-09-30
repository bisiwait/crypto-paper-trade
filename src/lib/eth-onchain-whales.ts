/**
 * ETH オンチェーン大口（リッチリスト → 残高閾値 → 直近送金）用の型と定数。
 */

export const ETH_WHALE_MIN_BALANCE = 10_000;
/** リッチリストから拾う上位件数（Etherscan 1ページ最大 100 × ページ数） */
export const ETH_RICH_LIST_PAGES = 2;
export const ETH_RICH_LIST_PAGE_SIZE = 100;
/** 直近送金を取るアドレス数の上限（無料枠のレート制限対策） */
export const ETH_TRANSFER_WATCH_LIMIT = 25;
/** アドレスあたりの直近 tx 取得件数（0 ETH の契約呼び出しが多いため多めに取る） */
export const ETH_TX_PER_ADDRESS = 40;
/** 表示する「大口送金」の最小 ETH 量（これ未満はノイズとして除外） */
export const ETH_MIN_TRANSFER_DISPLAY = 10;
/** ダッシュボード「直近」に載せる最大経過時間 */
export const ETH_TRANSFER_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export type EthRichAccount = {
  address: string;
  balanceEth: number;
  nameTag: string | null;
  /** コントラクトっぽいラベルか（Beacon / WETH / Bridge 等） */
  likelyContract: boolean;
};

export type EthOnchainTransfer = {
  hash: string;
  from: string;
  to: string;
  valueEth: number;
  timestamp: string;
  /** 監視対象アドレス側から見た向き */
  direction: "IN" | "OUT";
  watchedAddress: string;
  watchedLabel: string | null;
  /** 相手アドレス（OUT=to / IN=from） */
  counterpartyAddress: string;
  /** exchange | wallet_or_unknown */
  counterpartyKind: "exchange" | "wallet_or_unknown";
  /** Binance 等。不明なら null */
  counterpartyExchange: string | null;
  counterpartyLabel: string | null;
  /** 例: "→ Binance" / "← Coinbase" / "→ wallet・不明" */
  routeLabel: string;
};

export type EthOnchainWhalesResponse = {
  accounts: EthRichAccount[];
  transfers: EthOnchainTransfer[];
  minBalanceEth: number;
  richListFetchedAt: string | null;
  transfersFetchedAt: string | null;
  etherscanConfigured: boolean;
  /** 名簿に載っているアドレス数など */
  exchangeDirectory: { total: number; byExchange: Record<string, number> };
  note: string;
  error?: string;
};

const CONTRACTISH =
  /contract|bridge|portal|peg|wrapped|beacon|deposit|staking|multisig|treasury|fund|vault|pool|router/i;

export function isLikelyContractLabel(nameTag: string | null): boolean {
  if (!nameTag) return false;
  return CONTRACTISH.test(nameTag);
}

export function parseEthAmount(raw: string): number {
  const n = Number(raw.replace(/,/g, ""));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Etherscan `/accounts` HTML から address + 残高 + ラベルを抽出する。
 * サイト構造変更で壊れる可能性があるため、失敗時は呼び出し側でフォールバックする。
 */
export function parseEtherscanAccountsHtml(html: string): EthRichAccount[] {
  const re =
    /data-full-address='(0x[a-fA-F0-9]{40})'[\s\S]{0,3000}?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*ETH/gi;
  const titleRe =
    /title='([^']*?)&#10;\(0x[a-fA-F0-9]{40}\)'/i;

  const out: EthRichAccount[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const address = m[1];
    const balanceEth = parseEthAmount(m[2]);
    if (!address || !Number.isFinite(balanceEth)) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const windowStart = Math.max(0, m.index - 400);
    const around = html.slice(windowStart, m.index + 200);
    const tm = titleRe.exec(around);
    let nameTag: string | null = null;
    if (tm?.[1]) {
      nameTag = tm[1]
        .replace(/&#10;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .trim();
      if (!nameTag || nameTag.startsWith("0x")) nameTag = null;
    }

    out.push({
      address,
      balanceEth,
      nameTag,
      likelyContract: isLikelyContractLabel(nameTag),
    });
  }
  return out;
}
