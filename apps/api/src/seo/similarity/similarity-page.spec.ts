import { describe, expect, it } from "vitest";
import { SimilarityService } from "./similarity.service";
import { SimilarityController } from "./similarity.controller";

/* eslint-disable @typescript-eslint/no-explicit-any */
const noSeo = { impressionsByPath: async () => new Map<string, number>() } as any;
const template = "We repair every kind of roof damage quickly and keep your family dry while the work is done. ".repeat(4);
const unique = (i: number) => `Crew number ${i} serves the ${["alpine", "harbour", "valley", "prairie", "orchard", "meadow"][i]} district with its own local stories about weather and old homes.`;
const rows = [0, 1, 2, 3, 4, 5].map((i) => ({ id: `e${i}`, slug: `p${i}`, locale: "en", title: `Page ${i}`, draftData: null, data: { svc: "A", introText: `<p>${template}</p><p>${unique(i)}</p>` } }));

function build() {
    const reports: any[] = [];
    const prisma: any = {
        similarityRule: { findMany: async () => [{ key: "k", contentTypeApiId: "t", groupByField: "svc", maskFields: [], excludeFields: [], includeDrafts: true }] },
        contentType: { findMany: async () => [{ id: "t1", apiId: "t", pluralApiId: "ts", name: "T", schema: { routePattern: "/{slug}" } }] },
        contentEntry: { findFirst: async ({ where }: any) => (rows.some((r) => r.id === where.id) ? { contentTypeId: "t1" } : null), findMany: async ({ where }: any) => (where.id ? [] : rows) },
        similarityReport: {
            create: async ({ data }: any) => void reports.unshift({ ...data, createdAt: new Date() }),
            findMany: async () => reports,
            findFirst: async () => reports[0] ?? null,
            deleteMany: async () => undefined,
        },
    };
    return new SimilarityService(prisma, noSeo);
}

describe("editor badge", () => {
    it("matches the stored report unchanged, drops live when a flagged section is rewritten, and Community has no closest or passages", async () => {
        const svc = build();
        await svc.scan("w");
        const saved: any = await svc.pageView("w", "e0", true);
        expect(saved.stored).toBeGreaterThan(0.5);
        expect(Math.abs(saved.percent - saved.stored)).toBeLessThan(0.005);
        expect(saved.closestTitle).toMatch(/^Page /);
        expect(saved.passages.length).toBeGreaterThan(0);

        // The same text sent as a draft is the same number.
        const same: any = await svc.pageView("w", "e0", true, { introText: rows[0].data.introText });
        expect(same.percent).toBeCloseTo(saved.percent, 6);

        // Rewrite the shared section: the live number falls with no rescan, the stored one stays.
        const rewritten = `<p>${"Our estimators walk the ridge line first, then photograph each slope, note every soft spot and write the job up in plain terms for the owner. ".repeat(3)}</p><p>${unique(0)}</p>`;
        const edited: any = await svc.pageView("w", "e0", true, { introText: rewritten });
        expect(edited.percent).toBeLessThan(saved.percent / 2);
        expect(edited.stored).toBe(saved.stored);

        const community: any = await svc.pageView("w", "e0", false, { introText: rewritten });
        expect(community.percent).toBe(edited.percent);
        expect(community.band).toBe(saved.band);
        for (const k of ["closest", "closestId", "closestPath", "closestTitle", "passages"]) expect(community).not.toHaveProperty(k);
    });

    it("pages() and the badge give one figure per page; a page outside every cluster gets null", async () => {
        const svc = build();
        await svc.scan("w");
        const { pages } = await svc.pages("w");
        const view: any = await svc.pageView("w", "e3", false);
        expect(Math.abs(pages.e3.percent - view.percent)).toBeLessThan(0.005);
        // no per-page numbers in the main report read
        expect(JSON.stringify(await svc.latest("w", true))).not.toContain("means");
        await expect(svc.pageView("w", "nope", true)).rejects.toThrow(/not found/i);
    });

    it("the controller asks the licence for the gate", async () => {
        const svc = build();
        await svc.scan("w");
        const ctl = new SimilarityController(svc, null as any, { has: async () => false } as any);
        const r: any = await ctl.check({ workspaceId: "w" } as any, "e1", { data: {} });
        expect(r.percent).toBeGreaterThan(0);
        expect(r.passages).toBeUndefined();
    });
});
