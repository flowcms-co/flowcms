import { describe, expect, it } from "vitest";
import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FeatureGuard } from "../../license/feature.guard";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { SimilarityController, RuleDto } from "./similarity.controller";
import { KEEP_REPORTS, SimilarityService, impressionsOf, isNoindex, rankClusters } from "./similarity.service";
import { buildClusters, maskTermsOf, suggestRules, type EntryRow, type RefRow, type RuleLike } from "./similarity-input";

/* eslint-disable @typescript-eslint/no-explicit-any */
const noSeo = { impressionsByPath: async () => new Map<string, number>() } as any;
// Synthetic: one service hub, two cities, pages at /{service.slug}/{city.slug}.
const refs = new Map<string, RefRow>([
    ["svc1", { id: "svc1", title: "Roof Repair {City:Near You}", data: { slug: "roof-repair" } }],
    ["cityA", { id: "cityA", title: "Alderton", data: { cityName: "Alderton", state: "Northland", stateCode: "NL", climate: "Mild winters and long, wet springs with some snow", slug: "alderton-nl" } }],
    ["cityB", { id: "cityB", title: "Brookvale", data: { cityName: "Brookvale", state: "Northland", stateCode: "NL", climate: "Dry", slug: "brookvale-nl" } }],
]);
const page = (id: string, city: string, intro: string, extra: Record<string, unknown> = {}): EntryRow => ({
    id, path: `/roof-repair/${city}`, data: { service: "svc1", city: city === "alderton" ? "cityA" : "cityB", title: `Roof Repair in ${city}, NL`, introText: intro, nearbyAreas: "Elmford, Fenwick, Gale Park", ...extra },
});
const TYPE = { id: "t1", apiId: "cityroofs", name: "City roofs", schema: { routePattern: "/{service.slug}/{city.slug}", fields: [{ name: "service", type: "Reference" }, { name: "city", type: "Reference" }] } };

describe("auto-suggested rule", () => {
    it("groups by the first reference and masks the second's short fields plus comma lists", () => {
        const es = [page("a", "alderton", "<p>x</p>"), page("b", "brookvale", "<p>y</p>")];
        const [r] = suggestRules([TYPE], new Map([["t1", es]]), refs);
        expect(r.groupByField).toBe("service");
        expect(r.hubField).toBe("service");
        // climate is long on one city, slug is skipped
        expect(r.maskFields.sort()).toEqual(["city.cityName", "city.state", "city.stateCode", "nearbyAreas"].sort());
    });

    it("falls back to the first path segment when the pattern has no references", () => {
        const t = { id: "t2", apiId: "posts", name: "Posts", schema: { fields: [] } };
        const es: EntryRow[] = [1, 2].map((i) => ({ id: `p${i}`, path: `/posts/p${i}`, data: {} }));
        expect(suggestRules([t], new Map([["t2", es]]), refs)).toEqual([expect.objectContaining({ key: "posts", groupByField: "" })]);
    });
});

describe("buildClusters", () => {
    const rule: RuleLike = { key: "r", contentTypeApiId: "cityroofs", groupByField: "service", hubField: "service", maskFields: ["city.cityName", "city.state", "city.stateCode", "nearbyAreas"], excludeFields: ["footerNote"], includeDrafts: true };

    it("masks through a reference path and splits plain comma lists", () => {
        expect(maskTermsOf(page("a", "alderton", "").data, rule.maskFields, refs)).toEqual(["Alderton", "Northland", "NL", "Elmford", "Fenwick", "Gale Park"]);
    });

    it("reads the draft over the live copy, drops excluded fields, labels from the hub", () => {
        const live = page("a", "alderton", "<p>live words</p>", { footerNote: "<p>shared footer</p>" });
        const withDraft: EntryRow = { ...live, draftData: { ...live.data, introText: "<p>draft words</p>" } };
        const [c] = buildClusters([withDraft, page("b", "brookvale", "<p>other</p>")], refs, rule);
        expect(c.label).toBe("Roof Repair");
        expect(c.hubId).toBe("svc1");
        expect(c.pages[0].text).toContain("draft words");
        expect(c.pages[0].text).not.toContain("shared footer");
        const [live2] = buildClusters([withDraft, page("b", "brookvale", "<p>other</p>")], refs, { ...rule, includeDrafts: false });
        expect(live2.pages[0].text).toContain("live words");
    });

    it("skips one-page clusters", () => {
        expect(buildClusters([page("a", "alderton", "<p>x</p>")], refs, rule)).toEqual([]);
    });
});

