import { describe, expect, it } from "vitest";
import { MASK_TOKEN, overlap, shingles, words as sharedWords } from "@flowcms/shared";
import { clusterSimilarTitles, closestDuplicates, unmasked } from "./audit-engine";

/* The all-pairs versions the token index and the shingle index replaced, kept here as the reference. */
const STOP = new Set("a an the and or for to of in on with your our how what why best top guide tips ways vs 2023 2024 2025 2026 new ultimate complete".split(" "));
type TP = { id: string; title: string; url?: string; mask?: string[]; groups?: string[] };
function oldTitles(pages: TP[], threshold = 0.6) {
    const tokens = pages.map((p) => new Set(unmasked(p.title, p.mask).filter((w) => w.length > 2 && !STOP.has(w))));
    const sameGroup = (a: TP, b: TP) => !!a.groups?.some((g) => b.groups?.includes(g));
    const used = new Array(pages.length).fill(false);
    const clusters: { keyword: string; pages: TP[] }[] = [];
    for (let i = 0; i < pages.length; i++) {
        if (used[i] || tokens[i].size < 2) continue;
        const group = [i];
        for (let j = i + 1; j < pages.length; j++) {
            if (used[j] || tokens[j].size < 2 || group.some((g) => sameGroup(pages[g], pages[j]))) continue;
            let shared = 0;
            for (const t of tokens[i]) if (tokens[j].has(t)) shared++;
            if (shared / new Set([...tokens[i], ...tokens[j]]).size >= threshold) group.push(j);
        }
        if (group.length >= 2) {
            group.forEach((g) => (used[g] = true));
            const shared = [...tokens[i]].filter((t) => group.every((g) => tokens[g].has(t)));
            clusters.push({ keyword: (shared.length ? shared : [...tokens[i]]).slice(0, 3).join(" "), pages: group.map((g) => pages[g]) });
        }
    }
    return clusters;
}
function oldDuplicates(pages: { id: string; title: string; url?: string; text: string }[], skip: Set<string>, threshold = 0.25) {
    const sets = pages.map((p) => shingles(sharedWords(p.text)));
    const out: unknown[] = [];
    for (let i = 0; i < pages.length; i++) {
        if (skip.has(pages[i].id) || sets[i].size < 12) continue;
        let best = 0, bestJ = -1;
        for (let j = 0; j < pages.length; j++) {
            if (i === j || sets[j].size < 12) continue;
            const sim = overlap(sets[i], sets[j]);
            if (sim > best) { best = sim; bestJ = j; }
        }
        if (best >= threshold && bestJ >= 0) out.push({ id: pages[i].id, title: pages[i].title, url: pages[i].url, similarity: Math.round(best * 100), otherTitle: pages[bestJ].title });
    }
    return out;
}

let seed = 7;
const rnd = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) % n);
const VOCAB = Array.from({ length: 90 }, (_, i) => `word${i}x`);

describe("token index and shingle index give the old answers", () => {
    it("clusters 2,000 synthetic titles (with masks and groups) exactly as the all-pairs loop did", () => {
        // Few topics with variants, so many pages share tokens and many clusters form.
        const pages: TP[] = Array.from({ length: 2000 }, (_, i) => {
            const topic = rnd(160);
            const extra = Array.from({ length: rnd(3) }, () => VOCAB[rnd(VOCAB.length)]);
            const city = `City${rnd(40)}`;
            return {
                id: `p${i}`,
                title: `${VOCAB[topic % 90]} ${VOCAB[(topic * 7) % 90]} ${VOCAB[(topic * 13 + 1) % 90]} ${extra.join(" ")} in ${city} {City:near you}`,
                mask: i % 3 ? [city] : undefined,
                groups: i % 5 === 0 ? [`g${rnd(6)}`] : undefined,
            };
        });
        const a = oldTitles(pages);
        const b = clusterSimilarTitles(pages);
        expect(a.length).toBeGreaterThan(20);
        expect(b).toEqual(a);
        for (const t of [0.34, 0.5, 0.8]) expect(clusterSimilarTitles(pages, t)).toEqual(oldTitles(pages, t));
    });

    it("finds the same closest duplicate, ties to the lowest index", () => {
        const base = Array.from({ length: 12 }, (_, i) => Array.from({ length: 60 }, (_, w) => `b${i}w${w}`).join(" "));
        const pages = Array.from({ length: 120 }, (_, i) => ({
            id: `d${i}`, title: `T${i}`, url: `/d${i}`,
            text: i % 7 === 0 ? "too short" : base[i % 12].split(" ").map((w, k) => (k % (14 + (i % 5)) === 0 ? `x${i}y${k}` : w)).join(" "),
        }));
        const skip = new Set(["d5", "d17"]);
        const out = closestDuplicates(pages, skip);
        expect(out.length).toBeGreaterThan(30);
        expect(out).toEqual(oldDuplicates(pages, skip));
        expect(closestDuplicates(pages, skip)).toEqual(out); // second call hits the memo
        void MASK_TOKEN;
    });
});
