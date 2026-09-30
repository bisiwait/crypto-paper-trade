-- ボットの「なぜ今エントリーしないか」をダッシュボードへ渡すための単一行テーブル。
-- Supabase Dashboard → SQL Editor に貼り付けて Run してください。
--
-- 履歴は持たず常に最新のスナップショットだけを上書きする（id = 1 固定）。
-- 行数が増えないためポーリング負荷・ストレージともに一定。

create table if not exists public.bot_status (
  id integer primary key default 1,
  -- 銘柄ごとの見送り理由など。形は src/bot/bot-status.ts の BotStatusPayload に対応
  symbols jsonb not null default '[]'::jsonb,
  -- 全銘柄に共通の停止要因（サーキットブレーカー等）。無ければ null
  global_block text null,
  updatedat timestamptz not null default timezone('utc', now()),
  constraint bot_status_singleton check (id = 1)
);

comment on table public.bot_status is 'ボットの最新待機理由スナップショット（常に1行を上書き）';
comment on column public.bot_status.symbols is '銘柄ごとの状態・見送り理由の配列（BotStatusSymbol[]）';
comment on column public.bot_status.global_block is '全銘柄共通の停止要因。null なら無し';

insert into public.bot_status (id, symbols, global_block)
values (1, '[]'::jsonb, null)
on conflict (id) do nothing;

-- ペーパートレード用: anon キー（.env.local）から読み書き可能にする
alter table public.bot_status enable row level security;

drop policy if exists "paper_anon_bot_status" on public.bot_status;
create policy "paper_anon_bot_status" on public.bot_status
  for all to anon, authenticated using (true) with check (true);
