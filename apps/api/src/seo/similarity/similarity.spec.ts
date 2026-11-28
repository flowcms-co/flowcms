import { describe, expect, it } from "vitest";
import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FeatureGuard } from "../../license/feature.guard";
import { SimilarityController } from "./similarity.controller";
import { KEEP_REPORTS, SimilarityService } from "./similarity.service";
import { buildClusters, maskTermsOf, suggestRules, type EntryRow, type RefRow, type RuleLike } from "./similarity-input";

/* eslint-disable @typescript-eslint/no-explicit-any */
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
        const svc = new SimilarityService(prisma as any);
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
        for (const m of ["scan", "latest", "rules"]) expect(await guard(false).canActivate(ctx(m))).toBe(true);
    });
});
