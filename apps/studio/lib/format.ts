import { formatInZone, type DateStyle } from "@flowcms/shared/time";

/** The browser's locale for words and order ("Jun 16" vs "16 Jun"); the zone always comes from the workspace. */
const locale = () => (typeof navigator !== "undefined" ? navigator.language : undefined);

/** A date or time in the workspace zone (`useTimeZone()`); "" for a missing or bad value. */
export function formatZoned(at: Date | string | number | null | undefined, tz: string, style: DateStyle): string {
    if (at === null || at === undefined || at === "") return "";
    return formatInZone(at, tz, style, { locale: locale() });
}

/** Short date label, e.g. "May 30". */
export const formatDate = (iso: string | Date, tz: string) => formatZoned(iso, tz, "date");

/** Date with year, e.g. "May 30, 2026". */
export const formatDateYear = (iso: string | Date | number, tz: string) => formatZoned(iso, tz, "dateYear");

/** Date + time label, e.g. "Jun 16, 11:04 PM" (for logs where the time matters). */
export const formatDateTime = (iso: string | Date, tz: string) => formatZoned(iso, tz, "dateTime");

/** Date + time with the year, e.g. "Jun 16, 2026, 11:04 PM" (audit trails, backups). */
export const formatDateTimeYear = (iso: string | Date, tz: string) => formatZoned(iso, tz, "dateTimeYear");

/** Time of day, e.g. "11:04 PM". */
export const formatTime = (iso: string | Date, tz: string) => formatZoned(iso, tz, "time");

/** Compact number, e.g. 12840 -> "12.8K". */
export function formatCount(n: number): string {
    if (n === 0) return "—";
    if (n < 1000) return String(n);
    if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
