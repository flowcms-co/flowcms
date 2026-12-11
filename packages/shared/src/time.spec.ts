import { describe, expect, it } from "vitest";
import { safeTimeZone, zonedClock, zonedDayKey, zonedDayStart, zonedWeekStart, zonedWeekday } from "./time";

describe("zoned calendar maths", () => {
    // 2026-10-05 is a Monday. 20:00 UTC that day is already Tuesday 01:30 in India.
    const at = new Date("2026-10-05T20:00:00Z");

    it("finds the day and week a moment falls in for the workspace's zone", () => {
        expect(zonedDayKey(at, "UTC")).toBe("2026-10-05");
        expect(zonedDayKey(at, "Asia/Kolkata")).toBe("2026-10-06");
        expect(zonedWeekday(at, "UTC")).toBe(0);
        expect(zonedWeekday(at, "Asia/Kolkata")).toBe(1);
        expect(zonedDayStart(at, "Asia/Kolkata").toISOString()).toBe("2026-10-05T18:30:00.000Z");
        expect(zonedWeekStart(at, "Asia/Kolkata").toISOString()).toBe("2026-10-04T18:30:00.000Z");
        expect(zonedClock(at, "Asia/Kolkata")).toEqual({ hour: 1, day: 6, month: 10 });
    });

    it("keeps midnight right across a daylight-saving change", () => {
        // US clocks go back on 2026-11-01; the day after starts at 05:00 UTC, not 04:00.
        expect(zonedDayStart(new Date("2026-11-01T12:00:00Z"), "America/New_York").toISOString()).toBe("2026-11-01T04:00:00.000Z");
        expect(zonedDayStart(new Date("2026-11-01T12:00:00Z"), "America/New_York", 1).toISOString()).toBe("2026-11-02T05:00:00.000Z");
    });

    it("falls back to UTC for a zone the runtime doesn't know", () => {
        expect(safeTimeZone("Mars/Olympus")).toBe("UTC");
        expect(safeTimeZone(null)).toBe("UTC");
        expect(safeTimeZone("Europe/Paris")).toBe("Europe/Paris");
    });
});

describe("isTimeZone", () => {
    it("accepts real IANA zones and rejects everything else", async () => {
        const { isTimeZone, timeZones, safeTimeZone } = await import("./time");
        expect(["UTC", "Europe/London", "Asia/Kolkata"].every(isTimeZone)).toBe(true);
        expect(["", " Europe/London", "Mars/Olympus", "London", null, 5].some(isTimeZone)).toBe(false);
        expect(timeZones()[0]).toBe("UTC");
        expect(timeZones()).toContain("Europe/London");
        // A bad stored value never throws: it falls back to UTC.
        expect(safeTimeZone("Mars/Olympus")).toBe("UTC");
    });
});

import { formatInZone, zoneLabel, zonedToUtc, zonedWall, zonedWallStatus } from "./time";

