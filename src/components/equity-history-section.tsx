"use client";

import { useMemo } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { EquityChartYAxis } from "@/src/lib/equity-chart-axis";
import type { EquityHistoryBook } from "@/src/lib/equity-history";

function formatUsd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

function pnlTone(n: number): string {
  if (n > 0) return "text-emerald-300";
  if (n < 0) return "text-rose-300";
  return "text-zinc-300";
}

export type EquityHistorySectionProps = {
  book: EquityHistoryBook;
  yAxis: EquityChartYAxis;
  formatTimeLabel: (d: Date) => string;
};

export function EquityHistorySection({ book, yAxis, formatTimeLabel }: EquityHistorySectionProps) {
  const rows = useMemo(
    () =>
      book.points.map((p) => ({
        at: p.at,
        label: formatTimeLabel(new Date(p.at)),
        equity: p.equityUsd,
      })),
    [book.points, formatTimeLabel]
  );

  return (
    <section className="rounded-2xl border border-white/10 bg-black/25 p-5 shadow-lg backdrop-blur-sm md:p-6">
      <p className="mb-3 rounded-lg border border-sky-500/20 bg-sky-950/30 px-3 py-2 text-sm text-sky-100/90">
        <strong className="text-sky-200">見方:</strong> 表示は評価額のみです。損益は右上の「初期比」と点線の「初期
        $2,000」から読みます。
      </p>

      <header className="mb-4 flex flex-col gap-2 border-b border-white/10 pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-bold text-zinc-50">{book.title}</h2>
          <p className="mt-1 text-sm text-zinc-400">{book.subtitle}</p>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wider text-zinc-500">評価額</p>
          <p className="text-2xl font-bold text-sky-100">{formatUsd(book.currentEquityUsd)}</p>
          <p className={`text-sm font-medium ${pnlTone(book.pnlVsInitialUsd)}`}>
            初期比 {book.pnlVsInitialUsd >= 0 ? "+" : ""}
            {formatUsd(book.pnlVsInitialUsd)}（{book.initialBalanceUsd} 起点）
          </p>
        </div>
      </header>

      <div className="h-72 w-full min-w-0 md:h-80">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            key={book.bookId}
            data={rows}
            margin={{ top: 8, right: 12, left: 4, bottom: 0 }}
          >
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" />
            <XAxis
              dataKey="label"
              tick={{ fill: "#a1a1aa", fontSize: 10 }}
              interval="preserveStartEnd"
              minTickGap={28}
            />
            <YAxis
              type="number"
              domain={yAxis.domain}
              ticks={yAxis.ticks}
              allowDataOverflow
              tick={{ fill: "#a1a1aa", fontSize: 11 }}
              tickFormatter={(v) => `$${v}`}
              width={64}
            />
            <Tooltip
              contentStyle={{
                background: "rgba(15,23,42,0.95)",
                border: "1px solid rgba(255,255,255,0.15)",
                borderRadius: 8,
              }}
              labelStyle={{ color: "#e4e4e7" }}
              formatter={(value) => {
                const n = typeof value === "number" ? value : Number(value);
                return [Number.isFinite(n) ? formatUsd(n) : "—", "評価額"];
              }}
            />
            <Legend
              formatter={() => "評価額"}
              wrapperStyle={{ fontSize: 12, color: "#d4d4d8" }}
            />
            <ReferenceLine
              y={book.initialBalanceUsd}
              stroke="rgba(56,189,248,0.55)"
              strokeDasharray="4 4"
              label={{ value: "初期", fill: "#7dd3fc", fontSize: 11, position: "insideTopRight" }}
            />
            <Line
              type="monotone"
              dataKey="equity"
              name="equity"
              stroke="#38bdf8"
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>

      <p className="mt-3 text-xs leading-relaxed text-zinc-500">{book.dataNote}</p>
      <p className="mt-1 text-xs text-zinc-600">
        データ点: {book.points.length} 件
        {book.bookId === "delta_neutral" ? (
          <span className="text-zinc-500">
            {" "}
            ・ 縦軸 ${yAxis.domain[0]}–${yAxis.domain[1]}
          </span>
        ) : null}
      </p>
    </section>
  );
}
