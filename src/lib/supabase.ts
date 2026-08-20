import { createClient } from "@supabase/supabase-js";

/** VPS / ボット専用。設定時はダッシュボード用の NEXT_PUBLIC_* より優先（クラウドで .env だけ差し替えしやすくする） */
const botSupabaseUrl = process.env.BOT_SUPABASE_URL?.trim() || undefined;
const botSupabaseAnonKey = process.env.BOT_SUPABASE_ANON_KEY?.trim() || undefined;

const publicSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serverSupabaseUrl = process.env.SUPABASE_URL;
const publicSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serverSupabaseAnonKey = process.env.SUPABASE_ANON_KEY;

if (publicSupabaseUrl && serverSupabaseUrl && publicSupabaseUrl !== serverSupabaseUrl) {
  console.warn(
    "[SUPABASE ENV WARNING] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_URL differ. NEXT_PUBLIC_SUPABASE_URL is used as canonical."
  );
}

if (
  publicSupabaseAnonKey &&
  serverSupabaseAnonKey &&
  publicSupabaseAnonKey !== serverSupabaseAnonKey
) {
  console.warn(
    "[SUPABASE ENV WARNING] NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_ANON_KEY differ. NEXT_PUBLIC_SUPABASE_ANON_KEY is used as canonical."
  );
}

const supabaseUrl = botSupabaseUrl ?? publicSupabaseUrl ?? serverSupabaseUrl;
const supabaseAnonKey = botSupabaseAnonKey ?? publicSupabaseAnonKey ?? serverSupabaseAnonKey;
export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

if (!isSupabaseConfigured) {
  console.warn(
    "Supabase env vars are missing. Set BOT_SUPABASE_URL/BOT_SUPABASE_ANON_KEY (VPS 推奨) or SUPABASE_* / NEXT_PUBLIC_SUPABASE_*."
  );
}

export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl as string, supabaseAnonKey as string)
  : null;
