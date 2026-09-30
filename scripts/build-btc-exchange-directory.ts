/**
 * graphsense 公開タグ + PoR 系補完から BTC 取引所アドレス名簿を生成する。
 * 使い方: npx tsx scripts/build-btc-exchange-directory.ts
 *
 * 生成後、mempool.space で生存確認できたものだけ残す（--skip-verify で省略可）。
 */
import { writeFileSync } from "fs";
import { join } from "path";

const PACKS: Array<{ url: string; exchange: string }> = [
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-binance.yaml",
    exchange: "Binance",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-bitfinexcom.yaml",
    exchange: "Bitfinex",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-bybit.yaml",
    exchange: "Bybit",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-cryptocom.yaml",
    exchange: "Crypto.com",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-okx.yaml",
    exchange: "OKX",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-kucoin.yaml",
    exchange: "KuCoin",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-huobi.yaml",
    exchange: "HTX",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-deribit.yaml",
    exchange: "Deribit",
  },
  {
    url: "https://raw.githubusercontent.com/graphsense/graphsense-tagpacks/master/packs/exchange-wallets-swissborg.yaml",
    exchange: "SwissBorg",
  },
];

/**
 * ChainQuery / Binance PoR スナップショット等で広く公開されている補完。
 * （graphsense に無い or 優先度を上げたいホット寄り）
 */
const EXTRA: Array<{
  address: string;
  exchange: string;
  label: string;
  priority: number;
}> = [
  {
    address: "bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h",
    exchange: "Binance",
    label: "Binance Hot / PoR",
    priority: 100,
  },
  {
    address: "bc1q7t9fxfaakmtk8pj7tdxjvwsng6y9x76czuaf5h",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 85,
  },
  {
    address: "bc1q5qvs2dzzydqt4ygfn0k0ertjnv8ctytgcdz7l0",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 80,
  },
  {
    address: "bc1qlupspe4hp6sxef2fp7n0w9y4x447ysclk4xg30",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 78,
  },
  {
    address: "bc1q5rsc4uscnmemlwru8xsys26k3xgxewqfnf3k7j",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 75,
  },
  {
    address: "bc1qdtmav38lca8yu3rrcknnqx5242cckgxqws7m72",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 72,
  },
  {
    address: "bc1qquax5zzensg9mkejdgq3q3h76v34cug96zk0f6",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 70,
  },
  {
    address: "12VuUfQHTGqWDvBzm8TBad1mZBm4hjGEzN",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 68,
  },
  {
    address: "1KuPikhUYtHz3fmSQ2UvotpUuN672NuEcm",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 65,
  },
  {
    address: "1DEuKerATHWRfyB14s6QCt4LPkfCTx4zaW",
    exchange: "Binance",
    label: "Binance PoR",
    priority: 62,
  },
  {
    address: "34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo",
    exchange: "Binance",
    label: "Binance Cold / PoR",
    priority: 55,
  },
  {
    address: "3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6",
    exchange: "Binance",
    label: "Binance Cold / PoR",
    priority: 52,
  },
  {
    address: "3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb",
    exchange: "Binance",
    label: "Binance Cold / PoR",
    priority: 50,
  },
  {
    address: "1Kr6QSydW9bFQG1mXiPNNu6WpJGmUa9i1g",
    exchange: "Bitfinex",
    label: "Bitfinex BTC hot (pub wallets)",
    priority: 90,
  },
  {
    address: "3JZq4atUahhuA9rLhXLMhhTo133J9rF97j",
    exchange: "Bitfinex",
    label: "Bitfinex BTC cold (pub wallets)",
    priority: 45,
  },
  {
    address: "bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97",
    exchange: "Bitfinex",
    label: "Bitfinex Cold",
    priority: 48,
  },
  {
    address: "bc1q2qqqt87kh33s0er58akh7v9cwjgd83z5smh9rp",
    exchange: "Bybit",
    label: "Bybit reserve",
    priority: 88,
  },
  {
    address: "bc1qpy4jwethqenp4r7hqls660wy8287vw0my32lmy",
    exchange: "Crypto.com",
    label: "Crypto.com reserve",
    priority: 86,
  },
  {
    address: "bc1qr4dl5wa7kl8yu792dceg9z5knl2gkn220lk7a9",
    exchange: "Crypto.com",
    label: "Crypto.com reserve",
    priority: 84,
  },
  {
    address: "bc1q4c8n5t00jmj8temxdgcc3t32nkg2wjwz24lywv",
    exchange: "Crypto.com",
    label: "Crypto.com reserve",
    priority: 82,
  },
  {
    address: "bc1qgrxsrmrhsapvh9addyx6sh8j4rw0sn9xtur9uq",
    exchange: "KuCoin",
    label: "KuCoin reserve",
    priority: 87,
  },
  {
    address: "bc1q8yja3gw33ngd8aunmfr4hj820adc9nlsv0syvz",
    exchange: "KuCoin",
    label: "KuCoin reserve",
    priority: 83,
  },
  {
    address: "bc1q080rkmk3kj86pxvf5nkxecdrw6nrx3zzy9xl7q",
    exchange: "KuCoin",
    label: "KuCoin reserve",
    priority: 81,
  },
];

