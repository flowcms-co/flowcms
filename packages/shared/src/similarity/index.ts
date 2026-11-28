/**
 * Shingle similarity, ported from the audit's detectDuplicatePages: lowercase,
 * keep a-z 0-9, 6-word shingles. Pure, no deps. Masking lets pages that differ only
 * by place name (city, state, nearby towns) compare as the same template.
 */

export const SHINGLE = 6;
/** What every masked term becomes. A plain word, so it survives the a-z0-9 filter. */
export const MASK_TOKEN = "zzmask";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Words of `text`. Mask terms are replaced (whole words, case-insensitive) by one
 *  token first, longest term first. A 2-letter term is a state code and is masked
 *  only when it is uppercase in the source, so "in", "or", "ok", "me" stay words. */
export function words(text: string, maskTerms: string[] = []): string[] {
    let t = text;
    const terms = [...new Set(maskTerms.map((m) => m.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
    for (const m of terms) {
        const code = m.length === 2;
        t = t.replace(new RegExp(`(?<![A-Za-z0-9])${esc(code ? m.toUpperCase() : m)}(?![A-Za-z0-9])`, code ? "g" : "gi"), ` ${MASK_TOKEN} `);
    }
    return t.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
}

export function shingles(w: string[], n = SHINGLE): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
    return out;
}

/** Share of a's shingles that are also in b (0 when a is empty). */
export function overlap(a: Set<string>, b: Set<string>): number {
    if (!a.size) return 0;
    let shared = 0;
    for (const s of a) if (b.has(s)) shared++;
    return shared / a.size;
}

/** For each set, its closest other set: index (-1 when alone) and overlap. */
export function closestSibling(sets: Set<string>[]): { index: number; overlap: number }[] {
    return sets.map((a, i) => {
        let best = { index: -1, overlap: 0 };
        sets.forEach((b, j) => {
            if (i === j) return;
            const o = overlap(a, b);
            if (o > best.overlap) best = { index: j, overlap: o };
        });
        return best;
    });
}

/** Mean overlap over every ordered pair (i, j), i != j. 0 for fewer than 2 sets. */
export function meanPairwise(sets: Set<string>[]): number {
    const n = sets.length;
    if (n < 2) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) sum += overlap(sets[i], sets[j]);
    return sum / (n * (n - 1));
}

/** Per set, the share of its shingles found on at least half of all the sets. */
export function templateShare(sets: Set<string>[]): number[] {
    const count = new Map<string, number>();
    for (const s of sets) for (const sh of s) count.set(sh, (count.get(sh) ?? 0) + 1);
    const half = sets.length / 2;
    return sets.map((s) => {
        if (!s.size) return 0;
        let t = 0;
        for (const sh of s) if ((count.get(sh) ?? 0) >= half) t++;
        return t / s.size;
    });
}

/** Per set, the share of its shingles that appear on no other set (df == 1). */
export function uniqueShare(sets: Set<string>[]): number[] {
    const count = new Map<string, number>();
    for (const s of sets) for (const sh of s) count.set(sh, (count.get(sh) ?? 0) + 1);
    return sets.map((s) => {
        if (!s.size) return 0;
        let u = 0;
        for (const sh of s) if (count.get(sh) === 1) u++;
        return u / s.size;
    });
}

export * from "./score";
