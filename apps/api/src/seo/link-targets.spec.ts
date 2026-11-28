import { describe, expect, it } from "vitest";
import { buildLinkTargets } from "./link-targets";

const page = (id: string, path: string, data: Record<string, unknown>) => ({ id, path, data });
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
