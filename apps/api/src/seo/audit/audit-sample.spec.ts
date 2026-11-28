import { describe, expect, it } from "vitest";
import { ESCALATE_ROUNDS, SAMPLE_SIZE, pickSample, type Cand, type PlanRow, type Sampled } from "./audit-plan";
import { splitByFacts, verifyType } from "./audit-sample";

const T0 = new Date("2026-01-01");
const cand = (i: number, group = "g0", facts: Record<string, string> = {}): Cand => ({ id: `p${String(i).padStart(4, "0")}`, path: `/p${i}`, typeId: "t", changedAt: T0, publishedAt: null, group, facts });
const live = (ld: string[] = ["Service"]) => ({ status: 200, title: "T", description: "D", canonical: "https://x/p", noindex: false, ldTypes: ld });
const sampled = (ld?: string[]): Sampled => ({ live: live(ld), entryTitle: "x", entryDescription: "y" });
const rows = new Map<string, PlanRow>();

describe("pickSample", () => {
    it("takes 20, at least 2 from each group when they fit, the rest from the stalest and the most seen", () => {
        const list = Array.from({ length: 200 }, (_, i) => cand(i, `g${i % 5}`));
        const imp = new Map([["/p150", 900], ["/p151", 800]]);
        const got = pickSample(list, rows, imp);
        expect(got).toHaveLength(SAMPLE_SIZE);
        for (let g = 0; g < 5; g++) expect(got.filter((p) => p.group === `g${g}`).length).toBeGreaterThanOrEqual(2);
        expect(got.map((p) => p.id)).toContain("p0150");
        expect(got.map((p) => p.id)).toContain("p0151");
        expect(new Set(got.map((p) => p.id)).size).toBe(SAMPLE_SIZE);
    });
    it("covers as many groups as it can when there are more than 10", () => {
        const got = pickSample(Array.from({ length: 100 }, (_, i) => cand(i, `g${i % 25}`)), rows, new Map());
        expect(new Set(got.map((p) => p.group)).size).toBe(20);
    });
});

describe("splitByFacts and verifyType", () => {
    it("one part while the fetched pages agree; split on the CMS fact that explains a disagreement", () => {
        const members = Array.from({ length: 60 }, (_, i) => cand(i, "g", { hasFaqs: i % 2 ? "yes" : "no" }));
        const fetched = new Map<string, Sampled>(members.slice(0, 20).map((m, i) => [m.id, sampled(i % 2 ? ["Service", "FAQPage"] : ["Service"])]));
        const parts = splitByFacts(members, fetched);
        expect(parts).toHaveLength(2);
        expect(parts.map((p) => p.length)).toEqual([30, 30]);
        expect(splitByFacts(members, new Map(members.slice(0, 20).map((m) => [m.id, sampled()])))).toHaveLength(1);
    });

    it("an agreeing sample needs no more requests", async () => {
        const members = Array.from({ length: 100 }, (_, i) => cand(i));
        const fetched = new Map(pickSample(members, rows, new Map()).map((m) => [m.id, sampled()] as const));
        let asked = 0;
        const r = await verifyType({ members, fetched, rows, impressions: new Map(), fetchMore: async (p) => { asked += p.length; return p.length; } });
        expect(asked).toBe(0);
        expect(r.agreed).toHaveLength(1);
        expect(r.mixed).toEqual([]);
    });

    it("a hidden split is found by fetching 20 more in the disagreeing part, then agrees", async () => {
        // FAQ pages carry FAQPage; the first sample happens to hold both kinds.
        const members = Array.from({ length: 100 }, (_, i) => cand(i, "g", { hasFaqs: i < 40 ? "yes" : "no" }));
        const truth = (m: Cand) => sampled(m.facts!.hasFaqs === "yes" ? ["Service", "FAQPage"] : ["Service"]);
        const fetched = new Map(members.filter((m) => ["p0000", "p0001", "p0050", "p0051"].includes(m.id)).map((m) => [m.id, truth(m)] as const));
        let asked = 0;
        const r = await verifyType({ members, fetched, rows, impressions: new Map(), fetchMore: async (p) => { asked += p.length; for (const m of p) fetched.set(m.id, truth(m)); return p.length; } });
        expect(r.agreed).toHaveLength(2);
        expect(r.mixed).toEqual([]);
        expect(asked).toBeLessThanOrEqual(2 * SAMPLE_SIZE * ESCALATE_ROUNDS);
    });

    it("stops after 3 rounds and leaves the unverified pages of an unresolved part as mixed", async () => {
        const members = Array.from({ length: 400 }, (_, i) => cand(i));
        // No CMS fact explains it: every other page differs.
        const truth = (m: Cand) => sampled(Number(m.id.slice(1)) % 2 ? ["A"] : ["B"]);
        const fetched = new Map(members.slice(0, 20).map((m) => [m.id, truth(m)] as const));
        let rounds = 0;
        const r = await verifyType({ members, fetched, rows, impressions: new Map(), fetchMore: async (p) => { rounds++; for (const m of p) fetched.set(m.id, truth(m)); return p.length; } });
        expect(rounds).toBe(ESCALATE_ROUNDS);
        expect(r.agreed).toEqual([]);
        expect(r.mixed).toHaveLength(400 - 20 - 3 * 20);
    });

    it("stops when the budget is spent (fetchMore returns 0)", async () => {
        const members = Array.from({ length: 100 }, (_, i) => cand(i));
        const fetched = new Map(members.slice(0, 20).map((m, i) => [m.id, sampled(i % 2 ? ["A"] : ["B"])] as const));
        const r = await verifyType({ members, fetched, rows, impressions: new Map(), fetchMore: async () => 0 });
        expect(r.mixed).toHaveLength(80);
    });
});
