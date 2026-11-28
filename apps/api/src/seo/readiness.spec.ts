import { describe, expect, it } from "vitest";
import { countedPages, entityCoverage, entitySignals, faqCoverage, internalLinkCoverage, ldNodes, readiness, spreadByType, type SampledPage } from "./readiness";

const pg = (path: string, o: Partial<SampledPage> = {}): SampledPage => ({ path, indexable: true, ldTypes: [], ...o });

describe("ldNodes", () => {
    it("finds a FAQPage nested under mainEntity and hasPart, not only @graph", () => {
        const json = { "@type": "WebPage", mainEntity: { "@type": "FAQPage" }, hasPart: [{ "@type": "Service", provider: { "@type": "Organization" } }], "@graph": [{ "@type": "BreadcrumbList" }] };
        expect(ldNodes(json).map((n) => n["@type"]).sort()).toEqual(["BreadcrumbList", "FAQPage", "Organization", "Service", "WebPage"]);
    });
});

describe("faq coverage denominator", () => {
    const faq = ["FAQPage"];
    const pages = [
        pg("/a", { ldTypes: faq }),
        pg("/a/", { ldTypes: faq }), // same URL again
        pg("/b"),
        pg("/blog/tag/hvac", { ldTypes: faq }), // tag page
        pg("/hidden", { indexable: false, ldTypes: faq }), // noindex
        pg("/c", { ldTypes: ["WebPage"], canonicalHref: "/b" }), // reached by another URL, canonical to /b
    ];
    it("excludes tag and noindex pages and counts a duplicate once", () => {
        const counted = countedPages(pages);
        expect(counted.map((p) => p.path)).toEqual(["/a", "/b"]);
        expect(faqCoverage(counted)).toEqual({ value: 50, n: 1, of: 2 });
    });
    it("is not measured with nothing countable", () => {
        expect(faqCoverage(countedPages([pg("/x", { indexable: false })])).value).toBeNull();
    });
});

describe("entity coverage", () => {
    const org = { "@type": "Organization", logo: "l.png", sameAs: ["https://x"] };
    it("needs logo and sameAs, areaServed or provider on Service, author on Article", () => {
        expect(entitySignals(ldNodes([org])).ok).toBe(true);
        expect(entitySignals(ldNodes([{ "@type": "Organization", logo: "l" }])).ok).toBe(false);
        expect(entitySignals(ldNodes([org, { "@type": "Service" }])).ok).toBe(false);
        expect(entitySignals(ldNodes([org, { "@type": "Service", areaServed: "Austin" }])).ok).toBe(true);
        expect(entitySignals(ldNodes([org, { "@type": "BlogPosting" }])).ok).toBe(false);
        expect(entitySignals(ldNodes([org, { "@type": "BlogPosting", author: { "@type": "Person" } }])).ok).toBe(true);
        expect(entitySignals(ldNodes([{ "@type": "LocalBusiness", logo: "l", sameAs: "s" }])).org).toBe(true);
    });
    it("is a share of counted pages", () => {
        const counted = [pg("/a", { entity: { org: true, ok: true } }), pg("/b", { entity: { org: false, ok: false } })];
        expect(entityCoverage(counted).value).toBe(50);
    });
});

describe("internal linking coverage", () => {
    it("counts pages with 3 distinct links to other indexable pages", () => {
        const all = [pg("/a"), pg("/b"), pg("/c"), pg("/noidx", { indexable: false })];
        const links = { "/a": ["/b", "/c", "/d", "/a"], "/b": ["/a", "/c", "/noidx"], "/c": ["/a", "/a", "/b"], };
        const counted = countedPages(all);
        expect(internalLinkCoverage(counted, all, links)).toEqual({ value: 33, n: 1, of: 3 });
    });
    it("leaves out pages whose links were not read; not measured when none were", () => {
        const all = [pg("/a")];
        expect(internalLinkCoverage(all, all, {}).value).toBeNull();
    });
});

describe("readiness / spread", () => {
    it("reports no values when nothing was sampled", () => {
        const r = readiness([], {}, null);
        expect([r.schema.value, r.faq.value, r.entity.value, r.internal.value]).toEqual([null, null, null, null]);
    });
    it("interleaves page types", () => {
        const items = [{ typeId: "a", p: 1 }, { typeId: "a", p: 2 }, { typeId: "b", p: 3 }];
        expect(spreadByType(items).map((i) => i.p)).toEqual([1, 3, 2]);
    });
});
