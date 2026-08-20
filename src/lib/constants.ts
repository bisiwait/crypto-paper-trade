/**
 * ボットのポートフォリオ・ポジション上限（5 銘柄同時チャンスでも現金が枯れにくい既定値）。
 * 環境変数で上書き可。取引ペアの一覧は `trading-pairs.ts` の唯一の定義に追加してください。
 */

/** ペーパートレードの軍資金・ダッシュボード損益のベンチマーク（USD）。`balances` 初期行と揃える */
export const INITIAL_BALANCE_USD = 2000;

/** 1 トレードの名目は min(BOT_RISK_PER_TRADE, この上限)。既定 18%（15〜20% 帯） */
export const BOT_MAX_RISK_PER_TRADE_CAP = (() => {
  const d = Number.parseFloat(process.env.BOT_MAX_RISK_PER_TRADE_CAP ?? "");
  const v = Number.isFinite(d) && d > 0 ? d : 0.18;
  return Math.min(0.22, Math.max(0.12, v));
})();

/** 同時に建てられる銘柄数の上限。未設定時は 2（相関リスク抑制・スコア選別と併用） */
export const BOT_MAX_CONCURRENT_POSITIONS = (() => {
  const d = Number.parseInt(process.env.BOT_MAX_CONCURRENT_POSITIONS ?? "", 10);
  if (Number.isFinite(d) && d > 0) return Math.min(12, d);
  return 2;
})();

/** 既存建玉のエントリー名目合計 + 新規がこの割合×概算資産を超えないようにクランプ。既定 82%（手数料バッファ） */
export const BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION = (() => {
  const d = Number.parseFloat(process.env.BOT_MAX_PORTFOLIO_NOTIONAL_FRACTION ?? "");
  const v = Number.isFinite(d) && d > 0 ? d : 0.82;
  return Math.min(0.92, Math.max(0.55, v));
})();
