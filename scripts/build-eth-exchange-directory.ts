/**
 * 公開ラベル CSV から主要取引所アドレス名簿を生成する。
 * 使い方: npx tsx scripts/build-eth-exchange-directory.ts
 */
import { writeFileSync } from "fs";
import { join } from "path";

const CSV_URL =
  "https://raw.githubusercontent.com/dawsbot/eth-labels/master/src/mainnet/exchange/all.csv";

const WANT =
  /binance|coinbase|kraken|okex|okx|gemini|bitfinex|kucoin|huobi|htx|gate\.?io|bybit|bitstamp|crypto\.?com|upbit|robinhood|mexc|bitget|bitmex/i;

function normalizeExchange(label: string): string | null {
  const l = label.toLowerCase();
  if (l.includes("binance")) return "Binance";
  if (l.includes("coinbase")) return "Coinbase";
  if (l.includes("kraken")) return "Kraken";
  if (l.includes("okex") || /\bokx\b/.test(l)) return "OKX";
  if (l.includes("gemini")) return "Gemini";
  if (l.includes("bitfinex")) return "Bitfinex";
  if (l.includes("kucoin")) return "KuCoin";
  if (l.includes("huobi") || /\bhtx\b/.test(l)) return "HTX";
  if (l.includes("gate")) return "Gate";
  if (l.includes("bybit")) return "Bybit";
  if (l.includes("bitstamp")) return "Bitstamp";
  if (l.includes("crypto.com") || l.includes("crypto com")) return "Crypto.com";
  if (l.includes("upbit")) return "Upbit";
  if (l.includes("robinhood")) return "Robinhood";
  if (l.includes("mexc")) return "MEXC";
  if (l.includes("bitget")) return "Bitget";
  if (l.includes("bitmex")) return "Bitmex";
  return null;
}

/** リッチリストでよく出るが CSV に無い／別名の補完 */
const EXTRA: Array<{ address: string; exchange: string; label: string }> = [
  {
    address: "0xBE0eB53F46cd790Cd13851d5EFf43D12404d33E8",
    exchange: "Binance",
    label: "Binance 7",
  },
  {
    address: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
    exchange: "Binance",
    label: "Binance: Hot Wallet 20",
  },
  {
    address: "0x40B38765696e3d5d8d9d834D8AaD4bB6e418E489",
    exchange: "Robinhood",
    label: "Robinhood",
  },
  {
    address: "0x0E58e8993100F1CBe45376c410F97f4893d9BfCD",
    exchange: "Upbit",
    label: "Upbit 41",
  },
];

async function main() {
  const res = await fetch(CSV_URL);
  if (!res.ok) throw new Error(`CSV HTTP ${res.status}`);
  const text = await res.text();
  const map = new Map<string, { exchange: string; label: string }>();

  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(",");
    if (i < 0) continue;
    const addr = line.slice(0, i).trim().toLowerCase();
    const label = line.slice(i + 1).trim();
    if (!/^0x[a-f0-9]{40}$/.test(addr)) continue;
    if (!WANT.test(label)) continue;
    const exchange = normalizeExchange(label);
    if (!exchange) continue;
    map.set(addr, { exchange, label });
  }

  for (const e of EXTRA) {
    map.set(e.address.toLowerCase(), { exchange: e.exchange, label: e.label });
  }

  const obj = Object.fromEntries(
    [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  );
  const outPath = join(process.cwd(), "src/lib/eth-exchange-directory.json");
  writeFileSync(outPath, `${JSON.stringify(obj)}\n`, "utf8");

  const by: Record<string, number> = {};
  for (const v of map.values()) by[v.exchange] = (by[v.exchange] ?? 0) + 1;
  console.log(JSON.stringify({ total: map.size, byExchange: by, outPath }, null, 2));
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