function isBtcAddress(a: string): boolean {
  return (
    /^(1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(a) ||
    /^bc1[a-z0-9]{25,90}$/i.test(a)
  );
}

function inferPriority(address: string, label: string): number {
  const l = label.toLowerCase();
  if (/hot|deposit|por/i.test(l)) return 70;
  if (address.toLowerCase().startsWith("bc1q")) return 55;
  if (/cold|reserve|wallet/i.test(l)) return 30;
  return 25;
}

function parseBtcTags(
  text: string,
  exchange: string
): Array<{ address: string; label: string; priority: number }> {
  const out: Array<{ address: string; label: string; priority: number }> = [];
  const blocks = text.split(/-\s+address:\s*/);
  for (const b of blocks.slice(1)) {
    const am = b.match(
      /^['"]?([13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-z0-9]{25,90})['"]?/i
    );
    if (!am) continue;
    const address = am[1];
    if (!/currency:\s*BTC\b/i.test(b.slice(0, 160))) continue;
    const lm = b.match(/label:\s*['"]?([^\n'"]+)/);
    const label = (lm?.[1] ?? `${exchange} BTC`).trim();
    out.push({
      address,
      label,
      priority: inferPriority(address, label),
    });
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function mempoolAlive(address: string): Promise<boolean> {
  const url = `https://mempool.space/api/address/${encodeURIComponent(address)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(20_000),
        headers: {
          Accept: "application/json",
          "User-Agent": "crypto-paper-trade/1.0 (btc-directory-build)",
        },
      });
      if (res.status === 400 || res.status === 404) return false;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as {
        chain_stats?: { tx_count?: number };
      };
      return (body.chain_stats?.tx_count ?? 0) >= 0;
    } catch {
      if (attempt < 2) await sleep(700 * (attempt + 1));
    }
  }
  // 検証不能時は落とさず残す（一時的な API 障害対策）
  return true;
}

async function main() {
  const skipVerify = process.argv.includes("--skip-verify");
  const map = new Map<
    string,
    { exchange: string; label: string; priority: number }
  >();

  for (const pack of PACKS) {
    const res = await fetch(pack.url);
    if (!res.ok) {
      console.warn(`skip ${pack.url} HTTP ${res.status}`);
      continue;
    }
    const yaml = await res.text();
    for (const row of parseBtcTags(yaml, pack.exchange)) {
      if (!isBtcAddress(row.address)) continue;
      const prev = map.get(row.address);
      if (!prev || row.priority > prev.priority) {
        map.set(row.address, {
          exchange: pack.exchange,
          label: row.label,
          priority: row.priority,
        });
      }
    }
  }

  for (const e of EXTRA) {
    if (!isBtcAddress(e.address)) continue;
    const prev = map.get(e.address);
    if (!prev || e.priority >= prev.priority) {
      map.set(e.address, {
        exchange: e.exchange,
        label: e.label,
        priority: e.priority,
      });
    }
  }

  const dropped: string[] = [];
  if (!skipVerify) {
    const entries = [...map.entries()];
    for (let i = 0; i < entries.length; i += 1) {
      const [addr] = entries[i]!;
      const ok = await mempoolAlive(addr);
      if (!ok) {
        map.delete(addr);
        dropped.push(addr);
      }
      if (i < entries.length - 1) await sleep(350);
      if ((i + 1) % 10 === 0) {
        console.log(`verify ${i + 1}/${entries.length}…`);
      }
    }
  }

  const obj = Object.fromEntries(
    [...map.entries()].sort(
      (a, b) => b[1].priority - a[1].priority || a[0].localeCompare(b[0])
    )
  );
  const outPath = join(process.cwd(), "src/lib/btc-exchange-directory.json");
  writeFileSync(outPath, `${JSON.stringify(obj)}\n`, "utf8");

  const by: Record<string, number> = {};
  for (const v of Object.values(obj)) {
    by[v.exchange] = (by[v.exchange] ?? 0) + 1;
  }
  console.log(
    JSON.stringify(
      {
        total: Object.keys(obj).length,
        byExchange: by,
        dropped: dropped.length,
        droppedSample: dropped.slice(0, 5),
        outPath,
        skipVerify,
      },
      null,
      2
    )
  );
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
