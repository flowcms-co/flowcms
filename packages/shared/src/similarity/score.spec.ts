import { describe, expect, it } from "vitest";
import { DEFAULT_BANDS, bandOf, meanPairwise, pageWords, scoreAgainst, scoreCluster, shingles, words, type ScorePage } from "./index";

// The 12-page rotated-variant fixture of similarity.spec.ts, as page text (sections joined
// into one paragraph, so shingles may span a section boundary).
const V = [
    ["alpha one two three four five", "beta one two three four five", "gamma one two three four five"],
    ["delta six seven eight nine ten", "epsilon six seven eight nine ten", "zeta six seven eight nine ten"],
    ["eta eleven twelve thirteen fourteen fifteen", "theta eleven twelve thirteen fourteen fifteen", "iota eleven twelve thirteen fourteen fifteen"],
];
const COMMON = "kappa sixteen seventeen eighteen nineteen twenty";
const text = (i: number) => `<p>${[V[0][i % 3], V[1][Math.floor(i / 3) % 3], V[2][Math.floor(i / 4)], COMMON].join(" ")}</p>`;
const pages: ScorePage[] = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, path: `/p${i}`, text: text(i), maskTerms: [] }));

const GOLDEN = [0.576923076923077, 13.846153846153847];
describe("scoreCluster", () => {
    it("linear mean equals the quadratic meanPairwise", async () => {
        const r = await scoreCluster(pages);
        const sets = pages.map((p) => shingles(words(p.text.replace(/<[^>]*>/g, " "))));
        expect(r.meanPairwise).toBeCloseTo(meanPairwise(sets), 12);
        expect(r.pages).toBe(12);
    });

    it("tiny cluster, exact numbers", async () => {
        // A and B share their 1st shingle; C shares nothing. Words are single letters so a
        // 7-word page has 2 shingles.
        const w = (s: string) => s.split(" ");
        const A = w("a1 a2 a3 a4 a5 a6 a7"); // shingles A1 = a1..a6, A2 = a2..a7
        const B = w("a1 a2 a3 a4 a5 a6 b7"); // B1 = A1, B2 = new
        const C = w("c1 c2 c3 c4 c5 c6 c7");
        const r = await scoreCluster([A, B, C].map((x, i) => ({ id: "ABC"[i], text: "", maskTerms: [], words: x })));
        // overlap(A,B) = 1/2, overlap(B,A) = 1/2, C shares nothing: mean = (0.5 + 0.5 + 0) / 3 pages / ... per page mean:
        // A: (df-1 summed = 1 + 0) / (2 * 2) = 0.25, B: 0.25, C: 0  ->  cluster 1/6
        expect(r.perPage.map((p) => p.mean)).toEqual([0.25, 0.25, 0]);
        expect(r.meanPairwise).toBeCloseTo(1 / 6, 12);
        expect(r.perPage.map((p) => [p.closest, p.closestId])).toEqual([[0.5, "B"], [0.5, "A"], [0, null]]);
        expect(r.medianClosest).toBe(0.5);
        expect(r.perPage.map((p) => p.uniqueFull)).toEqual([0.5, 0.5, 1]);
        expect(r.uniqueFull).toBeCloseTo(2 / 3, 12);
        // template: shingles on >= 1.5 pages = df 2: A1 (A, B). A 1/2, B 1/2, C 0
        expect(r.templateShare).toBeCloseTo(1 / 3, 12);
        // under 8 pages: whole cluster. Unique words = median of (0.5*7, 0.5*7, 1*7) = 3.5
        expect(r.uniqueWords8).toBe(3.5);
        expect(r.uniqueShare8).toBeCloseTo(2 / 3, 12);
        expect(r.topPassages).toEqual([{ text: "a1 a2 a3 a4 a5 a6", count: 2 }]);
        expect(r.worst.map((p) => p.id)).toEqual(["A", "B", "C"]);
    });

    it("skips a passage that shares 5 words with one already chosen", async () => {
        // The same 8 words on 3 pages: shingles s1, s2, s3 all df 3; only the first is kept.
        const same = "w1 w2 w3 w4 w5 w6 w7 w8".split(" ");
        const r = await scoreCluster([0, 1, 2].map((i) => ({ id: `${i}`, text: "", maskTerms: [], words: [...same, `x${i}`] })));
        expect(r.topPassages).toEqual([{ text: "w1 w2 w3 w4 w5 w6", count: 3 }, { text: "w3 w4 w5 w6 w7 w8", count: 3 }]);
    });

    it("seeded 8-page draws are stable across runs and use the whole cluster under 8", async () => {
        const big: ScorePage[] = Array.from({ length: 20 }, (_, i) => ({
            id: `${i}`, text: "", maskTerms: [],
            words: [..."c1 c2 c3 c4 c5 c6 c7 c8".split(" "), ...Array.from({ length: 10 }, (_, k) => `u${i % 12}_${k}`)],
        }));
        const a = await scoreCluster(big);
        const b = await scoreCluster(big);
        expect([a.uniqueShare8, a.uniqueWords8]).toEqual([b.uniqueShare8, b.uniqueWords8]);
        // pinned once from the seeded run: a regression in the PRNG or the draw changes these
        expect([a.uniqueShare8, a.uniqueWords8]).toEqual(GOLDEN);
        const other = await scoreCluster(big, { seed: 2 });
        expect(other.uniqueFull).toBe(a.uniqueFull); // the full-cluster number does not depend on the seed
        // 12 variants over 20 pages; variants 8-11 are on one page each, 10 of their 13 shingles hold a variant-only word
        expect(a.uniqueFull).toBeCloseTo((4 * 10) / 13 / 20, 12);
    });

    it("strips tags and masks before shingling", async () => {
        const mk = (city: string) => ({ id: city, text: `<p>Fast repair in ${city} for <b>every</b> home and office</p>`, maskTerms: ["Lodi", "Stockton"] });
        const r = await scoreCluster([mk("Lodi"), mk("Stockton")]);
        expect(r.meanPairwise).toBe(1);
    });

    it("bands", () => {
        expect(DEFAULT_BANDS).toEqual({ greenMean: 0.3, greenWords: 150, redMean: 0.5, redWords: 50 });
        expect(bandOf(0.3, 150)).toBe("green");
        expect(bandOf(0.3, 149)).toBe("amber");
        expect(bandOf(0.37, 105)).toBe("amber");
        expect(bandOf(0.51, 400)).toBe("red");
        expect(bandOf(0.1, 49)).toBe("red");
    });
});

describe("scoreAgainst", () => {
    it("gives a page the same mean and closest as the cluster scorer, and lists shared runs", async () => {
        const base = "we repair every kind of roof damage quickly and keep your family dry";
        const pages = [0, 1, 2, 3].map((i) => ({ id: `p${i}`, text: `<p>${base}</p><p>crew ${i} covers the ${["north", "south", "east", "west"][i]} side of the county with its own long local stories</p>`, maskTerms: [] as string[] }));
        const { perPage } = await scoreCluster(pages);
        const others = pages.slice(1).map((p) => ({ id: p.id, set: shingles(pageWords(p.text)) }));
        const a = scoreAgainst(pageWords(pages[0].text), others);
        expect(a.mean).toBeCloseTo(perPage[0].mean, 12);
        expect(a.closest).toBeCloseTo(perPage[0].closest, 12);
        expect(a.passages[0].text).toContain("we repair every kind of roof damage");
        expect(a.passages[0].count).toBe(3);
        // rewriting the shared sentence drops it
        const edited = scoreAgainst(pageWords("<p>an estimator walks the ridge line first then photographs each slope for the owner</p><p>crew 0 covers the north side of the county with its own long local stories</p>"), others);
        expect(edited.mean).toBeLessThan(a.mean);
    });
});
