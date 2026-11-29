/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { SeoService } from "./seo.service";
import { buildOverview, type Snap } from "../analytics/analytics-math";
import { pctChange } from "./seo-math";

const day = (n: number) => new Date(Date.UTC(2026, 8, n));
const snap = (source: string, metric: string, n: number, value: number): Snap => ({ source, metric, dimension: null, dimensionValue: null, value, date: day(n) });

/** SeoService over fixed snapshot rows; only the daily totals are read for the KPI numbers. */
function summaryOf(rows: Snap[], days: number) {
    const prisma = { metricSnapshot: { findMany: async ({ where }: any) => (where.dimension === null ? rows.filter((r) => r.source === where.source && r.metric === where.metric) : []) } };
    const seo = new SeoService(prisma as any, null as any, null as any, null as any, null as any, null as any);
    (seo as any).cannibalization = async () => ({ groups: [] });
    (seo as any).gscDimension = async () => new Map();
    return seo.summary("w", days) as Promise<any>;
}

describe("the SEO dashboard and the Overview read the same window and totals", () => {
    // Search Console ends on day 20 and has gaps (no rows on days 6, 7, 15); GA4 runs to day 23.
    // Days 1-5 (before the previous window of 7 days ends) hold a position but 0 impressions.
    const rows: Snap[] = [];
    for (let d = 1; d <= 20; d++) {
        if ([6, 7, 15].includes(d)) continue;
        const prevZero = d <= 5;
        rows.push(snap("gsc", "impressions", d, prevZero ? 0 : 10 + d), snap("gsc", "clicks", d, prevZero ? 0 : 1), snap("gsc", "position", d, prevZero ? 2 : 4 + (d % 3)), snap("gsc", "ctr", d, 0));
    }
    for (let d = 4; d <= 23; d++) rows.push(snap("ga4", "sessions", d, 5), snap("ga4", "bounceRate", d, 0.5));

    it("gives the same values and deltas as /analytics/overview, gaps included", async () => {
        const ov = buildOverview(rows, 7)!;
        const k = (await summaryOf(rows, 7)).kpis;
        expect(k.clicks.value).toBe(Math.round(ov.totals.clicks));
        expect(k.impressions.value).toBe(Math.round(ov.totals.impressions));
        expect(k.ctr.value).toBeCloseTo(ov.totals.ctr, 1);
        expect(k.position.value).toBeCloseTo(ov.totals.position, 1);
        expect(k.sessions.value).toBe(ov.totals.sessions);
        expect(k.clicks.delta).toBe(pctChange(ov.totals.clicks, ov.previous!.clicks));
        expect(k.impressions.delta).toBe(pctChange(ov.totals.impressions, ov.previous!.impressions));
        expect(k.position.delta).toBe(pctChange(ov.totals.position, ov.previous!.position));
        expect(k.sessions.delta).toBe(pctChange(ov.totals.sessions, ov.previous!.sessions));
    });

    it("compares no position or CTR when the earlier window has positions but no impressions (no 2.5 from a plain mean)", async () => {
        // Window is days 14-20, the earlier one days 7-13: keep its positions, drop its impressions and clicks.
        const only = rows.filter((r) => !(r.source === "gsc" && r.date.getUTCDate() >= 7 && r.date.getUTCDate() <= 13 && r.metric !== "position"));
        expect(only.some((r) => r.metric === "position" && r.date.getUTCDate() === 10)).toBe(true);
        const k = (await summaryOf(only, 7)).kpis;
        expect(k.position.delta).toBeNull();
        expect(k.ctr.delta).toBeNull();
    });

    it("sets no deltas when there is no earlier window at all", async () => {
        const recent = rows.filter((r) => r.date.getUTCDate() > 13);
        const k = (await summaryOf(recent, 7)).kpis;
        expect(k.clicks.delta).toBeNull();
        expect(k.position.delta).toBeNull();
    });
});
