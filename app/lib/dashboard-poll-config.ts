/**
 * 遅い回線・localhost 負荷向けのポーリング間隔（ms）。
 * `NEXT_PUBLIC_*` で上書き可能（数値のみ、不正時はフォールバック）。
 */

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = typeof process !== "undefined" ? process.env[name] : undefined;
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 500 ? n : fallback;
}

const IS_DEV = process.env.NODE_ENV === "development";

/** `/api/market/ticker` を叩くクライアント間隔（開発時のみ長め。本番は従来どおり 1s） */
export const MARKET_TICKER_POLL_MS = readPositiveIntEnv(
  "NEXT_PUBLIC_MARKET_TICKER_POLL_MS",
  IS_DEV ? 30_000 : 1_000
);

/** Supabase ダッシュボード（約定・残高など）の同期間隔 */
export const DASHBOARD_SUPABASE_POLL_MS = readPositiveIntEnv(
  "NEXT_PUBLIC_DASHBOARD_SUPABASE_POLL_MS",
  IS_DEV ? 15_000 : 1_000
);
