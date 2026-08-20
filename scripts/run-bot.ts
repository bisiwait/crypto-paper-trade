import { loadEnvConfig } from "@next/env";
import { installBotFileLogger } from "../src/bot/bot-file-logger";
import { formatCcxtExchangeLabel, readCcxtExchangeEnvConfig } from "../src/exchanges";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();
installBotFileLogger(process.env.BOT_LOG_FILE?.trim() ?? "");

async function main() {
  const publicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serverUrl = process.env.SUPABASE_URL;
  const publicAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serverAnonKey = process.env.SUPABASE_ANON_KEY;
  const resolvedUrl = publicUrl ?? serverUrl;
  const resolvedAnonKey = publicAnonKey ?? serverAnonKey;
  const hasUrl = Boolean(resolvedUrl);
  const hasAnonKey = Boolean(resolvedAnonKey);

  const ccxtCfg = readCcxtExchangeEnvConfig();
  console.log("Starting paper trade bot...");
  console.log(`[ENV] CCXT: ${formatCcxtExchangeLabel(ccxtCfg)}`);
  console.log(
    `[ENV] ticker timeout=${process.env.CCXT_TICKER_TIMEOUT_MS ?? "(default 30000)"}ms retries=${process.env.CCXT_TICKER_MAX_RETRIES ?? "(default 3)"} httpTimeout=${process.env.CCXT_TIMEOUT_MS ?? "(default 30000)"}ms`
  );
  console.log(`[ENV] PAPER_TRADE_ONLY=${process.env.PAPER_TRADE_ONLY ?? "true"}`);
  console.log(`[ENV] USE_TESTNET=${process.env.USE_TESTNET ?? "false"}`);
  console.log(
    `[ENV] BOT tick BOT_TICK_INTERVAL_MS=${process.env.BOT_TICK_INTERVAL_MS ?? "(default 60000, clamp 15s–120s)"} · BOT_WAIT_LOG_MS=${process.env.BOT_WAIT_LOG_MS ?? "(default 120000)"} · BOT_VERBOSE_LOGS=${process.env.BOT_VERBOSE_LOGS ?? "false"} · BOT_RISK_PER_TRADE=${process.env.BOT_RISK_PER_TRADE ?? "(default 0.05 notional vs cash)"}`
  );
  console.log(
    `[ENV] BOT_LOG_FILE=${process.env.BOT_LOG_FILE?.trim() || "(disabled)"} · BOT_SUPABASE_URL=${process.env.BOT_SUPABASE_URL ? "set" : "(use NEXT_PUBLIC_/SUPABASE_)"} · unsinkable: BOT_INIT_MAX_ATTEMPTS=${process.env.BOT_INIT_MAX_ATTEMPTS ?? "3"} BOT_UNSINKABLE_MAX_FATALS=${process.env.BOT_UNSINKABLE_MAX_FATALS ?? "3"} BOT_UNSINKABLE_MAX_TICK_FAILURES=${process.env.BOT_UNSINKABLE_MAX_TICK_FAILURES ?? "3"}`
  );
  console.log(
    `[ENV] Supabase URL: ${hasUrl ? "loaded" : "missing"}, Anon Key: ${hasAnonKey ? "loaded" : "missing"}`
  );
  console.log(
    `[ENV] URL source=${publicUrl ? "NEXT_PUBLIC_SUPABASE_URL" : "SUPABASE_URL"} value=${resolvedUrl ?? "missing"}`
  );
  console.log(
    `[ENV] KEY source=${publicAnonKey ? "NEXT_PUBLIC_SUPABASE_ANON_KEY" : "SUPABASE_ANON_KEY"}`
  );
  if (publicUrl && serverUrl && publicUrl !== serverUrl) {
    console.warn(
      "[ENV WARNING] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_URL are different."
    );
  }
  if (publicAnonKey && serverAnonKey && publicAnonKey !== serverAnonKey) {
    console.warn(
      "[ENV WARNING] NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_ANON_KEY are different."
    );
  }

  const { startBot } = await import("../src/bot/engine");
  const stopBot = startBot();

  const shutdown = () => {
    console.log("Stopping bot...");
    stopBot();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((error) => {
  console.error("Failed to start bot:", error);
  process.exit(1);
});
