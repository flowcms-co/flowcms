import { describe, expect, it } from "vitest";
import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FeatureGuard } from "../license/feature.guard";
import { SeoController } from "./seo.controller";
import { SimilarityController } from "./similarity/similarity.controller";
import { SeoService } from "./seo.service";
import { parseLinkSettings } from "./link-settings";
import { findLinkOpportunities } from "./link-opportunities";
import { SITE } from "./link-fixture";

/* eslint-disable @typescript-eslint/no-explicit-any */
const guard = (has: boolean) => new FeatureGuard(new Reflector(), { has: async () => has } as any);
const ctx = (cls: any, m: string) => ({ getHandler: () => cls.prototype[m], getClass: () => cls }) as any;

describe("Community licence", () => {
    it("blocks link targets, bulk apply, link settings save and meter history", async () => {
        for (const [cls, m] of [[SeoController, "linkTargets"], [SeoController, "applyInternalLinks"], [SeoController, "saveLinkSettings"], [SimilarityController, "history"]] as const) {
            await expect(guard(false).canActivate(ctx(cls, m))).rejects.toThrow(ForbiddenException);
            expect(await guard(true).canActivate(ctx(cls, m))).toBe(true);
        }
    });

    it("keeps the finder, single apply and reading the settings open", async () => {
        for (const m of ["internalLinks", "applyInternalLink", "linkSettings"]) expect(await guard(false).canActivate(ctx(SeoController, m))).toBe(true);
    });

    it("the finder ignores the stored never-link list without link_assist, and applies it with", async () => {
        const stored = { enabled: true, maxLinks: 5, neverIds: [], neverPaths: ["/mold-remediation"] };
        const seo = new SeoService({ workspace: { findUnique: async () => ({ linkAssistConfig: stored }) } } as any, null as any, null as any, null as any, null as any, {
            pages: async () => SITE, siteUrl: async () => null,
        } as any);
        (seo as any).cache = { wrap: async (_k: string, _t: number, fn: () => unknown) => fn() };
        (seo as any).impressionsByPath = async () => new Map();
        (seo as any).crawl = async () => null;
        const ctl = new SeoController(seo, { has: async (f: string) => f === "link_assist" && licensed } as any);
        let licensed = false;
        const target = (r: any) => r.opportunities.some((o: any) => o.targetUrl === "/mold-remediation");
        const base = await ctl.internalLinks({ workspaceId: "w" } as any);
        expect(target(base)).toBe(true);
        licensed = true;
        expect(target(await ctl.internalLinks({ workspaceId: "w" } as any))).toBe(false);
    });
});

describe("never-link list", () => {
    it("never appears in link targets or opportunities, by id or by path in any case", async () => {
        const all = await findLinkOpportunities(SITE, { layoutPaths: [] });
        const some = all.opportunities.find((o) => o.kind === "phrase")!;
        const by = async (never: object) => (await findLinkOpportunities(SITE, { never })).opportunities;
        expect((await by({ ids: [some.targetId] })).some((o) => o.targetId === some.targetId)).toBe(false);
        expect((await by({ paths: [some.targetUrl.toUpperCase() + "/"] })).some((o) => o.targetId === some.targetId)).toBe(false);
    });

    it("link-targets returns nothing but the flag when Link Assist is turned off", async () => {
        const seo = new SeoService({ workspace: { findUnique: async () => ({ linkAssistConfig: { enabled: false, maxLinks: 3 } }) } } as any, null as any, null as any, null as any, null as any, { pages: async () => SITE } as any);
        expect(await seo.linkTargets("w")).toEqual({ enabled: false, maxLinks: 3, targets: [] });
    });

    it("the stored list drops out of link targets", async () => {
        const seo = new SeoService({ workspace: { findUnique: async () => ({ linkAssistConfig: { neverPaths: ["/water-damage/"] } }) } } as any, null as any, null as any, null as any, { get: async () => null } as any, { pages: async () => SITE } as any);
        (seo as any).impressionsByPath = async () => new Map();
        const r = await seo.linkTargets("w");
        expect(r.targets.length).toBeGreaterThan(0);
        expect(r.targets.some((t) => t.path === "/water-damage")).toBe(false);
    });
});

describe("density", () => {
    it("caps phrase suggestions per page at maxLinks", async () => {
        const per = (r: Awaited<ReturnType<typeof findLinkOpportunities>>) => Math.max(0, ...Object.values(r.opportunities.filter((o) => o.kind === "phrase" || o.kind === "sibling").reduce<Record<string, number>>((m, o) => ({ ...m, [o.sourceId]: (m[o.sourceId] ?? 0) + 1 }), {})));
        expect(per(await findLinkOpportunities(SITE, { maxLinks: 1 }))).toBeLessThanOrEqual(1);
    });

    it("parses safely: defaults, clamps, normalises paths", () => {
        expect(parseLinkSettings(null)).toEqual({ enabled: true, maxLinks: 5, neverIds: [], neverPaths: [], weeklyEmail: true, dismissed: [], lastSentAt: null });
        expect(parseLinkSettings({ enabled: false, maxLinks: 999, neverPaths: [" /A/b/ ", "a/b", 4, ""] })).toMatchObject({ enabled: false, maxLinks: 50, neverPaths: ["/a/b"] });
        expect(parseLinkSettings({ maxLinks: 0 }).maxLinks).toBe(5);
    });
});
