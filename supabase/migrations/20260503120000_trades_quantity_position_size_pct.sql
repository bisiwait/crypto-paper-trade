-- 約定数量とエントリー時の資金使用率（%）を保存（ダッシュボードのポジションサイズ表示用）
alter table public.trades
  add column if not exists quantity double precision not null default 1;

alter table public.trades
  add column if not exists position_size_pct double precision null;

comment on column public.trades.quantity is 'ベース資産の約定数量（例: ETH 本数）。既定 1';
comment on column public.trades.position_size_pct is 'エントリー時点の現金残高に対する名目元本の割合（0–100）。BUY/SHORT のみ';
