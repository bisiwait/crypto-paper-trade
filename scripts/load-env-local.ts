import * as fs from "node:fs";
import * as path from "node:path";

/**
 * `tsx scripts/run-bot.ts` では @next/env だけだと .env.local が拾えない環境があるため、
 * プロジェクト直下の .env.local を明示的に process.env に上書きマージする。
 */
export function mergeEnvLocalIntoProcessEnv(): void {
  const filePath = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(filePath)) {
    return;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (!key) continue;
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}
