"use client";

import { useEffect, useState } from "react";
import {
  DASHBOARD_TIME_ZONE_SHORT_LABEL,
  formatBangkokTimeOnly,
  formatRelativeAgoBangkok,
} from "./lib/dashboard-datetime";
import type { WhaleMove, WhaleMovesResponse } from "@/src/lib/whale-moves";
import { TRADING_PAIR_KEYS_ORDERED, type TradingPairKey } from "@/src/lib/trading-pairs";

const POLL_MS = 30_000;

function formatNotional(usd: number): string {
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

function formatQty(n: number): string {
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

type Props = {
  formatPrice: (value: number) => string;
};

export default function WhaleMovesClient({ formatPrice }: Props) {
  const [data, setData] = useState<WhaleMovesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch("/api/whales/recent", {
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
        });
        const body = (await res.json()) as WhaleMovesResponse & { error?: string };
        if (!res.ok) {
          throw new Error(body.error ?? `HTTP ${res.status}`);
        }
        if (!cancelled) {
          setData(body);
          setError(null);
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          setLoading(false);
        }
      }
    };

    void load();
    const timer = window.setInterval(() => {
      void load();
    }, POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const byPair = (key: TradingPairKey): WhaleMove[] =>
    (data?.moves ?? []).filter((m) => m.pairKey === key).slice(0, 5);

  return (
    <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
      <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">直近の大口移動</h3>
          <p className="mt-1 text-xs text-zinc-500">
            監視銘柄ごとの取引所大口約定（名目が閾値以上）。オンチェーンのウォレット転送ではなく、
            板で観測された大きな成行です。30秒ごとに更新。
          </p>
        </div>
        {data ? (
          <p className="text-[11px] text-zinc-500 sm:shrink-0">
            {formatBangkokTimeOnly(data.fetchedAt)}（{DASHBOARD_TIME_ZONE_SHORT_LABEL}）·{" "}
            {data.exchangeId}
          </p>
        ) : null}
      </div>

      {loading && !data ? (
        <div className="h-36 animate-pulse rounded-xl border border-white/5 bg-zinc-800/35" />
      ) : error && !data ? (
        <p className="text-sm text-rose-300">取得に失敗しました: {error}</p>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2 text-[11px] text-zinc-400">
            {TRADING_PAIR_KEYS_ORDERED.map((key) => (
              <span
                key={key}
                className="rounded border border-white/10 bg-black/25 px-2 py-1"
              >
                {key} ≥ {formatNotional(data?.thresholdsUsd[key] ?? 0)}
              </span>
            ))}
          </div>

          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {TRADING_PAIR_KEYS_ORDERED.map((key) => {
              const rows = byPair(key);
              return (
                <div
                  key={key}
                  className="rounded-xl border border-white/10 bg-black/20 p-3"
                >
                  <p className="text-sm font-semibold text-zinc-100">{key}</p>
                  {rows.length === 0 ? (
                    <p className="mt-2 text-xs text-zinc-500">
                      直近スキャン範囲に閾値超えなし
                    </p>
                  ) : (
                    <ul className="mt-2 space-y-2">
                      {rows.map((m) => (
                        <li
                          key={m.id}
                          className="border-b border-white/5 pb-2 last:border-0 last:pb-0"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={
                                m.side === "BUY"
                                  ? "text-xs font-semibold text-emerald-300"
                                  : "text-xs font-semibold text-rose-300"
                              }
                            >
                              {m.side === "BUY" ? "買い" : "売り"}{" "}
                              {formatNotional(m.notionalUsd)}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              {formatRelativeAgoBangkok(m.executedAt)}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[11px] text-zinc-400">
                            {formatQty(m.quantity)} @ {formatPrice(m.price)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>

          {data?.note ? (
            <p className="mt-3 text-[10px] leading-relaxed text-zinc-500">{data.note}</p>
          ) : null}
          {error ? (
            <p className="mt-1 text-[10px] text-amber-300/90">再取得警告: {error}</p>
          ) : null}
        </>
      )}
    </section>
  );
}
