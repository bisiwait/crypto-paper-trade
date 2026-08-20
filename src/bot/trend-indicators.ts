/**
 * エントリー選別用 RSI / ADX（確定足の終端インデックス lastClosedIdx 上で評価）。
 */

const RSI_PERIOD = 14;
const ADX_PERIOD = 14;

/** Wilder 相当の RSI（0–100） */
export function rsiAtEnd(closes: readonly number[], endIdx: number): number | null {
  const p = RSI_PERIOD;
  if (endIdx < p || endIdx >= closes.length) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = endIdx - p + 1; i <= endIdx; i++) {
    const ch = closes[i] - closes[i - 1];
    if (ch >= 0) avgGain += ch;
    else avgLoss -= ch;
  }
  avgGain /= p;
  avgLoss /= p;
  for (let i = endIdx - p; i >= 1; i--) {
    const ch = closes[i] - closes[i - 1];
    const g = ch > 0 ? ch : 0;
    const l = ch < 0 ? -ch : 0;
    avgGain = (avgGain * (p - 1) + g) / p;
    avgLoss = (avgLoss * (p - 1) + l) / p;
  }
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * ADX（0–100 付近）。+DI / -DI の Wilder 平滑化に基づく簡易実装。
 */
export function adxAtEnd(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  endIdx: number
): number | null {
  const n = ADX_PERIOD;
  if (endIdx < n * 2 || endIdx >= highs.length) return null;

  const tr: number[] = [];
  const plusDm: number[] = [];
  const minusDm: number[] = [];
  for (let i = 0; i <= endIdx; i++) {
    tr.push(0);
    plusDm.push(0);
    minusDm.push(0);
  }
  for (let i = 1; i <= endIdx; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    const range1 = highs[i] - lows[i];
    const range2 = Math.abs(highs[i] - closes[i - 1]);
    const range3 = Math.abs(lows[i] - closes[i - 1]);
    tr[i] = Math.max(range1, range2, range3);
  }

  let smTr = 0;
  let smPlus = 0;
  let smMinus = 0;
  for (let i = 1; i <= n; i++) {
    smTr += tr[i];
    smPlus += plusDm[i];
    smMinus += minusDm[i];
  }
  smTr /= n;
  smPlus /= n;
  smMinus /= n;

  const dxSeries: number[] = [];
  for (let i = n; i <= endIdx; i++) {
    if (i > n) {
      smTr = smTr - smTr / n + tr[i];
      smPlus = smPlus - smPlus / n + plusDm[i];
      smMinus = smMinus - smMinus / n + minusDm[i];
    }
    const pDi = smTr > 0 ? (100 * smPlus) / smTr : 0;
    const mDi = smTr > 0 ? (100 * smMinus) / smTr : 0;
    const denom = pDi + mDi;
    const dx = denom === 0 ? 0 : (100 * Math.abs(pDi - mDi)) / denom;
    dxSeries.push(dx);
  }
  if (dxSeries.length < n) return null;
  let adx = 0;
  for (let i = 0; i < n; i++) {
    adx += dxSeries[i] ?? 0;
  }
  adx /= n;
  for (let i = n; i < dxSeries.length; i++) {
    adx = (adx * (n - 1) + (dxSeries[i] ?? 0)) / n;
  }
  return Number.isFinite(adx) ? adx : null;
}

/** トレンド「勢い」スコア（大きいほど優先エントリー）。LONG/SHORT で RSI の見方を反転 */
export function trendEntryStrengthScore(params: {
  side: "LONG" | "SHORT";
  rsi: number | null;
  adx: number | null;
  closedClose: number;
  ema20: number | null;
  ema50: number | null;
}): number {
  const { side, rsi, adx, closedClose, ema20, ema50 } = params;
  const r = rsi ?? 50;
  const a = adx ?? 0;
  let emaStretch = 0;
  if (
    ema20 !== null &&
    ema50 !== null &&
    Number.isFinite(ema20) &&
    Number.isFinite(ema50) &&
    ema20 > 0 &&
    ema50 > 0 &&
    Number.isFinite(closedClose) &&
    closedClose > 0
  ) {
    emaStretch =
      (Math.abs(closedClose - ema20) / ema20 + Math.abs(ema20 - ema50) / ema50) * 25;
  }
  if (side === "LONG") {
    return a * 1.35 + r * 0.45 + emaStretch;
  }
  return a * 1.35 + (100 - r) * 0.45 + emaStretch;
}
