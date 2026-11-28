import { describe, expect, it } from "vitest";
import { findLinkOpportunities } from "./link-opportunities";

/** The finder gives the event loop back often: no synchronous slice of a 2,000-page scan runs 100 ms. */
describe("finder on a big site", () => {
    it("never blocks the event loop for 100 ms, 2,000 pages", async () => {
        const pages = Array.from({ length: 2000 }, (_, i) => ({
            id: `n${i}`,
            path: `/svc/n${i % 40}/c${i}`,
            title: `Topic ${i}`,
            data: {
                title: `Topic number${i} words`,
                focusKeyword: `topic number${i} words`,
                body: `<p>${Array.from({ length: 12 }, (_, k) => `text about topic number${(i + k * 37) % 2000} words here and more filler text`).join(" ")}</p>`,
            },
        }));
        let last = performance.now();
        let worst = 0;
        let running = true;
        const tick = () => {
            const now = performance.now();
            worst = Math.max(worst, now - last);
            last = now;
            if (running) setImmediate(tick);
        };
        setImmediate(tick);
        const t0 = performance.now();
        const r = await findLinkOpportunities(pages);
        running = false;
        worst = Math.max(worst, performance.now() - last);
        console.log(`finder: ${pages.length} pages in ${Math.round(performance.now() - t0)} ms total, longest synchronous slice ${Math.round(worst)} ms, ${r.opportunities.length} opportunities`);
        expect(r.pages).toBe(2000);
        expect(worst).toBeLessThan(100);
    }, 60_000);
});
