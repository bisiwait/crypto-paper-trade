"use client";

import { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";
import useSWR from "swr";

export type CurrencyCode = "USD" | "JPY";

type FxResponse = {
  usdJpy?: number;
  source?: string;
  fetchedAt?: string;
  error?: string;
};

type CurrencyContextValue = {
  currency: CurrencyCode;
  setCurrency: (next: CurrencyCode) => void;
  usdJpyRate: number;
  fxSource: string | null;
  fxFetchedAt: string | null;
  fxLoading: boolean;
  convertFromUsd: (usd: number) => number;
  formatMoney: (usd: number) => string;
  /** 累計損益など「USD 建てのトレード成績」のみに使用（表示通貨が JPY でも為替換算しない） */
  formatUsdOnly: (usd: number) => string;
};

const CurrencyContext = createContext<CurrencyContextValue | null>(null);
const FX_REFRESH_MS = 60 * 60 * 1000;
const FALLBACK_USDJPY = 150;

async function fetchUsdJpy(): Promise<FxResponse> {
  const res = await fetch("/api/fx/usdjpy", { cache: "no-store" });
  const body = (await res.json()) as FxResponse;
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

function normalizeRate(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : FALLBACK_USDJPY;
}

function getStoredCurrency(): CurrencyCode {
  if (typeof window === "undefined") return "USD";
  const raw = window.localStorage.getItem("displayCurrency");
  return raw === "JPY" ? "JPY" : "USD";
}

export function CurrencyProvider({ children }: { children: React.ReactNode }) {
  /** サーバーと初回クライアント描画を一致させる（localStorage はマウント後のみ反映） */
  const [currency, setCurrencyState] = useState<CurrencyCode>("USD");

  useLayoutEffect(() => {
    queueMicrotask(() => {
      setCurrencyState(getStoredCurrency());
    });
  }, []);
  const { data, isLoading } = useSWR("fx-usdjpy", fetchUsdJpy, {
    refreshInterval: FX_REFRESH_MS,
    revalidateOnFocus: false,
    dedupingInterval: FX_REFRESH_MS,
  });

  const usdJpyRate = normalizeRate(data?.usdJpy);
  const formatters = useMemo(
    () => ({
      USD: new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      JPY: new Intl.NumberFormat("ja-JP", {
        style: "currency",
        currency: "JPY",
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }),
    }),
    []
  );

  const value = useMemo<CurrencyContextValue>(() => {
    const convertFromUsd = (usd: number): number => {
      if (!Number.isFinite(usd)) return 0;
      return currency === "JPY" ? usd * usdJpyRate : usd;
    };
    const formatMoney = (usd: number): string => {
      const converted = convertFromUsd(usd);
      return (currency === "JPY" ? formatters.JPY : formatters.USD).format(converted);
    };
    const formatUsdOnly = (usd: number): string => {
      const n = Number.isFinite(usd) ? usd : 0;
      return formatters.USD.format(n);
    };
    return {
      currency,
      setCurrency: (next: CurrencyCode) => {
        setCurrencyState(next);
        if (typeof window !== "undefined") {
          window.localStorage.setItem("displayCurrency", next);
        }
      },
      usdJpyRate,
      fxSource: data?.source ?? null,
      fxFetchedAt: data?.fetchedAt ?? null,
      fxLoading: isLoading,
      convertFromUsd,
      formatMoney,
      formatUsdOnly,
    };
  }, [currency, data?.fetchedAt, data?.source, formatters.JPY, formatters.USD, isLoading, usdJpyRate]);

  return <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>;
}

export function useCurrency() {
  const ctx = useContext(CurrencyContext);
  if (!ctx) {
    throw new Error("useCurrency must be used inside CurrencyProvider");
  }
  return ctx;
}

