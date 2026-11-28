import { MASK_TOKEN, overlap, SHINGLE, shingles, templateShare, uniqueShare, words } from "./shingle";

/** Band thresholds, as shares (0.30 = 30%) and unique words per page. */
export type Bands = { greenMean: number; greenWords: number; redMean: number; redWords: number };
export const DEFAULT_BANDS: Bands = { greenMean: 0.3, greenWords: 150, redMean: 0.5, redWords: 50 };
/** Stored bands over the defaults; a missing or undefined value never wins. */
export const mergeBands = (b?: Partial<Bands> | null): Bands => ({ ...DEFAULT_BANDS, ...Object.fromEntries(Object.entries(b ?? {}).filter(([, v]) => typeof v === "number")) });
export const DEFAULT_SEED = 1;
export const SAMPLE_PAGES = 8;
export const SAMPLE_DRAWS = 30;

export type ScorePage = {
    id: string;
    path?: string;
    /** HTML or plain text; tags become spaces. */
    text: string;
    maskTerms: string[];
    /** Precomputed words (masked); when given, text and maskTerms are not used. */
    words?: string[];
};

export type PageScore = { id: string; path?: string; words: number; mean: number; closest: number; closestId: string | null; uniqueFull: number };
export type Band = "green" | "amber" | "red";
export type ClusterScore = {
    pages: number;
    meanPairwise: number;
    medianClosest: number;
    templateShare: number;
    uniqueFull: number;
    uniqueShare8: number;
    uniqueWords8: number;
    band: Band;
    topPassages: { text: string; count: number }[];
    worst: PageScore[];
    perPage: PageScore[];
};
export type ScoreOpts = { bands?: Bands; seed?: number; draws?: number; sample?: number; /** Awaited every 50 pages of the closest-sibling loop, so a caller can yield. */ yield?: () => Promise<void> };

const median = (v: number[]) => {
    if (!v.length) return 0;
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0);

/** Small seeded PRNG (mulberry32), so a rerun draws the same samples. */
function prng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The band's numbers: over `draws` samples of `k` pages (the whole cluster when smaller),
 *  per draw the mean unique share (df == 1 within the sample) and the median of
 *  unique share x word count; the median over draws is reported. */
