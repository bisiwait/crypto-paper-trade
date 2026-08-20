/**
 * スポットの「単価」表示用。PEPE 等の低単価で $0.00 にならないよう、USD 時は最大 8 桁まで。
 * 評価額・PnL などの集計は `formatMoney` のまま。
 */
export function formatSpotUnitPrice(
  usd: number,
  currency: "USD" | "JPY",
  usdJpyRate: number
): string {
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  if (currency === "JPY") {
    const jpy = usd * usdJpyRate;
    const abs = Math.abs(jpy);
    const maxFrac = abs < 1 ? 6 : abs < 1000 ? 2 : 0;
    return new Intl.NumberFormat("ja-JP", {
      style: "currency",
      currency: "JPY",
      minimumFractionDigits: 0,
      maximumFractionDigits: maxFrac,
    }).format(jpy);
  }
  const abs = Math.abs(usd);
  const maxFrac = abs < 0.00000001 ? 8 : abs < 0.0001 ? 8 : abs < 0.01 ? 8 : abs < 1 ? 8 : abs < 1000 ? 4 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFrac,
  }).format(usd);
}
