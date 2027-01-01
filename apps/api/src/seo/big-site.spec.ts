import { describe, expect, it } from "vitest";
import { SITE_CAP, SitePagesService, shares } from "./site-pages.service";
import { SeoService } from "./seo.service";
import { SeoAuditService } from "./audit/seo-audit.service";
import { CLUSTER_CAP, SimilarityService } from "./similarity/similarity.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
const noSeo = { impressionsByPath: async () => new Map<string, number>() } as any;

describe("a site over the cap", () => {
    it("takes small page types whole and splits the rest", () => {
        const got = shares([{ key: "big", size: 500_000 }, { key: "hubs", size: 140 }, { key: "blog", size: 40_000 }], SITE_CAP);
        expect(got.get("hubs")).toBe(140);
        expect((got.get("big") ?? 0) + (got.get("blog") ?? 0) + 140).toBe(SITE_CAP);
    });

    it("reads the newest pages, says how many there are, and leaves data out when lean", async () => {
        const types = [{ id: "t1", apiId: "post", pluralApiId: "posts", name: "Post", kind: "COLLECTION", schema: { pageType: "blog", routePattern: "/{slug}" }, updatedAt: new Date(0) }];
        const asked: any[] = [];
        const prisma: any = {
            contentType: { findMany: async ({ where }: any) => (where.kind === "COMPONENT" ? [] : types) },
            contentEntry: {
                count: async () => SITE_CAP + 5,
                groupBy: async () => [{ contentTypeId: "t1", _count: { _all: SITE_CAP + 5 } }],
                findMany: async (q: any) => {
                    asked.push(q);
                    if (q.take === SITE_CAP) return [{ id: "b" }, { id: "a" }];
                    return (q.where.id?.in ?? []).map((id: string) => ({ id, slug: id, locale: "en", title: id, contentTypeId: "t1", status: "PUBLISHED", publishedAt: new Date(0), updatedAt: new Date(0), data: { body: "x" } }));
                },
            },
        };
        const pages = await new SitePagesService(prisma).pages("w", undefined, false, true);
        expect(pages.map((p) => [p.path, p.data])).toEqual([["/a", {}], ["/b", {}]]);
        expect(pages.total).toBe(SITE_CAP + 5);
        expect(asked[0].orderBy).toEqual([{ publishedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }]);
    });

    it("names no orphans from a partial link scan", async () => {
        const pages: any = Object.assign([{ id: "a", path: "/a", title: "Alpha page", data: {} }, { id: "b", path: "/b", title: "Beta page", data: {} }], { total: 900 });
        const cache = { wrap: async (_k: string, _t: number, f: () => unknown) => f(), get: async () => null };
        const sitePages = { pages: async () => pages, siteUrl: async () => null };
        const seo = new SeoService({ metricSnapshot: { findMany: async () => [] } } as any, null as any, null as any, null as any, cache as any, sitePages as any);
        const r = await seo.internalLinks("w", false, true);
        expect(r).toMatchObject({ orphans: [], pages: 2, total: 900, unchecked: 900 });
    });

    it("reads only the selected pages' audit rows, worst first", async () => {
        const row = (target: string, severity: number) => ({ target, entryId: null, url: `/${target}`, severity, l1Findings: [], live: null });
        const ledger = [row("outside-worse", 3), row("clean", 0), row("bad", 2)];
        const prisma: any = { pageAudit: { findMany: async ({ where }: any) => ledger.filter((r) => !where.target || where.target.in.includes(r.target)) } };
        const audit = new SeoAuditService(prisma, null as any, null as any, null as any, null as any, null as any, null as any, null as any);
        expect((await audit.list("w", undefined, ["clean", "bad"])).map((r) => r.url)).toEqual(["/bad", "/clean"]);
    });

    it("keeps audit rows of pages outside the cap, and drops those of pages that are gone", async () => {
        const deleted: string[] = [];
        const prisma: any = {
            pageAudit: {
                findMany: async () => [{ target: "kept-outside-cap" }, { target: "unpublished" }],
                deleteMany: async ({ where }: any) => void deleted.push(...where.target.in),
            },
            contentEntry: { findMany: async () => [{ id: "kept-outside-cap" }] },
        };
        const audit = new SeoAuditService(prisma, null as any, null as any, { pageTypes: async () => [{ id: "t1" }] } as any, null as any, null as any, null as any, null as any);
        await (audit as any).pruneLedger("w");
        expect(deleted).toEqual(["unpublished"]);
    });
});

describe("similarity on a big type", () => {
    const shared = "We repair every kind of roof damage quickly and keep your family dry while the work is done. ".repeat(4);
    const rows = Array.from({ length: 260 }, (_, i) => ({ id: `e${String(i).padStart(3, "0")}`, slug: `p${i}`, locale: "en", title: `Page ${i}`, draftData: null, data: { svc: "A", introText: `<p>${shared}</p><p>Crew ${i} has its own story ${i} about district ${i} and the homes ${i} it looks after.</p>` } }));
    const build = (size: number) => {
        const reports: any[] = [];
        const prisma: any = {
            similarityRule: { findMany: async () => [{ key: "k", contentTypeApiId: "t", groupByField: "svc", maskFields: [], excludeFields: [], includeDrafts: true }] },
            contentType: { findMany: async () => [{ id: "t1", apiId: "t", pluralApiId: "ts", name: "T", schema: { routePattern: "/{slug}", fields: [{ name: "svc", type: "Reference" }] } }] },
            contentEntry: {
                count: async () => size,
                findFirst: async () => ({ contentTypeId: "t1" }),
                findMany: async ({ where, take }: any) => rows.filter((r) => (where.id?.in ? where.id.in.includes(r.id) : !where.id?.gt || r.id > where.id.gt)).slice(0, take),
            },
            entryRelation: {
                count: async () => 12_000,
                groupBy: async () => [{ toId: "A", _count: { _all: 12_000 } }],
                findMany: async ({ where, take }: any) => rows.filter((r) => !where.fromId?.gt || r.id > where.fromId.gt).slice(0, take).map((r) => ({ fromId: r.id })),
            },
            similarityReport: { create: async ({ data }: any) => void reports.unshift({ ...data, createdAt: new Date() }), findMany: async () => [], findFirst: async () => null, deleteMany: async () => undefined },
        };
        return { svc: new SimilarityService(prisma, noSeo), reports };
    };

    it("gives the badge the same figure as a full load, with the whole cluster's size", async () => {
        const small: any = await build(260).svc.pageView("w", "e000", true);
        const big: any = await build(SITE_CAP + 1).svc.pageView("w", "e000", true);
        expect(big.percent).toBeCloseTo(small.percent, 12);
        expect([big.closestId, big.siblings, big.sampled]).toEqual([small.closestId, small.siblings, true]);
        expect(big.pages).toBe(12_000);
    });

    it("scans part of a huge cluster and says how much", async () => {
        const { svc, reports } = build(SITE_CAP + 1);
        const r = await svc.scan("w");
        const result = reports[0].result;
        expect(result.pages).toBe(SITE_CAP + 1);
        expect(result.checked).toBe(260);
        expect(result.clusters[0]).toMatchObject({ total: 12_000, checked: 260 });
        expect(result.checked).toBeLessThanOrEqual(CLUSTER_CAP);
        expect(r.summary).toContain(`checked 260 of ${SITE_CAP + 1} pages`);
    });
});
