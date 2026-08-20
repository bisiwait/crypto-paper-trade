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

export type ChartRange = "1h" | "24h" | "all";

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

export default function EquityChartClient({
  chartData,
  chartRange,
  onChartRangeChange,
  formatUsd,
}: Props) {
  return (
    <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-base font-semibold text-zinc-100">総資産の推移</h3>
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-400">
            現金残高は balances。ポジション相当額は ccxt Ticker（{chartData.length}
            points）
          </span>
          <div className="flex items-center gap-1">
            {(["1h", "24h", "all"] as ChartRange[]).map((range) => (
              <button
                key={range}
                type="button"
                onClick={() => onChartRangeChange(range)}
                className={`rounded px-2 py-1 text-xs ${
                  chartRange === range
                    ? "bg-emerald-500 text-black"
                    : "bg-white/10 text-zinc-200"
                }`}
              >
                {range === "1h" ? "過去1時間" : range === "24h" ? "過去24時間" : "全期間"}
              </button>
            ))}
          </div>
        </div>
      </div>
      {chartData.length < 2 ? (
        <p className="text-sm text-zinc-300">グラフ表示に十分な履歴がありません。</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-white/10 bg-black/20 p-2">
          <div className="h-64 w-full min-w-[700px]">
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
                    return [
                      formatUsd(Number.isFinite(n) ? n : 0),
                      label === "equity" ? "総資産(現金+評価額)" : label,
                    ];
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
