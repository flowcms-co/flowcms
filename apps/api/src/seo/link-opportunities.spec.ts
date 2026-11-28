import { describe, expect, it } from "vitest";
import { findLinkOpportunities, linkedPaths } from "./link-opportunities";
import { detectOnPage } from "./audit/audit-engine";
import { linkMany, linkableHtml } from "./link-edit";
import { LAYOUT, REAL, SITE } from "./link-fixture";

const scan = () => findLinkOpportunities(SITE, { layoutPaths: LAYOUT });
const pairs = (r: Awaited<ReturnType<typeof scan>>) => r.opportunities.map((o) => `${o.sourceId}>${o.targetId}`).sort();

describe("findLinkOpportunities", () => {
    it("finds every real opportunity and nothing else", async () => {
        expect(pairs(await scan())).toEqual([...REAL].sort());
    });

    it("finds a hub missing a link to a sub-page", async () => {
        const o = (await scan()).opportunities.find((x) => x.sourceId === "wd" && x.targetId === "wd-stockton")!;
        expect(o).toMatchObject({ kind: "hub", anchor: "", targetUrl: "/water-damage/stockton" });
    });

    it("finds a city page missing its hub link, with a phrase when the page has one", async () => {
        const r = (await scan()).opportunities;
        expect(r.find((x) => x.sourceId === "wd-stockton")).toMatchObject({ kind: "to-hub", targetId: "wd", anchor: "water damage restoration" });
        expect(r.find((x) => x.sourceId === "wd-tracy")).toMatchObject({ kind: "to-hub", targetId: "wd", anchor: "" });
    });

    it("finds the same place across two services as a sibling", async () => {
        expect((await scan()).opportunities.find((x) => x.sourceId === "wd-lodi")).toMatchObject({ kind: "sibling", targetId: "mold-lodi", anchor: "mold remediation Lodi" });
    });

    it("never offers a noindex page, a one-word title, a plain heading or an existing link", async () => {
        const all = (await scan()).opportunities;
        expect(all.some((o) => o.targetId === "offer" || o.targetId === "plumb")).toBe(false);
        expect(all.some((o) => o.sourceId === "wd-stockton" && o.targetId === "mold")).toBe(false); // phrase only in a heading
        expect(all.some((o) => o.sourceId === "wd-lodi" && o.targetId === "wd")).toBe(false);
    });

    it("keeps several candidates for one phrase, best first", async () => {
        const pages = [
            ...SITE,
            { id: "wd2", path: "/water-damage-guide", title: "Water Damage Restoration Guide", data: { title: "Water Damage Restoration Guide", keywords: "water damage restoration", body: "<p>Guide.</p>" } },
        ];
        const o = (await findLinkOpportunities(pages, { layoutPaths: LAYOUT })).opportunities.find((x) => x.sourceId === "wd-stockton" && x.anchor === "water damage restoration")!;
        expect(o.candidates.map((c) => c.targetId)).toEqual(["wd", "wd2"]);
        expect(o.candidates[0].kind).toBe("to-hub");
    });

    it("lists indexable pages nothing links to; the layout and noindex pages are left out", async () => {
        const ids = (await scan()).orphans.map((o) => o.id).sort();
        expect(ids).toEqual(["blog", "ins", "mold-stockton", "orphan", "plumb", "wd-stockton", "wd-tracy"]);
        expect((await findLinkOpportunities(SITE)).orphans.map((o) => o.id)).toContain("about");
    });

    it("covers every page, with no cap", async () => {
        const many = Array.from({ length: 1500 }, (_, i) => ({ id: `n${i}`, path: `/p/n${i}`, title: `Topic ${i}`, data: { title: `Topic number${i} words`, body: `<p>text about topic number${(i + 1) % 1500} words here</p>` } }));
        const r = await findLinkOpportunities(many);
        expect(r.pages).toBe(1500);
        expect(r.opportunities.length).toBe(1500);
    });

    it("counts absolute links to the site's own host", async () => {
        expect([...linkedPaths(['<a href="https://x.com/a/b/?q=1">x</a> <a href="https://other.com/c">y</a> <a href="/d">z</a>'], "x.com")].sort()).toEqual(["/a/b", "/d"]);
    });
});

