/**
 * Calendar maths in a named IANA time zone ("Asia/Kolkata"), so "today", "this
 * week" and streaks mean the same thing on the server and in every browser.
 * Built on Intl only; no date library.
 */

type Parts = { y: number; m: number; d: number; h: number; mi: number; s: number };

function parts(at: Date, tz: string): Parts {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
    return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** Whether `tz` is a real IANA time zone name this runtime knows ("Europe/London",
 *  "UTC"). Empty, misspelt and made-up names are not. */
export function isTimeZone(tz: unknown): tz is string {
    if (typeof tz !== "string" || !tz.trim() || tz !== tz.trim()) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Every IANA zone the runtime knows, UTC first, for a picker. */
export function timeZones(): string[] {
    const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    return ["UTC", ...all.filter((z) => z !== "UTC")];
}

/** `tz` when the runtime knows it, else "UTC" (a bad stored value never throws). */
export function safeTimeZone(tz?: string | null): string {
    try {
        if (tz) new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return tz || "UTC";
    } catch {
        return "UTC";
    }
}

/** How far ahead of UTC the zone is at this instant, in milliseconds. */
export function tzOffsetMs(at: Date, tz: string): number {
    const p = parts(at, tz);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(+at / 1000) * 1000;
}

/** The instant a wall-clock midnight happens in the zone (day overflow is fine). */
function localMidnight(y: number, m: number, d: number, tz: string): Date {
    const guess = Date.UTC(y, m - 1, d);
    const off = tzOffsetMs(new Date(guess), tz);
    // Re-check at the corrected instant: the offset differs across a DST change.
    const off2 = tzOffsetMs(new Date(guess - off), tz);
    return new Date(guess - off2);
}

/** Midnight (in the zone) of the day containing `at`, moved by `addDays`. */
export function zonedDayStart(at: Date, tz: string, addDays = 0): Date {
    const p = parts(at, tz);
    return localMidnight(p.y, p.m, p.d + addDays, tz);
}

/** Day of the week in the zone, Monday = 0 … Sunday = 6. */
export function zonedWeekday(at: Date, tz: string): number {
    const p = parts(at, tz);
    return (new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() + 6) % 7;
}

/** Monday midnight (in the zone) of the week containing `at`. */
export function zonedWeekStart(at: Date, tz: string): Date {
    return zonedDayStart(at, tz, -zonedWeekday(at, tz));
}

/** "YYYY-MM-DD" of the day containing `at` in the zone. */
export function zonedDayKey(at: Date, tz: string): string {
    const p = parts(at, tz);
    return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Hour of the day (0-23) and day of the month in the zone. */
export function zonedClock(at: Date, tz: string): { hour: number; day: number; month: number } {
    const p = parts(at, tz);
    return { hour: p.h, day: p.d, month: p.m };
}

/** A wall-clock moment: what a clock on the wall in the zone reads. `m` is 1-12. */
export type ZonedWall = { y: number; m: number; d: number; h: number; min: number };

/**
 * The instant a wall-clock time means in the zone (so "9:00 AM Eastern" is the same
 * instant for everyone, whatever their browser's zone). Daylight saving:
 *  - a time that is repeated when clocks go back (1:30 AM on 2026-11-01 New York)
 *    is the first one, the earlier instant;
 *  - a time that does not exist when clocks go forward (2:30 AM on 2026-03-08) is
 *    read with the offset from before the jump, so it lands an hour later on the
 *    wall (3:30 AM).
 */
export function zonedToUtc(w: ZonedWall, tz: string): Date {
    const zone = safeTimeZone(tz);
    const wall = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min);
    const DAY = 24 * 3600 * 1000;
    const before = tzOffsetMs(new Date(wall - DAY), zone);
    const after = tzOffsetMs(new Date(wall + DAY), zone);
    const fits = [...new Set([before, after])].map((o) => wall - o).filter((t) => wall - t === tzOffsetMs(new Date(t), zone));
    return new Date(fits.length ? Math.min(...fits) : wall - before);
}

/** Whether a wall-clock time is fine, skipped (clocks jump over it) or repeated (clocks go back over it). */
export function zonedWallStatus(w: ZonedWall, tz: string): "ok" | "skipped" | "repeated" {
    const zone = safeTimeZone(tz);
    const wall = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min);
    const DAY = 24 * 3600 * 1000;
    const offs = [...new Set([tzOffsetMs(new Date(wall - DAY), zone), tzOffsetMs(new Date(wall + DAY), zone)])];
    const fits = offs.map((o) => wall - o).filter((t) => wall - t === tzOffsetMs(new Date(t), zone));
    return fits.length === 0 ? "skipped" : fits.length > 1 ? "repeated" : "ok";
}

/** The wall clock the zone shows at this instant. */
export function zonedWall(at: Date, tz: string): ZonedWall {
    const p = parts(at, tz);
    return { y: p.y, m: p.m, d: p.d, h: p.h, min: p.mi };
}

export type DateStyle =
    /** "Jun 16" */ | "date"
    /** "Jun 16, 2026" */ | "dateYear"
    /** "June 16, 2026" */ | "dateLong"
    /** "Jun 16, 11:04 PM" */ | "dateTime"
    /** "Jun 16, 2026, 11:04 PM" */ | "dateTimeYear"
    /** "11:04 PM" */ | "time"
    /** "Tuesday, June 16" */ | "monthDay"
    /** "5 min ago", "2 days ago", then the date */ | "relative";

const STYLE_OPTIONS: Record<Exclude<DateStyle, "relative">, Intl.DateTimeFormatOptions> = {
    date: { month: "short", day: "numeric" },
    dateYear: { year: "numeric", month: "short", day: "numeric" },
    dateLong: { year: "numeric", month: "long", day: "numeric" },
    dateTime: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
    dateTimeYear: { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
    time: { hour: "numeric", minute: "2-digit" },
    monthDay: { weekday: "long", month: "long", day: "numeric" },
};

/**
 * Format a moment in a named zone. The one place dates are turned into text:
 * everything shown to a person follows the workspace zone, never the browser's.
 * `locale` defaults to en-US (the studio passes the browser's); `now` is for "relative".
 */
export function formatInZone(at: Date | string | number, tz: string, style: DateStyle, opts: { locale?: string | string[]; now?: Date } = {}): string {
    const d = at instanceof Date ? at : new Date(at);
    if (Number.isNaN(d.getTime())) return "";
    const zone = safeTimeZone(tz);
    const locale = opts.locale ?? "en-US";
    if (style === "relative") {
        const secs = Math.round(((opts.now ?? new Date()).getTime() - d.getTime()) / 1000);
        if (secs < 60 && secs > -60) return "just now";
        if (secs < 0) return new Intl.DateTimeFormat(locale, { timeZone: zone, ...STYLE_OPTIONS.dateTime }).format(d);
        if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
        if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`;
        if (secs < 7 * 86400) {
            const days = Math.floor(secs / 86400);
            return `${days} day${days === 1 ? "" : "s"} ago`;
        }
        return new Intl.DateTimeFormat(locale, { timeZone: zone, ...STYLE_OPTIONS.date }).format(d);
    }
    return new Intl.DateTimeFormat(locale, { timeZone: zone, ...STYLE_OPTIONS[style] }).format(d);
}

/** Short zone name at an instant, "EST" or "EDT" (falls back to the zone name). */
export function zoneAbbr(at: Date, tz: string): string {
    const zone = safeTimeZone(tz);
    const short = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
    return short ?? zone;
}

/** "America/New_York (EST)": the zone and what it is called at that instant. */
export function zoneLabel(at: Date, tz: string): string {
    const zone = safeTimeZone(tz);
    const short = zoneAbbr(at, zone);
    return short && short !== zone ? `${zone} (${short})` : zone;
}
