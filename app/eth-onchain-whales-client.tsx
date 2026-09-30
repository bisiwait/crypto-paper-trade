"use client";

import { useEffect, useState } from "react";
import {
  DASHBOARD_TIME_ZONE_SHORT_LABEL,
  formatBangkokTimeOnly,
  formatRelativeAgoBangkok,
} from "./lib/dashboard-datetime";
import type { EthOnchainWhalesResponse } from "@/src/lib/eth-onchain-whales";

const POLL_MS = 180_000;

function shortAddr(addr: string): string {
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatEth(n: number): string {
  if (n >= 1_000) return `${n.toLocaleString(undefined, { maximumFractionDigits: 0 })} ETH`;
  if (n >= 1) return `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} ETH`;
  return `${n.toPrecision(3)} ETH`;
}

export default function EthOnchainWhalesClient() {
  const [data, setData] = useState<EthOnchainWhalesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch("/api/whales/onchain-eth", {
          cache: "no-store",
          signal: AbortSignal.timeout(55_000),
        });
        const body = (await res.json()) as EthOnchainWhalesResponse;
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

  return (
    <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
      <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">
            ETH オンチェーン大口
          </h3>
          <p className="mt-1 text-xs text-zinc-500">
            Etherscan 上位アドレスから残高 ≥{" "}
            {(data?.minBalanceEth ?? 10_000).toLocaleString()} ETH
            を抽出し、直近7日・大口送金を新しい順で表示。相手が名簿上の取引所なら「→ Binance」等と判定します（約3分ごと）。
          </p>
        </div>
        {data?.richListFetchedAt ? (
          <p className="text-[11px] text-zinc-500 sm:shrink-0">
            リスト更新 {formatBangkokTimeOnly(data.richListFetchedAt)}（
            {DASHBOARD_TIME_ZONE_SHORT_LABEL}）
          </p>
        ) : null}
      </div>

      {loading && !data ? (
        <div className="h-40 animate-pulse rounded-xl border border-white/5 bg-zinc-800/35" />
      ) : error && !data ? (
        <p className="text-sm text-rose-300">取得に失敗しました: {error}</p>
      ) : data ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-white/10 bg-black/20 p-3">
            <p className="text-sm font-semibold text-zinc-100">
              残高 ≥ {data.minBalanceEth.toLocaleString()} ETH（
              {data.accounts.length} 件）
            </p>
            {data.accounts.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">該当アドレスなし</p>
            ) : (
              <ul className="mt-2 max-h-72 space-y-1.5 overflow-y-auto text-[11px] text-zinc-300">
                {data.accounts.map((a) => (
                  <li
                    key={a.address}
                    className="flex items-center justify-between gap-2 border-b border-white/5 pb-1.5 last:border-0"
                  >
                    <a
                      href={`https://etherscan.io/address/${a.address}`}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-sky-300 hover:underline"
                      title={a.address}
                    >
                      {a.nameTag ?? shortAddr(a.address)}
                    </a>
                    <span className="shrink-0 tabular-nums text-zinc-400">
                      {formatEth(a.balanceEth)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-xl border border-white/10 bg-black/20 p-3">
            <p className="text-sm font-semibold text-zinc-100">直近の大口送金</p>
            {!data.etherscanConfigured ? (
              <p className="mt-2 text-xs leading-relaxed text-amber-200/90">
                送金履歴を取るには{" "}
                <code className="rounded bg-white/10 px-1">ETHERSCAN_API_KEY</code>{" "}
                を <code className="rounded bg-white/10 px-1">.env.local</code>{" "}
                に設定してください（無料枠で可）。キー取得:{" "}
                <a
                  href="https://etherscan.io/apidashboard"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-300 underline-offset-2 hover:underline"
                >
                  etherscan.io/apidashboard
                </a>
              </p>
            ) : data.transfers.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">
                直近スキャン範囲に表示対象の送金がありません
              </p>
            ) : (
              <ul className="mt-2 max-h-72 space-y-2 overflow-y-auto">
                {data.transfers.map((t) => (
                  <li
                    key={`${t.hash}-${t.watchedAddress}`}
                    className="border-b border-white/5 pb-2 text-[11px] last:border-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={
                          t.direction === "IN"
                            ? "font-semibold text-emerald-300"
                            : "font-semibold text-rose-300"
                        }
                      >
                        {t.direction === "IN" ? "入金" : "出金"}{" "}
                        {formatEth(t.valueEth)}
                      </span>
                      <span className="text-zinc-500">
                        {formatRelativeAgoBangkok(t.timestamp)}
                      </span>
                    </div>
                    <p
                      className={
                        t.counterpartyKind === "exchange"
                          ? "mt-0.5 font-medium text-amber-200"
                          : "mt-0.5 text-zinc-400"
                      }
                    >
                      {t.routeLabel}
                      {t.counterpartyLabel
                        ? `（${t.counterpartyLabel}）`
                        : ""}
                    </p>
                    <p className="mt-0.5 text-zinc-500">
                      監視: {t.watchedLabel ?? shortAddr(t.watchedAddress)} · 相手:{" "}
                      <a
                        href={`https://etherscan.io/address/${t.counterpartyAddress}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sky-300/80 hover:underline"
                      >
                        {shortAddr(t.counterpartyAddress)}
                      </a>
                    </p>
                    <a
                      href={`https://etherscan.io/tx/${t.hash}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sky-300/90 hover:underline"
                    >
                      {shortAddr(t.hash)}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      {data?.note ? (
        <p className="mt-3 text-[10px] leading-relaxed text-zinc-500">{data.note}</p>
      ) : null}
      {error && data ? (
        <p className="mt-1 text-[10px] text-amber-300/90">再取得警告: {error}</p>
      ) : null}
    </section>
  );
}