describe("reports and licence", () => {
    it("keeps the last 12 reports per rule", async () => {
        const rows: { id: string; createdAt: number }[] = [];
        let n = 0;
        const prisma = {
            similarityReport: {
                create: async () => void rows.push({ id: `r${n}`, createdAt: n++ }),
                findMany: async ({ skip }: any) => [...rows].sort((a, b) => b.createdAt - a.createdAt).slice(skip),
                deleteMany: async ({ where }: any) => void rows.splice(0, rows.length, ...rows.filter((r) => !where.id.in.includes(r.id))),
            },
        };
        const svc = new SimilarityService(prisma as any, noSeo);
        for (let i = 0; i < 15; i++) await svc.store("w", "k", {});
        expect(rows.length).toBe(KEEP_REPORTS);
        expect(rows.map((r) => r.createdAt)).toEqual(Array.from({ length: 12 }, (_, i) => i + 3));
    });

    it("PUT and DELETE of a rule need similarity_meter; scan and read do not", async () => {
        const guard = (has: boolean) => new FeatureGuard(new Reflector(), { has: async () => has } as any);
        const ctx = (m: string) => ({ getHandler: () => (SimilarityController.prototype as any)[m], getClass: () => SimilarityController }) as any;
        await expect(guard(false).canActivate(ctx("put"))).rejects.toThrow(ForbiddenException);
        await expect(guard(false).canActivate(ctx("put"))).rejects.toThrow(/similarity_meter/);
        await expect(guard(false).canActivate(ctx("remove"))).rejects.toThrow(ForbiddenException);
        expect(await guard(true).canActivate(ctx("put"))).toBe(true);
        await expect(guard(false).canActivate(ctx("history"))).rejects.toThrow(/similarity_meter/);
        expect(await guard(true).canActivate(ctx("history"))).toBe(true);
        for (const m of ["scan", "latest", "rules"]) expect(await guard(false).canActivate(ctx(m))).toBe(true);
    });
});

describe("rule input", () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const body = (bands?: unknown) => ({ contentTypeApiId: "t", maskFields: [], excludeFields: [], ...(bands ? { bands } : {}) });
    const parse = (b: unknown) => pipe.transform(b, { type: "body", metatype: RuleDto });
    const put = (key: string, bands?: unknown) => {
        const ctl = new SimilarityController({ upsertRule: async (_w: string, _k: string, d: any) => d } as any, null as any, null as any);
        return (async () => ctl.put({ workspaceId: "w" } as any, key, (await parse(body(bands))) as RuleDto))();
    };

    it("rejects out-of-range values, unknown keys and strings", async () => {
        await expect(parse(body({ greenMean: 1.5 }))).rejects.toThrow(BadRequestException);
        await expect(parse(body({ greenWords: 10.5 }))).rejects.toThrow(BadRequestException);
        await expect(parse(body({ greenMean: "0.2" }))).rejects.toThrow(BadRequestException);
        await expect(parse(body({ nope: 1 }))).rejects.toThrow(BadRequestException);
    });

    it("rejects inverted green and red, also against the defaults", async () => {
        await expect(put("k", { greenMean: 0.6, redMean: 0.4 })).rejects.toThrow(/green overlap/);
        await expect(put("k", { redMean: 0.2 })).rejects.toThrow(/green overlap/); // default green is 0.30
        await expect(put("k", { redWords: 200 })).rejects.toThrow(/unique-words/); // default green is 150
    });

    it("rejects a bad key", async () => {
        for (const k of ["", "Bad Key", "a/b", "x".repeat(65)]) await expect(put(k)).rejects.toThrow(BadRequestException);
        await expect(put("city-pages-2")).resolves.toBeTruthy();
    });

    it("accepts partial bands and the scan fills the rest from the defaults", async () => {
        await expect(put("k", { greenMean: 0.25 })).resolves.toMatchObject({ bands: { greenMean: 0.25 } });
        let seen: any;
        const rule = { key: "k", contentTypeApiId: "t", groupByField: "", maskFields: [], excludeFields: [], includeDrafts: true, bands: { greenMean: 0.25 } };
        const prisma: any = {
            similarityRule: { findMany: async () => [rule] },
            contentType: { findMany: async () => [{ id: "t1", apiId: "t", pluralApiId: "ts", name: "T", schema: {} }] },
            contentEntry: { findMany: async () => [1, 2].map((i) => ({ id: `e${i}`, slug: `s${i}`, locale: "en", title: "t", draftData: null, data: { introText: `<p>${"same words in every page of this cluster ".repeat(30)}</p>` } })) },
            similarityReport: { create: async ({ data }: any) => void (seen = data.result), findMany: async () => [], deleteMany: async () => undefined },
        };
        await new SimilarityService(prisma, noSeo).scan("w");
        const c = seen.clusters[0];
        expect(c.meanPairwise).toBe(1);
        expect(c.band).toBe("red"); // 100% overlap is over the default red limit (0.5), not undefined-amber
    });
});

