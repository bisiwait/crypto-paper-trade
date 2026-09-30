/**
 * bot_status テーブルの有無と現在値を確認する。
 * 使い方: npx tsx scripts/check-bot-status-table.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase
    .from("bot_status")
    .select("symbols, global_block, updatedat")
    .eq("id", 1)
    .maybeSingle();

  if (error) {
    console.log(
      JSON.stringify(
        {
          exists: false,
          error: error.message,
          hint: "supabase/migrations/20260829100000_bot_status_entry_reasons.sql を Supabase の SQL Editor で実行してください",
        },
        null,
        2
      )
    );
    return;
  }

  console.log(JSON.stringify({ exists: true, row: data }, null, 2));
}

void main().catch((err) => {
  console.error("[check-bot-status-table] failed:", err);
  process.exit(1);
});
