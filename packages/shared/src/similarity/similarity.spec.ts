import { describe, expect, it } from "vitest";
import { closestSibling, meanPairwise, overlap, shingles, templateShare, uniqueShare, words } from "./index";

/*
 * Fixture: 12 synthetic pages, 4 sections each. Every section is exactly 6 words, so
 * it is exactly 1 shingle, and each page's set is the union of its section shingles
 * (4 shingles). Variants are rotated over the pages:
 *   s0 = variant i % 3        (classes of 4: {0,3,6,9} {1,4,7,10} {2,5,8,11})
 *   s1 = variant floor(i/3)%3 (variant 0 on 6 pages, 1 on 3, 2 on 3)
 *   s2 = variant floor(i/4)   (classes of 4: {0-3} {4-7} {8-11})
 *   s3 = one shared variant   (all 12)
 * Two pages share c = [s0 equal] + [s1 equal] + [s2 equal] + 1 shingles, overlap c/4.
 * Pairs (66 unordered) equal on s0: 18, s1: 6*5/2 + 3 + 3 = 21, s2: 18, s3: 66, total 123.
 * meanPairwise = 123 / (66 * 4) = 0.465909...
 * Every page has a 3/4 sibling and none a 1 (4/4 would need the same s0, s1 and s2 at
 * once). Page 0 ties at 3/4 with 1 (s1, s2, s3), 3 (s0, s2, s3) and 9 (s0, s1, s3); the
 * first, page 1, wins. Page 0 and page 8 share only s3: 1/4.
 * Template (on >= 6 of 12 pages): s3, and s1 variant 0. Pages with s1 variant 0
 * (0,1,2,9,10,11) have 2 of 4 shingles on the template (0.5); the other six 1 of 4 (0.25).
 */
const V = [
    ["alpha one two three four five", "beta one two three four five", "gamma one two three four five"],
    ["delta six seven eight nine ten", "epsilon six seven eight nine ten", "zeta six seven eight nine ten"],
    ["eta eleven twelve thirteen fourteen fifteen", "theta eleven twelve thirteen fourteen fifteen", "iota eleven twelve thirteen fourteen fifteen"],
];
const COMMON = "kappa sixteen seventeen eighteen nineteen twenty";
const page = (i: number) => {
    const picks = [V[0][i % 3], V[1][Math.floor(i / 3) % 3], V[2][Math.floor(i / 4)], COMMON];
    const set = new Set<string>();
    for (const p of picks) for (const s of shingles(words(p))) set.add(s);
    return set;
};
const sets = Array.from({ length: 12 }, (_, i) => page(i));

describe("similarity engine", () => {
    it("shingles are 6 words, deduped", () => {
        expect([...shingles(words("a b c d e f g"))]).toEqual(["a b c d e f", "b c d e f g"]);
        expect(shingles(words("a b c d e")).size).toBe(0);
        expect(sets.every((s) => s.size === 4)).toBe(true);
    });

    it("overlap is the share of a's shingles in b", () => {
        expect(overlap(sets[0], sets[9])).toBe(0.75);
        expect(overlap(sets[0], sets[8])).toBe(0.25); // only the common section
        expect(overlap(sets[0], sets[0])).toBe(1);
        expect(overlap(new Set(), sets[0])).toBe(0);
    });

    it("mean pairwise over ordered pairs", () => {
        expect(meanPairwise(sets)).toBeCloseTo(123 / 264, 10);
        expect(meanPairwise([sets[0]])).toBe(0);
    });

    it("closest sibling", () => {
        const c = closestSibling(sets);
        expect(c.map((x) => x.overlap)).toEqual(Array(12).fill(0.75));
        expect(c[0]).toEqual({ index: 1, overlap: 0.75 }); // ties with 3 and 9, first wins
        expect(closestSibling([sets[0]])).toEqual([{ index: -1, overlap: 0 }]);
    });

    it("template and unique share", () => {
        const t = templateShare(sets);
        expect(t).toEqual([0.5, 0.5, 0.5, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.5, 0.5, 0.5]);
        // every fixture shingle is on at least 3 pages, so nothing is unique
        expect(uniqueShare(sets)).toEqual(Array(12).fill(0));
    });

    it("unique share counts shingles on no other set", () => {
        // df: a 2, b 2, c 1, d 1, e 1, f 1  ->  A 2 of 4, B 1 of 3, C 1 of 1, empty 0
        const A = new Set(["a", "b", "c", "d"]);
        const B = new Set(["a", "b", "e"]);
        expect(uniqueShare([A, B, new Set(["f"]), new Set()])).toEqual([0.5, 1 / 3, 1, 0]);
    });
});

describe("masking", () => {
    const base = "we serve Lodi CA and Stockton in the valley or ok today";
    it("masks an uppercase state code, never a lowercase word", () => {
        const w = words(base, ["CA", "in", "or", "OK", "me"]);
        expect(w).toEqual(["we", "serve", "lodi", "zzmask", "and", "stockton", "in", "the", "valley", "or", "ok", "today"]);
    });

    it("masks a code written uppercase in the source even if the term is lowercase", () => {
        expect(words("Lodi, CA", ["ca"])).toEqual(["lodi", "zzmask"]);
    });

    it("masks city names case-insensitively, multi-word and as whole words", () => {
        const w = words("Water damage in san jose, SAN JOSE and san joseph", ["San Jose"]);
        expect(w).toEqual(["water", "damage", "in", "zzmask", "zzmask", "and", "san", "joseph"]);
    });

    it("pages that differ only by masked places become identical", () => {
        const a = shingles(words("Fast water damage repair for Lodi CA homes and offices", ["Lodi", "Stockton", "CA"]));
        const b = shingles(words("Fast water damage repair for STOCKTON CA homes and offices", ["Lodi", "Stockton", "CA"]));
        expect(overlap(a, b)).toBe(1);
    });
});
