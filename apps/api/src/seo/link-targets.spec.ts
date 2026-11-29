import { describe, expect, it } from "vitest";
import { buildLinkTargets, type Indexing } from "./link-targets";
import { findLinkOpportunities } from "./link-opportunities";

const page = (id: string, path: string, data: Record<string, unknown>): { id: string; path: string; data: Record<string, unknown> } & Indexing => ({ id, path, data });
const PAGES = [
    page("hub", "/water-damage", { title: "Water Damage Restoration {City:Near You}", focusKeyword: "water damage restoration", linkPhrases: ["drying cost", "insurance claim", "x"] }),
    page("city", "/water-damage/lodi", { title: "Water Damage Restoration in Lodi, CA", allowIndexing: false }),
    page("hidden", "/pest-control/ants", { title: "Ant Control Services", neverLink: true }),
    page("listed", "/garbage-disposal-repair", { title: "Garbage Disposal Repair" }),
    page("home", "/", { title: "Home Services Directory" }),
    page("single", "/faq", { title: "FAQ" }),
    page("robots", "/old", { title: "Old Page Here", robots: "noindex, follow" }),
];

describe("buildLinkTargets", () => {
    it("keeps routed paths, strips tokens, ranks keyword before title before link phrase", () => {
        const t = buildLinkTargets(PAGES).find((x) => x.id === "hub")!;
        expect(t.path).toBe("/water-damage");
        expect(t.phrases.map((p) => [p.text, p.kind])).toEqual([
            ["water damage restoration", "keyword"],
            ["drying cost", "phrase"],
            ["insurance claim", "phrase"],
        ]);
    });
    it("never offers noindex, never-link, the home page or single-word pages", () => {
        const ids = buildLinkTargets(PAGES).map((t) => t.id);
        expect(ids).toEqual(["hub", "listed"]);
    });
    it("honours a workspace never-link list by id and by path", () => {
        expect(buildLinkTargets(PAGES, new Map(), { ids: ["hub"] }).map((t) => t.id)).toEqual(["listed"]);
        expect(buildLinkTargets(PAGES, new Map(), { paths: ["/garbage-disposal-repair"] }).map((t) => t.id)).toEqual(["hub"]);
    });
    it("carries impressions by path", () => {
        expect(buildLinkTargets(PAGES, new Map([["/water-damage", 90]])).find((t) => t.id === "hub")!.impressions).toBe(90);
    });
});

describe("a tag-like page is never a link target", () => {
    const tag = { title: "Flood Damage Restoration", focusKeyword: "flood damage restoration" };
    const service = page("svc", "/flood-damage-restoration-cost", { title: "Flood Damage Restoration Cost", focusKeyword: "flood damage restoration" });
    const ids = (pages: ReturnType<typeof page>[]) => buildLinkTargets(pages).map((t) => t.id);

    it("is left out when its content type has noindexIntended", () => {
        expect(ids([{ ...page("tag", "/resources/tags/flood-damage-restoration", tag), noindexIntended: true }, service])).toEqual(["svc"]);
    });
    it("is left out when the crawl saw it as noindex", () => {
        expect(ids([{ ...page("tag", "/resources/tags/flood-damage-restoration", tag), indexable: false }, service])).toEqual(["svc"]);
    });
    it("is left out when it is not a page", () => {
        expect(ids([{ ...page("tag", "/resources/tags/flood-damage-restoration", tag), isPage: false }, service])).toEqual(["svc"]);
    });
    it("is left out when it is not published", () => {
        expect(ids([{ ...page("tag", "/resources/tags/flood-damage-restoration", tag), status: "DRAFT" }, service])).toEqual(["svc"]);
    });
    it("keeps a normal published, indexable service page", () => {
        expect(ids([{ ...service, noindexIntended: false, indexable: true, isPage: true, status: "PUBLISHED" }])).toEqual(["svc"]);
    });
    it("is not offered by the internal-link finder either", async () => {
        const src = { id: "post", path: "/blog/cost", title: "Cost post", data: { title: "Cost post", body: "<p>Our flood damage restoration crew is local.</p>" } };
        const tagPage = { id: "tag", path: "/resources/tags/flood-damage-restoration", title: "Flood Damage Restoration", data: tag, noindexIntended: true };
        const { opportunities } = await findLinkOpportunities([src, tagPage, { ...service, title: "Flood Damage Restoration Cost" }]);
        expect(opportunities.map((o) => o.targetUrl)).not.toContain("/resources/tags/flood-damage-restoration");
        expect(opportunities.map((o) => o.targetUrl)).toContain("/flood-damage-restoration-cost");
    });
});
