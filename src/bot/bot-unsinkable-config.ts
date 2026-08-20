/**
 * 不沈艦（死活）まわりの環境変数。クラウド移行時は .env / .env.bot のみで調整。
 */

const clampInt = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/** uncaughtException / unhandledRejection の許容回数（既定 3） */
export const BOT_UNSINKABLE_MAX_PROCESS_FATALS = clampInt(
  process.env.BOT_UNSINKABLE_MAX_FATALS,
  3,
  1,
  20
);

/** 連続ティック失敗（catch に入った回数）の許容（既定 3） */
export const BOT_UNSINKABLE_MAX_TICK_FAILURES = clampInt(
  process.env.BOT_UNSINKABLE_MAX_TICK_FAILURES,
  3,
  1,
  50
);

/** 起動時初期化（DB 読み込み等）の最大試行回数（既定 3） */
export const BOT_INIT_MAX_ATTEMPTS = clampInt(process.env.BOT_INIT_MAX_ATTEMPTS, 3, 1, 10);
