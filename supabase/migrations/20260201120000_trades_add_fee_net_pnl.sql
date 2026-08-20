-- trades に手数料と純損益カラムを追加（既存行は NULL のまま。アプリ側で暫定推定表示）
alter table public.trades
  add column if not exists fee double precision null,
  add column if not exists net_pnl double precision null;

comment on column public.trades.fee is '当該約定にかかった手数料額（USD 想定）';
comment on column public.trades.net_pnl is '手数料控除後の純損益（決済行のみ）';