describe("headless sites (layout links are rendered, not in CMS text)", () => {
    const structural = (r: Awaited<ReturnType<typeof scan>>) => r.opportunities.filter((o) => !o.anchor);
    // The crawled hub HTML links every city; each crawled city links its hub.
    const crawl = new Map<string, Set<string>>([
        ["/water-damage", new Set(["/water-damage/lodi", "/water-damage/stockton", "/water-damage/tracy"])],
        ["/water-damage/stockton", new Set(["/water-damage"])],
        ["/water-damage/tracy", new Set(["/water-damage"])],
        ["/mold-remediation", new Set(["/mold-remediation/lodi", "/mold-remediation/stockton"])],
    ]);

    it("a crawled hub that links its cities leaves no structural opportunity and no orphan for them", async () => {
        const r = await findLinkOpportunities(SITE, { layoutPaths: LAYOUT, headless: true, renderedLinks: crawl });
        expect(structural(r)).toEqual([]);
        const ids = r.orphans.map((o) => o.id);
        for (const id of ["wd-stockton", "wd-tracy", "mold-stockton"]) expect(ids).not.toContain(id);
        // phrase opportunities are unaffected
        expect(r.opportunities.some((o) => o.sourceId === "wd" && o.targetId === "mold" && o.anchor)).toBe(true);
    });

    it("with no crawl nothing structural is guessed: no manual links, no orphans, every page unchecked", async () => {
        const r = await findLinkOpportunities(SITE, { layoutPaths: LAYOUT, headless: true });
        expect(structural(r)).toEqual([]);
        expect(r.orphans).toEqual([]);
        expect(r.unchecked).toBe(SITE.length);
    });

    it("a crawled home page that does not list city pages does not make them orphans when their hub was not crawled", async () => {
        const r = await findLinkOpportunities(SITE, { layoutPaths: LAYOUT, headless: true, renderedLinks: new Map([["/", new Set<string>()]]) });
        const cities = SITE.filter((p) => /^\/(water-damage|mold-remediation)\/[^/]+$/.test(p.path)).map((p) => p.id);
        expect(cities.length).toBeGreaterThan(0);
        for (const id of cities) expect(r.orphans.map((o) => o.id)).not.toContain(id);
    });

    it("a site the CMS renders keeps today's results", async () => {
        const r = (await scan());
        expect(r.unchecked).toBe(0);
        expect(pairs(r)).toEqual([...REAL].sort());
    });
});

describe("few links", () => {
    it("is no longer an issue: pages with layout links are not flagged, not opportunities, not orphans", async () => {
        const jax = SITE.filter((p) => p.id.startsWith("jax"));
        expect(jax).toHaveLength(6);
        expect(detectOnPage({ internalLinkCount: 0, wordCount: 400, bodyText: "x" } as never).some((f) => f.code === "INTERNAL_LINKS_FEW")).toBe(false);
        const r = (await scan());
        expect(r.opportunities.some((o) => o.sourceId.startsWith("jax") || o.targetId.startsWith("jax"))).toBe(false);
        expect(r.orphans.some((o) => o.id.startsWith("jax"))).toBe(false);
    });
});

describe("linkMany (bulk apply)", () => {
    const data = {
        title: "Roof",
        introText: "<p>Intro about roofing.</p>",
        sections: [{ __component: "b", heading: "H", content: "<p>We do gutter cleaning, storm damage repair and chimney flashing.</p>" }, { __component: "b", content: "<p>Also skylight sealing and attic insulation.</p>" }],
    };
    const links = [["gutter cleaning", "/a"], ["storm damage", "/b"], ["chimney flashing", "/c"], ["skylight sealing", "/d"], ["attic insulation", "/e"]].map(([anchor, url]) => ({ anchor, url }));

    it("keeps all 5 links on one page and returns only the fields that changed", async () => {
        const before = JSON.stringify(data);
        const r = linkMany(data, links);
        expect(r.applied).toHaveLength(5);
        expect(Object.keys(r.changes)).toEqual(["sections"]);
        const html = linkableHtml({ ...data, ...r.changes }).join("");
        for (const l of links) expect(html).toContain(`<a href="${l.url}">${l.anchor}</a>`);
        expect(JSON.stringify(data)).toBe(before);
    });

    it("reports a missing phrase and still applies the rest", async () => {
        const r = linkMany(data, [{ anchor: "not here", url: "/x" }, links[0]]);
        expect(r.failed.map((f) => f.anchor)).toEqual(["not here"]);
        expect(r.applied).toHaveLength(1);
    });
});
