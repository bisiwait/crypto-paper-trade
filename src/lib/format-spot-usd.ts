/**
 * スポット単価の USD 表示。PEPE 等の低単価で $0.00 にならないよう桁数を可変にする。
 */
export function spotUsdFractionDigits(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 2;
  const abs = Math.abs(usd);
  if (abs < 0.00000001) return 8;
  if (abs < 0.01) return 8;
  if (abs < 1) return 8;
  if (abs < 1000) return 4;
  return 2;
}

export function formatSpotUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: spotUsdFractionDigits(usd),
  }).format(usd);
}
