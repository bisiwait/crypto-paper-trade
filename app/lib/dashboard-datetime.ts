/**
 * ダッシュボード表示の基準タイムゾーン（タイ・バンコク UTC+7）
 */
export const DASHBOARD_TIME_ZONE = "Asia/Bangkok";

const FULL_OPTS: Intl.DateTimeFormatOptions = {
  timeZone: DASHBOARD_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
};

const TIME_ONLY_OPTS: Intl.DateTimeFormatOptions = {
  timeZone: DASHBOARD_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
};

const bangkokFull = new Intl.DateTimeFormat("ja-JP", FULL_OPTS);
const bangkokTimeOnly = new Intl.DateTimeFormat("ja-JP", TIME_ONLY_OPTS);

function coerceDate(input: Date | number | string): Date {
  if (input instanceof Date) return input;
  return new Date(input);
}

function formatPartsSlashDateTime(d: Date, fmt: Intl.DateTimeFormat): string {
  const p = fmt.formatToParts(d);
  const g = (t: Intl.DateTimeFormatPartTypes) => p.find((x) => x.type === t)?.value ?? "";
  if (fmt === bangkokTimeOnly) {
    return `${g("hour")}:${g("minute")}:${g("second")}`;
  }
  return `${g("year")}/${g("month")}/${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

/** YYYY/MM/DD HH:mm:ss（Asia/Bangkok） */
export function formatBangkokDateTime(input: Date | number | string): string {
  return formatPartsSlashDateTime(coerceDate(input), bangkokFull);
}

/** HH:mm:ss のみ（Asia/Bangkok） */
export function formatBangkokTimeOnly(input: Date | number | string): string {
  return formatPartsSlashDateTime(coerceDate(input), bangkokTimeOnly);
}

/**
 * 現在瞬間との経過を「〜秒前 / 分前 / 時間前 / 日前」で表示。
 * 差分はエポック ms なのでタイムゾーン非依存。表示文言の基準をタイ（バンコク）日時に揃える用途向け。
 */
export function formatRelativeAgoBangkok(
  event: Date | number | string,
  nowMs: number = Date.now()
): string {
  const t = coerceDate(event).getTime();
  const diff = Math.max(0, nowMs - t);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分前`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}時間前`;
  const day = Math.floor(hr / 24);
  return `${day}日前`;
}

export const DASHBOARD_TIME_ZONE_SHORT_LABEL = "Asia/Bangkok (UTC+7)";
