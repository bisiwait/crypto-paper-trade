-- crypto-paper-trade 用の初期スキーマ（新規 Supabase プロジェクト向け）
-- Supabase Dashboard → SQL Editor に貼り付けて Run してください。
-- 既存テーブルがある場合は IF NOT EXISTS / ON CONFLICT で安全にスキップします。

create table if not exists public.trades (
  id bigint generated always as identity primary key,
  side text not null,
  symbol text not null,
  price double precision not null,
  averageprice double precision not null default 0,
  triggerprice double precision not null default 0,
  pnl double precision null,
  fee double precision null,
  net_pnl double precision null,
  quantity double precision not null default 1,
  position_size_pct double precision null,
  istest boolean not null default false,
  executedat timestamptz not null default timezone('utc', now())
);

comment on column public.trades.fee is '当該約定にかかった手数料額（USD 想定）';
comment on column public.trades.net_pnl is '手数料控除後の純損益（決済行のみ）';
comment on column public.trades.quantity is 'ベース資産の約定数量（例: ETH 本数）。既定 1';
comment on column public.trades.position_size_pct is 'エントリー時点の現金残高に対する名目元本の割合（0–100）。BUY/SHORT のみ';

create table if not exists public.balances (
  id bigint generated always as identity primary key,
  balance double precision not null,
  reason text not null,
  side text null,
  price double precision null,
  executedat timestamptz not null default timezone('utc', now())
);

create table if not exists public.bot_settings (
  id integer primary key default 1,
  active_pair text not null default 'ETH',
  pnl_baseline_at timestamptz null,
  constraint bot_settings_singleton check (id = 1)
);

insert into public.bot_settings (id, active_pair, pnl_baseline_at)
values (1, 'ETH', null)
on conflict (id) do nothing;

-- ペーパートレード用: anon キー（.env.local）から読み書き可能にする
alter table public.trades enable row level security;
alter table public.balances enable row level security;
alter table public.bot_settings enable row level security;

drop policy if exists "paper_anon_trades" on public.trades;
create policy "paper_anon_trades" on public.trades
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "paper_anon_balances" on public.balances;
create policy "paper_anon_balances" on public.balances
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "paper_anon_bot_settings" on public.bot_settings;
create policy "paper_anon_bot_settings" on public.bot_settings
  for all to anon, authenticated using (true) with check (true);

-- 軍資金 2,000 USD で開始（テーブルが空のときのみ投入）
insert into public.balances (balance, reason, side, price, executedat)
select 2000, 'INITIAL_RESET_2000_USD', null, null, timezone('utc', now())
where not exists (select 1 from public.balances);