describe("priority, stripping and history", () => {
    const rule = { key: "k", contentTypeApiId: "t", groupByField: "svc", maskFields: [], excludeFields: [], includeDrafts: true };
    const same = `<p>${"same words in every page of this cluster ".repeat(30)}</p>`;
    const entry = (id: string, svc: string, extra: Record<string, unknown> = {}) => ({ id, slug: id, locale: "en", title: id, draftData: null, data: { svc, introText: same, ...extra } });
    const scan = async (entries: any[], imp: [string, number][]) => {
        let seen: any;
        const prisma: any = {
            similarityRule: { findMany: async () => [rule] },
            contentType: { findMany: async () => [{ id: "t1", apiId: "t", pluralApiId: "ts", name: "T", schema: { routePattern: "/{slug}" } }] },
            contentEntry: { findMany: async ({ where }: any) => (where.id ? [] : entries) },
            similarityReport: { create: async ({ data }: any) => void (seen = data.result), findMany: async () => [], deleteMany: async () => undefined },
        };
        await new SimilarityService(prisma, { impressionsByPath: async () => new Map(imp) } as any).scan("w");
        return seen.clusters as any[];
    };

    it("ranks by impressions when Search Console has data, trailing slash or not", async () => {
        const cs = await scan([entry("a1", "A"), entry("a2", "A"), entry("b1", "B"), entry("b2", "B")], [["/a1", 10], ["/a2/", 5], ["/b1", 400]]);
        expect(cs.map((c) => c.key)).toEqual(["B", "A"]);
        expect(cs[1]).toMatchObject({ value: 15, valueSource: "impressions" });
        expect(cs[0].priority).toBeCloseTo(cs[0].meanPairwise * 400);
    });

    it("falls back to the page count with no Search Console data", async () => {
        const cs = await scan([entry("a1", "A"), entry("a2", "A"), entry("a3", "A"), entry("b1", "B"), entry("b2", "B")], []);
        expect(cs.map((c) => [c.key, c.value, c.valueSource])).toEqual([["A", 3, "pages"], ["B", 2, "pages"]]);
    });

    it("puts a cluster whose pages are all noindex last, whatever its priority", async () => {
        const cs = await scan([entry("a1", "A", { allowIndexing: false }), entry("a2", "A", { allowIndexing: false }), entry("b1", "B"), entry("b2", "B")], [["/a1", 9000], ["/b1", 1]]);
        expect(cs.map((c) => [c.key, c.allNoindex])).toEqual([["B", false], ["A", true]]);
        expect(isNoindex({ robots: "noindex, follow" })).toBe(true);
        expect(rankClusters([{ priority: 5, allNoindex: true }, { priority: 1, allNoindex: false }])[0].priority).toBe(1);
        expect(impressionsOf(new Map([["/x", 3]]), "/x/")).toBe(3);
    });

    it("strips worst pages and passages for a workspace without the feature", async () => {
        const result = { clusters: [{ key: "A", meanPairwise: 0.4, worst: [{ id: "p" }], topPassages: [{ text: "t", count: 2 }] }] };
        const reports = [{ ruleKey: "k", createdAt: new Date(0), result }, { ruleKey: "gone", createdAt: new Date(0), result }];
        const prisma: any = {
            similarityRule: { findMany: async () => [{ key: "k" }] },
            similarityReport: { findMany: async ({ where }: any) => reports.filter((r) => where.ruleKey.in.includes(r.ruleKey)) },
        };
        const svc = new SimilarityService(prisma, noSeo);
        // a deleted rule's report stays out
        expect((await svc.latest("w", true)).reports.map((r: any) => r.ruleKey)).toEqual(["k"]);
        const community = (await svc.latest("w", false)).reports[0].result as any;
        expect(community.clusters[0]).toEqual({ key: "A", meanPairwise: 0.4 });
        expect(((await svc.latest("w", true)).reports[0].result as any).clusters[0].worst).toHaveLength(1);
        // the controller asks the licence
        const ctl = new SimilarityController(svc, null as any, { has: async (f: string) => f !== "similarity_meter" } as any);
        expect(((await ctl.latest({ workspaceId: "w" } as any)).reports[0].result as any).clusters[0].topPassages).toBeUndefined();
    });

    it("history returns the headline numbers of the last reports, oldest first", async () => {
        const rows = [2, 1, 0].map((i) => ({ createdAt: new Date(i), result: { clusters: [{ key: "A", label: "A", meanPairwise: i / 10, uniqueWords8: 100 + i, band: "amber", worst: [1] }] } }));
        const prisma: any = { similarityReport: { findMany: async ({ take }: any) => (take === KEEP_REPORTS ? rows : []) } };
        const { reports } = await new SimilarityService(prisma, noSeo).history("w", "k");
        expect(reports.map((r) => r.clusters[0].meanPairwise)).toEqual([0, 0.1, 0.2]);
        expect(reports[0].clusters[0]).toEqual({ key: "A", label: "A", meanPairwise: 0, uniqueWords8: 100, band: "amber" });
        const ctl = new SimilarityController({} as any, null as any, null as any);
        expect(() => ctl.history({ workspaceId: "w" } as any, undefined)).toThrow(/rule/);
    });
});
