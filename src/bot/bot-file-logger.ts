import { appendFileSync } from "node:fs";
import { inspect } from "node:util";

let mirrorInstalled = false;
let logFilePath = "";

function stamp(): string {
  return new Date().toISOString();
}

function formatArgs(args: unknown[]): string {
  return args
    .map((a) =>
      typeof a === "string" ? a : inspect(a, { depth: 5, breakLength: 200, maxArrayLength: 50 })
    )
    .join(" ");
}

function appendLine(level: string, line: string): void {
  if (!logFilePath) return;
  try {
    appendFileSync(logFilePath, `[${stamp()}] [${level}] ${line}\n`, { encoding: "utf8" });
  } catch {
    /* ディスク不可時は黙ってコンソールのみ */
  }
}

/** ファイルのみ（console ミラー前の致命ログ用） */
export function appendBotLogFileRaw(message: string): void {
  appendLine("FATAL", message);
}

/**
 * `console.log` / `warn` / `error` をターミナルに出しつつ `BOT_LOG_FILE` に追記する。
 * 二重呼び出しは無視。
 */
export function installBotFileLogger(resolvedPath: string): void {
  const p = resolvedPath.trim();
  if (!p || mirrorInstalled) return;
  mirrorInstalled = true;
  logFilePath = p;

  const originals = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  console.log = (...args: unknown[]) => {
    originals.log(...args);
    appendLine("LOG", formatArgs(args));
  };
  console.warn = (...args: unknown[]) => {
    originals.warn(...args);
    appendLine("WARN", formatArgs(args));
  };
  console.error = (...args: unknown[]) => {
    originals.error(...args);
    appendLine("ERROR", formatArgs(args));
  };

  originals.log(`[BOT LOG FILE] mirroring console to ${logFilePath}`);
}
