/**
 * BTC 取引所アドレス名簿。
 * 再生成: npx tsx scripts/build-btc-exchange-directory.ts
 */
import directoryJson from "./btc-exchange-directory.json";

export type BtcExchangeDirectoryEntry = {
  exchange: string;
  label: string;
  priority: number;
};

const DIRECTORY = directoryJson as Record<string, BtcExchangeDirectoryEntry>;

export function btcExchangeDirectoryEntries(): Array<
  BtcExchangeDirectoryEntry & { address: string }
> {
  return Object.entries(DIRECTORY)
    .map(([address, meta]) => ({ address, ...meta }))
    .sort((a, b) => b.priority - a.priority || a.address.localeCompare(b.address));
}

export function lookupBtcExchangeDirectory(
  address: string | null | undefined
): BtcExchangeDirectoryEntry | null {
  if (!address) return null;
  return DIRECTORY[address] ?? DIRECTORY[address.toLowerCase()] ?? null;
}

export function isKnownBtcExchangeAddress(address: string): boolean {
  return lookupBtcExchangeDirectory(address) !== null;
}

export function btcExchangeDirectoryStats(): {
  total: number;
  byExchange: Record<string, number>;
} {
  const byExchange: Record<string, number> = {};
  for (const v of Object.values(DIRECTORY)) {
    byExchange[v.exchange] = (byExchange[v.exchange] ?? 0) + 1;
  }
  return { total: Object.keys(DIRECTORY).length, byExchange };
}
