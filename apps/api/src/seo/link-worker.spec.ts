import { describe, expect, it } from "vitest";
import { findLinkOpportunities, type LinkScanOptions } from "./link-opportunities";
import { findLinksInWorker, openHeavy } from "./audit/audit-heavy";
import { LAYOUT, SITE } from "./link-fixture";

/* The session here runs in place (no TypeScript loader in the test runner): it exercises the chunked protocol and the
 * option handling. The same equality on a real worker thread is asserted by the bench (links equal in and out). */
const viaHeavy = async (pages: Parameters<typeof findLinkOpportunities>[0], opts: LinkScanOptions) => {
    const heavy = openHeavy();
    try { return await findLinksInWorker(heavy, pages, opts); } finally { heavy.close(); }
};

describe("the link finder through the worker session", () => {
    it("gives the in-process answer on the link fixtures, with every option", async () => {
        const optsList = [
            { layoutPaths: LAYOUT },
            { layoutPaths: new Set(LAYOUT), headless: true, siteHost: "example.com", maxLinks: 2 },
            { layoutPaths: LAYOUT, never: { ids: new Set(["wd-lodi"]), paths: ["/water-damage/tracy"] }, dismissed: new Set(["wd>wd-stockton"]), impressions: new Map([["/water-damage/lodi", 90]]), renderedLinks: new Map([["/water-damage", new Set(["/water-damage/lodi"])]]) },
        ];
        for (const opts of optsList) {
            const inPlace = await findLinkOpportunities(SITE, opts);
            expect(await viaHeavy(SITE, opts)).toEqual(inPlace);
        }
    });

    it("gives the in-process answer on the scale fixture, sent in many chunks", async () => {
        const pages = Array.from({ length: 700 }, (_, i) => ({
            id: `n${i}`, path: `/svc/n${i % 40}/c${i}`, title: `Topic ${i}`,
            data: { title: `Topic number${i} words`, focusKeyword: `topic number${i} words`, body: `<p>${Array.from({ length: 12 }, (_, k) => `text about topic number${(i + k * 37) % 700} words here and more filler text`).join(" ")}</p>` },
        }));
        expect(await viaHeavy(pages, {})).toEqual(await findLinkOpportunities(pages, {}));
    });
});
