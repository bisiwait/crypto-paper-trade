/** Railway ダッシュボードが古い UI のままか確認するための表示用リビジョン（src 変更で再デプロイされる） */
export const EQUITY_CHART_UI_REVISION = "delta-y-1800-2200-v3" as const;

export type EquityChartYAxis = {
  domain: [number, number];
  ticks: number[];
};

export const YIELD_TREND_CHART_Y: EquityChartYAxis = {
  domain: [0, 3000],
  ticks: [0, 750, 1500, 2250, 3000],
};

export const DELTA_NEUTRAL_CHART_Y: EquityChartYAxis = {
  domain: [1800, 2200],
  ticks: [1800, 1900, 2000, 2100, 2200],
};

export type EquityHistoryBookId = "yield_trend" | "delta_neutral";

export function chartYAxisForBook(bookId: EquityHistoryBookId): EquityChartYAxis {
  return bookId === "delta_neutral" ? DELTA_NEUTRAL_CHART_Y : YIELD_TREND_CHART_Y;
}