function sampled(sets: Set<string>[], wordCounts: number[], k: number, draws: number, seed: number) {
    const n = sets.length;
    if (!n) return { share: 0, words: 0 };
    const rand = prng(seed);
    const shares: number[] = [];
    const uw: number[] = [];
    for (let d = 0; d < (n <= k ? 1 : draws); d++) {
        const idx = Array.from({ length: n }, (_, i) => i);
        if (n > k) for (let i = 0; i < k; i++) { const j = i + Math.floor(rand() * (n - i)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
        const pick = n > k ? idx.slice(0, k) : idx;
        const u = uniqueShare(pick.map((i) => sets[i]));
        shares.push(mean(u));
        uw.push(median(u.map((x, p) => x * wordCounts[pick[p]])));
    }
    return { share: median(shares), words: median(uw) };
}

export function bandOf(meanPairwise: number, uniqueWords: number, b: Bands = DEFAULT_BANDS): Band {
    if (meanPairwise > b.redMean || uniqueWords < b.redWords) return "red";
    if (meanPairwise <= b.greenMean && uniqueWords >= b.greenWords) return "green";
    return "amber";
}

/** The words of a page's HTML or text, tags as spaces, mask terms folded to one token. */
export const pageWords = (text: string, maskTerms: string[] = []) => words(text.replace(/<[^>]*>/g, " "), maskTerms);

/** Score one cluster of pages against each other (masked 6-word shingles). */
export async function scoreCluster(pages: ScorePage[], opts: ScoreOpts = {}): Promise<ClusterScore> {
    const n = pages.length;
    const ws = pages.map((p) => p.words ?? pageWords(p.text, p.maskTerms));
    const sets = ws.map((w) => shingles(w));
    // Shingle ids and postings: which pages carry each shingle.
    const ids = new Map<string, number>();
    const posting: number[][] = [];
    const rows = sets.map((s) => {
        const row: number[] = [];
        for (const sh of s) {
            let id = ids.get(sh);
            if (id === undefined) { id = posting.length; ids.set(sh, id); posting.push([]); }
            row.push(id);
        }
        return row;
    });
    rows.forEach((row, i) => { for (const id of row) posting[id].push(i); });

    // Mean overlap per page in linear time: sum of (df - 1) over its shingles.
    const meanOf = rows.map((row) => (row.length && n > 1 ? row.reduce((a, id) => a + posting[id].length - 1, 0) / (row.length * (n - 1)) : 0));

    // Closest sibling: shared counts through the postings, so pages that share nothing cost nothing.
    const closest: number[] = [];
    const closestIdx: number[] = [];
    const counts = new Int32Array(n);
    for (let i = 0; i < n; i++) {
        counts.fill(0);
        for (const id of rows[i]) for (const j of posting[id]) counts[j]++;
        let best = 0;
        let bj = -1;
        for (let j = 0; j < n; j++) if (j !== i && counts[j] > best) { best = counts[j]; bj = j; }
        closest.push(rows[i].length ? best / rows[i].length : 0);
        closestIdx.push(bj);
        if (opts.yield && i % 50 === 49) await opts.yield();
    }

    const uniq = uniqueShare(sets);
    const perPage: PageScore[] = pages.map((p, i) => ({ id: p.id, path: p.path, words: ws[i].length, mean: meanOf[i], closest: closest[i], closestId: closestIdx[i] >= 0 ? pages[closestIdx[i]].id : null, uniqueFull: uniq[i] }));
    const meanPairwise = mean(meanOf);
    const s8 = sampled(sets, ws.map((w) => w.length), opts.sample ?? SAMPLE_PAGES, opts.draws ?? SAMPLE_DRAWS, opts.seed ?? DEFAULT_SEED);

    // Passages on the most pages; a shingle that shares 5 words with a chosen one is skipped.
    const order = posting.map((p, id) => [id, p.length] as const).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]);
    const texts = [...ids.keys()];
    const pre = new Set<string>(); // first 5 words of chosen passages
    const suf = new Set<string>(); // last 5 words
    const topPassages: { text: string; count: number }[] = [];
    for (const [id, count] of order) {
        const t = texts[id];
        const w = t.split(" ");
        const head = w.slice(0, -1).join(" ");
        const tail = w.slice(1).join(" ");
        if (suf.has(head) || pre.has(tail)) continue;
        topPassages.push({ text: t, count });
        pre.add(head);
        suf.add(tail);
        if (topPassages.length === 10) break;
    }

    return {
        pages: n,
        meanPairwise,
        medianClosest: median(closest),
        templateShare: mean(templateShare(sets)),
        uniqueFull: mean(uniq),
        uniqueShare8: s8.share,
        uniqueWords8: s8.words,
        band: bandOf(meanPairwise, s8.words, opts.bands),
        topPassages,
        worst: [...perPage].sort((a, b) => b.mean - a.mean).slice(0, 20),
        perPage,
    };
}

export type OtherPage = { id: string; path?: string; set: Set<string> };
export type SharedPassage = { text: string; count: number };
export type AgainstScore = { words: number; mean: number; closest: number; closestId: string | null; closestPath?: string; passages: SharedPassage[] };

/** One page's figures against the other pages of its cluster: the same numbers
 *  `scoreCluster` gives that page (mean overlap, closest sibling), for a text that
 *  may not be the one the scan saw. `passages` are runs of words (6 or more) that
 *  sit on at least one other page, longest first; a masked word shows as "[place]".
 *  Used by the editor badge, Plagiarism and Content Quality. */
export function scoreAgainst(w: string[], others: OtherPage[], maxPassages = 10): AgainstScore {
    const mine = shingles(w);
    let sum = 0;
    let closest = 0;
    let best: OtherPage | undefined;
    for (const o of others) {
        const v = overlap(mine, o.set);
        sum += v;
        if (v > closest) { closest = v; best = o; }
    }
    const df = new Map<string, number>();
    for (const o of others) for (const s of o.set) if (mine.has(s)) df.set(s, (df.get(s) ?? 0) + 1);
    const runs: SharedPassage[] = [];
    let start = -1;
    let end = 0;
    let count = 0;
    const flush = () => {
        if (start >= 0) runs.push({ text: w.slice(start, end).map((x) => (x === MASK_TOKEN ? "[place]" : x)).join(" "), count });
        start = -1;
    };
    for (let i = 0; i + SHINGLE <= w.length; i++) {
        const c = df.get(w.slice(i, i + SHINGLE).join(" ")) ?? 0;
        if (!c) { flush(); continue; }
        if (start < 0) { start = i; count = c; } else count = Math.max(count, c);
        end = i + SHINGLE;
    }
    flush();
    runs.sort((a, b) => b.text.length - a.text.length);
    return { words: w.length, mean: others.length ? sum / others.length : 0, closest, closestId: best?.id ?? null, closestPath: best?.path, passages: runs.slice(0, maxPassages) };
}
