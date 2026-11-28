import { describe, expect, it } from "vitest";
import { scoreCluster } from "@flowcms/shared";
import { checkOriginality } from "@/lib/textTools";
import { badgeLine } from "@/lib/similarity";

const shared = "We repair every kind of roof damage quickly and keep your family dry while the work is done. ".repeat(3);
const city = ["Alderton", "Brookvale", "Carlow", "Dunmore", "Elmford"];
const page = (i: number) => ({ id: `e${i}`, text: `<p>${shared}</p><p>In ${city[i]} our crew number ${i} knows the old homes and the weather by the ${["river", "hill", "quarry", "mill", "chapel"][i]} very well indeed.</p>`, maskTerms: [city[i]] });
const pages = [0, 1, 2, 3, 4].map(page);

describe("one number for a page in a cluster", () => {
    it("checkOriginality (Plagiarism, Content Quality) gives the scan's per-page figure and the badge's", async () => {
        const { perPage } = await scoreCluster(pages);
        for (const i of [0, 3]) {
            const others = pages.filter((_, j) => j !== i).map((p) => ({ title: p.id, body: p.text, maskTerms: p.maskTerms }));
            const r = checkOriginality(pages[i].text, others, pages[i].maskTerms);
            expect(r.shared).toBeCloseTo(perPage[i].mean, 9);
            expect(r.closest).toBeCloseTo(perPage[i].closest, 9);
        }
    });

    it("the rule's masking matters: without it the place names are unshared words", async () => {
        const others = pages.slice(1).map((p) => ({ title: p.id, body: p.text, maskTerms: p.maskTerms }));
        const masked = checkOriginality(pages[0].text, others, pages[0].maskTerms).shared;
        const bare = checkOriginality(pages[0].text, pages.slice(1).map((p) => ({ title: p.id, body: p.text })), []).shared;
        expect(masked).toBeGreaterThanOrEqual(bare);
    });

    it("rewriting the shared text lowers it, and the badge line reads as asked", () => {
        const others = pages.slice(1).map((p) => ({ title: p.id, body: p.text, maskTerms: p.maskTerms }));
        const before = checkOriginality(pages[0].text, others, pages[0].maskTerms);
        const after = checkOriginality(pages[0].text.replace(shared, "Our estimators walk the ridge first, then photograph each slope and write the job up for the owner in plain terms. "), others, pages[0].maskTerms);
        expect(after.shared).toBeLessThan(before.shared);
        expect(badgeLine({ percent: 0.37, closest: 0.64, closestTitle: "Lodi, CA", closestPath: "/x" })).toBe("37% shared with its cluster · closest: Lodi, CA 64%");
        expect(badgeLine({ percent: 0.37 })).toBe("37% shared with its cluster");
    });
});
