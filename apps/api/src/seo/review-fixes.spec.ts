import { describe, expect, it, vi } from "vitest";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { ApplyLinkDto, ApplyLinksDto } from "./seo.controller";
import { SeoJobHandlers } from "./audit/seo-job.handlers";
import { make, page } from "./audit/audit.harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const parse = (metatype: any, value: unknown) => pipe.transform(value, { type: "body", metatype });
const link = (anchor: string, targetId = "t1") => ({ targetId, anchor });

describe("apply DTOs (finding 10)", () => {
    it("trims the anchor and rejects an empty, blank or over-long one", async () => {
        expect(((await parse(ApplyLinkDto, { sourceId: "s", targetId: "t", anchor: "  gutter cleaning " })) as any).anchor).toBe("gutter cleaning");
        for (const anchor of ["", "   ", "x".repeat(201)]) await expect(parse(ApplyLinkDto, { sourceId: "s", targetId: "t", anchor })).rejects.toThrow(BadRequestException);
        await expect(parse(ApplyLinksDto, { sourceId: "s", links: [link("  ")] })).rejects.toThrow(BadRequestException);
    });

    it("caps ids at 64 characters and apply-many at 500 links", async () => {
        await expect(parse(ApplyLinkDto, { sourceId: "s".repeat(65), targetId: "t", anchor: "a b" })).rejects.toThrow(BadRequestException);
        await expect(parse(ApplyLinksDto, { sourceId: "s", links: [link("a b", "t".repeat(65))] })).rejects.toThrow(BadRequestException);
        await expect(parse(ApplyLinksDto, { sourceId: "s", links: Array.from({ length: 501 }, (_, i) => link("a b", `t${i}`)) })).rejects.toThrow(BadRequestException);
        expect(((await parse(ApplyLinksDto, { sourceId: "s", links: Array.from({ length: 500 }, (_, i) => link("a b", `t${i}`)) })) as any).links).toHaveLength(500);
    });
});

describe("auto-apply (finding 2)", () => {
    const run = async (has: boolean, n: number) => {
        const opps = Array.from({ length: n }, (_, i) => ({ sourceId: `s${i}`, targetId: `t${i}`, anchor: `phrase number ${i}` }));
        const seo = { internalLinks: vi.fn(async () => ({ opportunities: opps })), applyInternalLinks: vi.fn(async (_w: string, _u: string, d: any) => ({ applied: d.links.length })) };
        const audit = { issuesReady: async () => ({ groups: [{ key: "INTERNAL_LINK_OPP", fix: "links", pages: [] }] }) };
        const helpers = { setTotal: vi.fn(), progress: vi.fn() };
        const h = new SeoJobHandlers(null as any, null as any, null as any, null as any, seo as any, audit as any, { siteUrl: async () => null } as any, null as any, { has: async () => has } as any);
        await (h as any).autoApplySafe({ workspaceId: "w", userId: "u" }, helpers);
        return seo;
    };

    it("asks the finder with the settings flag, so dismissed and never-link pairs stay out", async () => {
        expect((await run(true, 3)).internalLinks).toHaveBeenCalledWith("w", true);
        expect((await run(false, 3)).internalLinks).toHaveBeenCalledWith("w", false);
    });

    it("applies at most 60 links in one run", async () => {
        const seo = await run(true, 100);
        const total = seo.applyInternalLinks.mock.calls.reduce((n: number, c: any[]) => n + c[2].links.length, 0);
        expect(total).toBe(60);
    });
});

describe("schema and FAQ fix per page (finding 6)", () => {
    it("only a page whose crawled JSON-LD already has FAQPage turns into instructions; the rest keep the AI fix", async () => {
        const faq = (id: string) => page(id, `/${id}`, { body: "<p>Frequently asked questions. Why? How? When? What?</p>" });
        const { audit } = make({
            pages: [faq("a"), faq("b")],
            site: "https://example.com",
            live: () => ({ status: 200, title: "A perfectly reasonable page title for search", description: "d".repeat(120), canonical: "https://x.com/p", noindex: false, ldTypes: ["Article"] }),
            crawl: { hasData: true, jsonLdRows: [{ path: "/a", type: "FAQPage + Organization" }, { path: "/b", type: "—" }] },
        });
        await audit.auditWorkspace("w");
        const g = (await audit.issues("w")).groups.find((x) => x.key === "SCHEMA_FAQ_MISSING")!;
        expect(g.pages.map((p: any) => [p.id, !!p.instructionsOnly])).toEqual([["a", true], ["b", false]]);
        expect(g.fix).toBe("faq");
        expect(g.ai).not.toBe("none");
    });
});