describe("zonedToUtc across daylight saving (America/New_York)", () => {
    const NY = "America/New_York";
    const at = (y: number, m: number, d: number, h: number, min = 0) => zonedToUtc({ y, m, d, h, min }, NY).toISOString();

    it("reads an ordinary winter and summer time", () => {
        expect(at(2026, 1, 15, 9)).toBe("2026-01-15T14:00:00.000Z");
        expect(at(2026, 7, 15, 9)).toBe("2026-07-15T13:00:00.000Z");
    });

    it("spring forward day (2026-03-08): before and after the jump", () => {
        expect(at(2026, 3, 8, 1, 59)).toBe("2026-03-08T06:59:00.000Z"); // still EST
        expect(at(2026, 3, 8, 3, 0)).toBe("2026-03-08T07:00:00.000Z"); // EDT
        expect(at(2026, 3, 8, 12)).toBe("2026-03-08T16:00:00.000Z");
    });

    it("a time that does not exist (2:30 AM on 2026-03-08) lands at 3:30 AM EDT", () => {
        expect(zonedWallStatus({ y: 2026, m: 3, d: 8, h: 2, min: 30 }, NY)).toBe("skipped");
        expect(at(2026, 3, 8, 2, 30)).toBe("2026-03-08T07:30:00.000Z");
        expect(zonedWall(new Date("2026-03-08T07:30:00Z"), NY)).toMatchObject({ h: 3, min: 30 });
    });

    it("fall back day (2026-11-01): the repeated 1:30 AM is the first one", () => {
        expect(zonedWallStatus({ y: 2026, m: 11, d: 1, h: 1, min: 30 }, NY)).toBe("repeated");
        expect(at(2026, 11, 1, 1, 30)).toBe("2026-11-01T05:30:00.000Z"); // EDT, not 06:30Z
        expect(at(2026, 11, 1, 0, 30)).toBe("2026-11-01T04:30:00.000Z");
        expect(at(2026, 11, 1, 2, 30)).toBe("2026-11-01T07:30:00.000Z"); // EST
        expect(zonedWallStatus({ y: 2026, m: 11, d: 1, h: 9, min: 0 }, NY)).toBe("ok");
    });

    it("round trips with zonedWall and works for UTC and India", () => {
        const w = { y: 2026, m: 6, d: 16, h: 23, min: 4 };
        expect(zonedWall(zonedToUtc(w, NY), NY)).toEqual(w);
        expect(zonedToUtc(w, "UTC").toISOString()).toBe("2026-06-16T23:04:00.000Z");
        expect(zonedToUtc({ y: 2026, m: 1, d: 1, h: 9, min: 0 }, "Asia/Kolkata").toISOString()).toBe("2026-01-01T03:30:00.000Z");
        // A bad zone falls back to UTC instead of throwing.
        expect(zonedToUtc(w, "Not/AZone").toISOString()).toBe("2026-06-16T23:04:00.000Z");
    });
});

describe("formatInZone", () => {
    const NY = "America/New_York";
    const t = new Date("2026-06-17T03:04:00Z"); // 11:04 PM on Jun 16 in New York, 8:34 AM Jun 17 in India

    it("formats in the zone, not the runtime's", () => {
        expect(formatInZone(t, NY, "date")).toBe("Jun 16");
        expect(formatInZone(t, "Asia/Kolkata", "date")).toBe("Jun 17");
        expect(formatInZone(t, NY, "dateTime")).toBe("Jun 16, 11:04 PM");
        expect(formatInZone(t, NY, "time")).toBe("11:04 PM");
        expect(formatInZone(t, NY, "dateYear")).toBe("Jun 16, 2026");
        expect(formatInZone(t, NY, "dateLong")).toBe("June 16, 2026");
        expect(formatInZone(t, NY, "monthDay")).toBe("Tuesday, June 16");
        expect(formatInZone(t.toISOString(), NY, "date")).toBe("Jun 16");
    });

    it("keeps wall times right on the daylight-saving days", () => {
        expect(formatInZone("2026-03-08T06:59:00Z", NY, "time")).toBe("1:59 AM");
        expect(formatInZone("2026-03-08T07:00:00Z", NY, "time")).toBe("3:00 AM");
        expect(formatInZone("2026-11-01T05:30:00Z", NY, "time")).toBe("1:30 AM");
        expect(formatInZone("2026-11-01T06:30:00Z", NY, "time")).toBe("1:30 AM");
        expect(formatInZone("2026-11-01T07:00:00Z", NY, "time")).toBe("2:00 AM");
    });

    it("says a relative time, then falls back to the date", () => {
        const now = new Date("2026-06-17T03:04:00Z");
        expect(formatInZone("2026-06-17T03:03:30Z", NY, "relative", { now })).toBe("just now");
        expect(formatInZone("2026-06-17T02:34:00Z", NY, "relative", { now })).toBe("30 min ago");
        expect(formatInZone("2026-06-17T00:04:00Z", NY, "relative", { now })).toBe("3 h ago");
        expect(formatInZone("2026-06-15T03:04:00Z", NY, "relative", { now })).toBe("2 days ago");
        expect(formatInZone("2026-05-01T03:04:00Z", NY, "relative", { now })).toBe("Apr 30");
    });

    it("returns empty text for a bad date and labels the zone", () => {
        expect(formatInZone("nope", NY, "date")).toBe("");
        expect(zoneLabel(new Date("2026-01-15T12:00:00Z"), NY)).toBe("America/New_York (EST)");
        expect(zoneLabel(new Date("2026-07-15T12:00:00Z"), NY)).toBe("America/New_York (EDT)");
        expect(zoneLabel(new Date(), "UTC")).toMatch(/^UTC/);
    });
});
