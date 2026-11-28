import { describe, expect, it } from "vitest";
import { agoLabel, limitingRows, readinessRows, sampleLine } from "./aeoView";

describe("AI Readiness with no data", () => {
    it("shows no number for any bar, and no invented sample line", () => {
        for (const r of [null, undefined, {} as never]) expect(readinessRows(r).map((x) => x.value)).toEqual([null, null, null, null]);
        expect(sampleLine(null)).toBeNull();
        expect(agoLabel(undefined)).toBe("not yet run");
    });
    it("passes measured shares through, including a real zero", () => {
        const s = (value: number | null) => ({ value, n: 0, of: 4 });
        const r = { fetched: 6, counted: 4, sitemapUrls: 120, schema: s(100), faq: s(0), entity: s(null), internal: s(25) };
        expect(readinessRows(r).map((x) => x.value)).toEqual([100, 0, null, 25]);
        expect(sampleLine(r)).toBe("4 of 6 pages sampled (of 120 in sitemap)");
    });
    it("labels the crawl age from its time", () => {
        const now = Date.parse("2026-11-28T12:00:00Z");
        expect(agoLabel("2026-11-28T09:00:00Z", now)).toBe("3 hours ago");
    });
});

describe("What's Limiting", () => {
    it("has no fallback counts: not loaded is null, a clean scan is zeros", () => {
        expect(limitingRows(null)).toBeNull();
        expect(limitingRows([])!.map((r) => r.count)).toEqual([0, 0, 0]);
    });
    it("counts pages, not groups", () => {
        const rows = limitingRows([
            { key: "SCHEMA_FAQ_MISSING", count: 9 },
            { key: "H1_MISSING", count: 2, pages: [{ url: "/a" }, { url: "/b" }] },
            { key: "HEADING_SKIP", count: 2, pages: [{ url: "/b" }, { url: "/c" }] },
        ])!;
        expect(rows.map((r) => r.count)).toEqual([9, 0, 3]);
    });
});
