-- 全取引・残高履歴を削除し、軍資金 2,000 USD の balances を 1 件投入する。
-- ダッシュボードの pnl_baseline を解除し、以降の trades / balances を全件集計対象にする。
-- 適用: `supabase db push` または Supabase SQL エディタで手動実行。

truncate table public.trades restart identity cascade;
truncate table public.balances restart identity cascade;

update public.bot_settings
set pnl_baseline_at = null
where id = 1;

insert into public.balances (balance, reason, side, price, executedat)
values (
  2000,
  'INITIAL_RESET_2000_USD',
  null,
  null,
  timezone('utc', now())
);
