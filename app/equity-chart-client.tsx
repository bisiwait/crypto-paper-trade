"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { DASHBOARD_TIME_ZONE_SHORT_LABEL } from "./lib/dashboard-datetime";

/** 表示レンジ（ルックバック） */
export type ChartRange = "15m" | "1h" | "1d";

export type EquityChartPoint = {
  equity: number;
  cash: number;
  positionValue: number;
  executedAt: string;
  timeLabel: string;
};

type Props = {
  chartData: EquityChartPoint[];
  chartRange: ChartRange;
  onChartRangeChange: (range: ChartRange) => void;
  formatUsd: (value: number) => string;
};

const RANGE_LABELS: Record<ChartRange, string> = {
  "15m": "15分",
  "1h": "1時間",
  "1d": "1日",
};

export default function EquityChartClient({
  chartData,
  chartRange,
  onChartRangeChange,
  formatUsd,
}: Props) {
  return (
    <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">総資産の推移</h3>
          <p className="mt-1 text-xs text-zinc-500">
            DB の balances＋建玉評価（過去は建値、直近は Ticker）。取引所 OHLCV
            は使いません（{chartData.length} points）
          </p>
        </div>
        <div className="flex items-center gap-1">
          {(["15m", "1h", "1d"] as ChartRange[]).map((range) => (
            <button
              key={range}
              type="button"
              onClick={() => onChartRangeChange(range)}
              className={`rounded px-2.5 py-1 text-xs font-medium ${
                chartRange === range
                  ? "bg-emerald-500 text-black"
                  : "bg-white/10 text-zinc-200 hover:bg-white/15"
              }`}
            >
              {RANGE_LABELS[range]}
            </button>
          ))}
        </div>
      </div>
      {chartData.length < 2 ? (
        <p className="text-sm text-zinc-300">
          この期間のグラフ表示に十分な残高履歴がありません（約定が進むと点が増えます）。
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-white/10 bg-black/20 p-2">
          <div className="h-64 w-full min-w-[560px]">
            <ResponsiveContainer width="100%" height={256}>
              <AreaChart data={chartData}>
                <defs>
                  <linearGradient id="equityGradient" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.45} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.03} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.09)" strokeDasharray="3 3" />
                <XAxis
                  dataKey="timeLabel"
                  tick={{ fill: "#9ca3af", fontSize: 11 }}
                  minTickGap={24}
                />
                <YAxis
                  tick={{ fill: "#9ca3af", fontSize: 11 }}
                  tickFormatter={(value) => formatUsd(value)}
                  width={90}
                  domain={["auto", "auto"]}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "rgba(2,6,23,0.95)",
                    border: "1px solid rgba(255,255,255,0.15)",
                    borderRadius: "8px",
                    color: "#e5e7eb",
                  }}
                  formatter={(value, name) => {
                    const n = typeof value === "number" ? value : Number(value);
                    const label = typeof name === "string" ? name : String(name);
                    const title =
                      label === "equity"
                        ? "総資産"
                        : label === "cash"
                          ? "現金"
                          : label === "positionValue"
                            ? "建玉評価"
                            : label;
                    return [formatUsd(Number.isFinite(n) ? n : 0), title];
                  }}
                  labelFormatter={(label) =>
                    `日時: ${label} (${DASHBOARD_TIME_ZONE_SHORT_LABEL})`
                  }
                />
                <Area
                  type="monotone"
                  dataKey="equity"
                  stroke="#10b981"
                  strokeWidth={3}
                  fill="url(#equityGradient)"
                  dot={false}
                  activeDot={{ r: 5, fill: "#10b981" }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </section>
  );
}
