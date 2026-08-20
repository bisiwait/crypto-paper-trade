/**
 * 市場 OHLCV / Ticker の API Route が返す `error` 文字列、およびクライアント表示用。
 * ccxt がそのまま渡す MEXC の JSON 一行は UI に出さない。
 */
export function formatMarketFetchErrorMessage(raw: string): string {
  const s = raw.trim();
  if (!s) return "市場データの取得に失敗しました。";
  if (/timed out|timeout|ETIMEDOUT/i.test(s)) {
    return "OHLCV の取得がタイムアウトしました。通信または取引所の混雑が原因の可能性があります。しばらくしてから再度お試しください。";
  }
  if (
    /510|"code"\s*:\s*510|too frequent|requests are too frequent|429|rate limit|RATE_LIMIT|DDoS|banned until|RequestTimeout/i.test(
      s
    )
  ) {
    return "取引所の公開 API が混み合っています（レート制限）。数秒〜数十秒後に自動で再試行されます。";
  }
  return s;
}
