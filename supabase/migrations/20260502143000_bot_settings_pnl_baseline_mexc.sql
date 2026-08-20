-- MEXC 移行後の損益・利益率の起点: この時刻以降の trades / balances のみダッシュボード集計に含める。
-- 同時に現金残高を初期資金 10,000 USD にリセット（最新 balances 行がこれになる）。

alter table public.bot_settings
  add column if not exists pnl_baseline_at timestamptz;

update public.bot_settings
set pnl_baseline_at = timezone('utc', now())
where id = 1;

insert into public.balances (balance, reason, side, price, executedat)
values (
  10000,
  'MEXC_PNL_BASELINE',
  null,
  null,
  timezone('utc', now())
);
