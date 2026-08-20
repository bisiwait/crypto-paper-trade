-- 取引・残高を完全リセットし、初期資金 10,000 USD の balances を 1 件だけ投入する。
-- （ローカル / リモートで supabase db push または SQL エディタから実行）

truncate table public.trades restart identity cascade;
truncate table public.balances restart identity cascade;

insert into public.balances (balance, reason, side, price, executedat)
values (
  10000,
  'INITIAL_RESET',
  null,
  null,
  (timezone('utc', now()))
);
