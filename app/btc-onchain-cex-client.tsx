"use client";

import { useEffect, useState } from "react";
import {
  DASHBOARD_TIME_ZONE_SHORT_LABEL,
  formatBangkokTimeOnly,
  formatRelativeAgoBangkok,
} from "./lib/dashboard-datetime";
import type { BtcCexInflowScanResult } from "@/src/lib/btc-onchain-cex";

const POLL_MS = 180_000;
/** 初回スキャンは遅いことがあるのでブラウザ側も余裕を見る */
const FETCH_TIMEOUT_MS = 120_000;

type ApiBody = BtcCexInflowScanResult & {
  directory?: { total: number; byExchange: Record<string, number> };
  stale?: boolean;
};

function shortAddr(addr: string): string {
  if (addr.length < 14) return addr;
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
}

function formatBtc(n: number): string {
  if (n >= 100) return `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })} BTC`;
  if (n >= 1) return `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} BTC`;
  return `${n.toPrecision(3)} BTC`;
}

export default function BtcOnchainCexClient() {
  const [data, setData] = useState<ApiBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch("/api/whales/onchain-btc", {
          cache: "no-store",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        const body = (await res.json()) as ApiBody;
        if (!res.ok && !(body.watched?.length || body.transfers?.length)) {
          throw new Error(body.error ?? `HTTP ${res.status}`);
        }
        if (!cancelled) {
          setData(body);
          setError(body.error ?? null);
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          const msg = e instanceof Error ? e.message : String(e);
          setError(
            /abort|timeout/i.test(msg)
              ? "取得がタイムアウトしました。再読み込みするか、少し待ってから自動更新を待ってください。"
              : msg
          );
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

  const lookbackH = data ? (data.lookbackMs / 3_600_000).toFixed(0) : "8";

  return (
    <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
      <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-zinc-100">
            BTC オンチェーン CEX 流入
          </h3>
          <p className="mt-1 text-xs text-zinc-500">
            mempool.space / blockstream で主要取引所ウォレットへの外部入金を監視（直近{" "}
            {lookbackH} 時間）。ボットの BTC ロング見送り判定にも使います（約3分ごと）。
          </p>
        </div>
        {data?.scannedAt ? (
          <p className="text-[11px] text-zinc-500 sm:shrink-0">
            更新 {formatBangkokTimeOnly(data.scannedAt)}
            {data.stale ? " · 更新中" : ""}（
            {DASHBOARD_TIME_ZONE_SHORT_LABEL}）
          </p>
        ) : null}
      </div>

      {loading && !data ? (
        <div className="space-y-2">
          <div className="h-40 animate-pulse rounded-xl border border-white/5 bg-zinc-800/35" />
          <p className="text-[11px] text-zinc-500">
            オンチェーン取得中です（初回は最大1分程度かかることがあります）…
          </p>
        </div>
      ) : error && !data ? (
        <p className="text-sm text-rose-300">取得に失敗しました: {error}</p>
      ) : data ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-white/10 bg-black/20 p-3">
            <p className="text-sm font-semibold text-zinc-100">監視アドレス</p>
            <p className="mt-1 text-[11px] text-zinc-500">
              名簿 {data.directory?.total ?? data.watched.length} 件中、優先{" "}
              {data.watched.length} 件をスキャン · 期間合計{" "}
              <span className="tabular-nums text-zinc-300">
                {formatBtc(data.sumInflowBtc)}
              </span>
              {" · "}単発最大{" "}
              <span className="tabular-nums text-zinc-300">
                {formatBtc(data.maxSingleInflowBtc)}
              </span>
            </p>
            {data.watched.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">監視先なし</p>
            ) : (
              <ul className="mt-2 max-h-72 space-y-1.5 overflow-y-auto text-[11px] text-zinc-300">
                {data.watched.map((a) => (
                  <li
                    key={a.address}
                    className="flex items-center justify-between gap-2 border-b border-white/5 pb-1.5 last:border-0"
                  >
                    <a
                      href={`https://mempool.space/address/${a.address}`}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate text-sky-300 hover:underline"
                      title={a.address}
                    >
                      {a.exchange}: {a.label}
                    </a>
                    <span className="shrink-0 text-zinc-500">
                      {shortAddr(a.address)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-xl border border-white/10 bg-black/20 p-3">
            <p className="text-sm font-semibold text-zinc-100">直近の大口入金</p>
            {data.transfers.length === 0 ? (
              <p className="mt-2 text-xs text-zinc-500">
                {data.error
                  ? "入金データの取得に失敗しました（監視リストは表示中）。自動再取得を待ちます。"
                  : "表示閾値以上の外部入金はありません"}
              </p>
            ) : (
              <ul className="mt-2 max-h-72 space-y-2 overflow-y-auto">
                {data.transfers.map((t) => (
                  <li
                    key={`${t.txid}-${t.cexAddress}`}
                    className="border-b border-white/5 pb-2 text-[11px] last:border-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-amber-200">
                        → {t.exchange} {formatBtc(t.valueBtc)}
                        {!t.confirmed ? (
                          <span className="ml-1 font-normal text-zinc-500">
                            (mempool)
                          </span>
                        ) : null}
                      </span>
                      <span className="text-zinc-500">
                        {formatRelativeAgoBangkok(t.timestamp)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-zinc-400">{t.cexLabel}</p>
                    <p className="mt-0.5 text-zinc-500">
                      from:{" "}
                      {t.fromAddress ? (
                        <a
                          href={`https://mempool.space/address/${t.fromAddress}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-300/80 hover:underline"
                        >
                          {shortAddr(t.fromAddress)}
                        </a>
                      ) : (
                        "—"
                      )}
                    </p>
                    <a
                      href={t.explorerTxUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sky-300/90 hover:underline"
                    >
                      {shortAddr(t.txid)}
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
      {(error && data) || data?.error ? (
        <p className="mt-1 text-[10px] text-amber-300/90">
          再取得警告: {error ?? data?.error}
        </p>
      ) : null}
    </section>
  );
}
