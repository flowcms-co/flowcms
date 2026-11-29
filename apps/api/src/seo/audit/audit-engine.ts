/**
 * Flow CMS — SEO audit engine (Phase 2, pure core).
 *
 * - L1 deterministic DETECTORS: take a structured page snapshot, return Findings
 *   (codes from the codebook). $0, run on every change + on a throttled drip.
 * - PRESENTATION layer: `renderFinding` expands a code into the readable
 *   label/explanation/fix/chart the customer sees. Same renderer for L1 + L2.
 * - ESCALATION: which findings warrant an AI (L2) pass.
 * - COMPACT bridge: `compactToFindings` turns the AI's tiny coded output into the
 *   same Finding shape, so both layers flow through one pipeline.
 * - CHANGE DETECTION: `contentHash` so unchanged pages never re-run.
 *
 * Pure — no Nest/Prisma/network. See docs/AI-AUTOMATION-PLAN.md.
 */

import type { SeoTask } from "../../ai/model-tiers";
import { MASK_TOKEN, decodeEntities, shingles, words as sharedWords } from "@flowcms/shared";
import { SEO_CODES, lookupCode, codesForTask, type Severity } from "./seo-codes";

export interface Finding {
    code: string;
    task: SeoTask;
    severity: Severity;
    /** Compact values that fill the codebook template + feed charts (e.g. {len:71}). */
    values?: Record<string, string | number>;
    /** Which element/field/url the finding is about. */
    ref?: string;
}

/** A structured snapshot of a page (parsed by L1 from managed content or a crawl). */
export interface PageInput {
    url?: string;
    metaTitle?: string;
    metaDescription?: string;
    focusKeyword?: string;
    headings?: { level: number; text: string }[];
    images?: { src: string; alt?: string | null }[];
    internalLinkCount?: number;
    /** Internal links in the content that carry rel="nofollow". */
    internalNofollow?: number;
    bodyText?: string;
    wordCount?: number;
    /** Parsed JSON-LD blocks (objects), or empty when none. */
    jsonLd?: Record<string, unknown>[];
    /** Pre-fetched Core Web Vitals (free PSI data). */
    vitals?: { lcpMs?: number; cls?: number; inpMs?: number };
    tech?: { redirectChain?: string[]; canonical?: string | null; noindex?: boolean; unreachable?: number };
    /** The title still holds a {token} the frontend fills in, so its length is unknown. */
    titleTemplated?: boolean;
    /** The description comes from somewhere else (a parent entry, or a live page that
     *  could not be read), so an empty own field is not "missing". */
    descriptionInherited?: boolean;
}

/** What the audit read from the rendered page at its public URL. */
export interface LiveFacts {
    status: number;
    title: string;
    description: string;
    canonical: string;
    noindex: boolean;
    ldTypes: string[];
    /** Validators from the last 200 response, for conditional requests. */
    etag?: string;
    lastModified?: string;
    /** Not fetched: filled in from a sample of the page's type (N of M pages). */
    inferred?: { sample: number; total: number };
    /** The sample could not tell how the title / description is built. */
    titleUnknown?: boolean;
    descriptionUnknown?: boolean;
    /** Only ever returned by a fetch, never stored: the run budget ended before the page could be read. */
    budgetSpent?: boolean;
}

/** One GSC/GA row (pre-fetched free data) for the analysis task. */
export interface GscRow {
    page: string;
    query?: string;
    ctr: number;
    ctrPrev?: number;
    position: number;
    positionPrev?: number;
}

// --- helpers ---
function mk(code: string, values?: Finding["values"], ref?: string): Finding {
    const c = SEO_CODES[code];
    return { code, task: c.task, severity: c.severity, values, ref };
}
function words(text?: string): number {
    return text ? text.trim().split(/\s+/).filter(Boolean).length : 0;
}

/** Flesch reading ease (higher = easier; < 50 is hard). Pure, no deps. */
export function fleschReadingEase(text: string): number {
    const sentences = (text.match(/[.!?]+/g) || []).length || 1;
    const wordList = text.trim().split(/\s+/).filter(Boolean);
    const wc = wordList.length || 1;
    const syllables = wordList.reduce((sum, w) => sum + countSyllables(w), 0) || 1;
    return Math.round(206.835 - 1.015 * (wc / sentences) - 84.6 * (syllables / wc));
}
function countSyllables(word: string): number {
    const w = word.toLowerCase().replace(/[^a-z]/g, "");
    if (w.length <= 3) return 1;
    const groups = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").match(/[aeiouy]{1,2}/g);
    return Math.max(1, groups ? groups.length : 1);
}

// --- L1 detectors (each pure: input -> Findings) ---

/** Deterministic meta trim: collapse whitespace, cut to <=max at a word boundary,
 *  strip dangling punctuation. Used for the inline "recommended" preview (no AI). */
export function trimMeta(s: string, max: number): string {
    const clean = s.replace(/\s+/g, " ").trim();
    if (clean.length <= max) return clean;
    let cut = clean.slice(0, max);
    const sp = cut.lastIndexOf(" ");
    if (sp > max * 0.6) cut = cut.slice(0, sp);
    return cut.replace(/[\s,;:.–—-]+$/, "").trim();
}

const KW_STOP = new Set("in the a an of for to and near me your my".split(" "));
/** ponytail: suffix stem (s, es, ed except after e, ing, then a trailing e), not a real stemmer. It joins
 *  cost/costs, flood/flooded/floods, damage/damages, but not business/businesses or
 *  irregular forms (flood/flooding is fine, leak/leaky is not). Swap in a stemmer lib if misses show up. */
const stem = (w: string) => {
    const r = w.replace(/(?:ing|(?<!e)ed|es|s)$/, "");
    return (r.length >= 3 ? r : w).replace(/(?<=..)e$/, "");
};
/** The words of `s` that carry meaning: decoded, lowercased, punctuation and stopwords dropped, stemmed. */
const kwWords = (s: string) =>
    decodeEntities(s).toLowerCase().replace(/['\u2019]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w && !KW_STOP.has(w)).map(stem);
/** Whether every meaningful word of `kw` is in `text`, in any order. The one matcher for keyword-in-X rules. */
export function hasKeyword(text: string, kw: string): boolean {
    const have = new Set(kwWords(text));
    return kwWords(kw).every((w) => have.has(w));
}

export function detectMeta(p: PageInput): Finding[] {
    const out: Finding[] = [];
    // Entities (`&#x27;`) are one character on the live page, so measure the decoded text.
    const t = decodeEntities(p.metaTitle ?? "").trim();
    if (!t) out.push(mk("META_TITLE_MISSING"));
    else if (!p.titleTemplated) {
        if (t.length > 60) out.push(mk("META_TITLE_LONG", { len: t.length, cur: t, rec: trimMeta(t, 60), recLen: trimMeta(t, 60).length }));
        else if (t.length < 30) out.push(mk("META_TITLE_SHORT", { len: t.length, cur: t }));
        if (p.focusKeyword && !hasKeyword(t, p.focusKeyword))
            out.push(mk("META_TITLE_NO_KEYWORD", { kw: p.focusKeyword, cur: t }));
    }
    const d = decodeEntities(p.metaDescription ?? "").trim();
    if (!d) { if (!p.descriptionInherited) out.push(mk("META_DESC_MISSING")); }
    else if (d.length > 160) out.push(mk("META_DESC_LONG", { len: d.length, cur: d, rec: trimMeta(d, 160), recLen: trimMeta(d, 160).length }));
    return out;
}

export function detectAltTags(p: PageInput): Finding[] {
    if (!p.images?.length) return [];
    const missing = p.images.filter((i) => !i.alt || !i.alt.trim());
    return missing.length ? [mk("IMG_ALT_MISSING", { count: missing.length, total: p.images.length })] : [];
}

export function detectSchema(p: PageInput): Finding[] {
    if (p.jsonLd === undefined) return []; // not crawled yet
    if (!p.jsonLd.length) return [mk("SCHEMA_MISSING")];
    const out: Finding[] = [];
    for (const block of p.jsonLd) {
        if (!block || typeof block !== "object" || !("@type" in block))
            out.push(mk("SCHEMA_INVALID", { f: "@type" }));
    }
    return out;
}

export function detectCwv(p: PageInput): Finding[] {
    const v = p.vitals;
    if (!v) return [];
    const out: Finding[] = [];
    if (v.lcpMs !== undefined) {
        if (v.lcpMs > 4000) out.push(mk("CWV_LCP_POOR", { lcp: v.lcpMs }));
        else if (v.lcpMs > 2500) out.push(mk("CWV_LCP_WARN", { lcp: v.lcpMs }));
    }
    if (v.cls !== undefined && v.cls > 0.1) out.push(mk("CWV_CLS_POOR", { cls: v.cls }));
    if (v.inpMs !== undefined && v.inpMs > 200) out.push(mk("CWV_INP_POOR", { inp: v.inpMs }));
    return out;
}

export function detectOnPage(p: PageInput): Finding[] {
    const out: Finding[] = [];
    const hs = p.headings ?? [];
    const h1s = hs.filter((h) => h.level === 1);
    if (hs.length) {
        if (h1s.length === 0) out.push(mk("H1_MISSING"));
        else if (h1s.length > 1) out.push(mk("H1_MULTIPLE", { count: h1s.length }));
        for (let i = 1; i < hs.length; i++) if (hs[i].level - hs[i - 1].level > 1) { out.push(mk("HEADING_SKIP")); break; }
    }
    const wc = p.wordCount ?? words(p.bodyText);
    if (wc > 0 && wc < 300) out.push(mk("THIN_CONTENT", { words: wc }));
    if (p.internalNofollow) out.push(mk("LINK_INTERNAL_NOFOLLOW", { count: p.internalNofollow }));
    if (p.bodyText && wc >= 40) {
        const ease = fleschReadingEase(p.bodyText);
        if (ease < 50) out.push(mk("READABILITY_HARD", { ease }));
    }
    return out;
}

export function detectTech(p: PageInput): Finding[] {
    const t = p.tech;
    if (!t) return [];
    const out: Finding[] = [];
    if (t.unreachable !== undefined) out.push(mk("TECH_PAGE_UNREACHABLE", { status: t.unreachable || "no response" }));
    if (t.noindex) out.push(mk("TECH_NOINDEX"));
    if (t.redirectChain && t.redirectChain.length > 1) out.push(mk("TECH_REDIRECT_CHAIN", { hops: t.redirectChain.length }));
    if (t.canonical === null) out.push(mk("TECH_CANONICAL_MISSING"));
    return out;
}

export function detectGsc(rows: GscRow[]): Finding[] {
    const out: Finding[] = [];
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.ctrPrev !== undefined && r.ctr < r.ctrPrev * 0.8 && r.ctrPrev > 0.01)
            out.push(mk("GSC_CTR_DROP", { page: i, delta: Math.round((r.ctr - r.ctrPrev) * 1000) / 10 }, r.page));
        if (r.positionPrev !== undefined && r.position > r.positionPrev + 3)
            out.push(mk("GSC_POSITION_DROP", { page: i, from: r.positionPrev, to: r.position }, r.page));
        if (r.position >= 11 && r.position <= 20)
            out.push(mk("GSC_STRIKING_DISTANCE", { page: i, pos: r.position }, r.page));
    }
    return out;
}

/** Run every applicable structural detector over a page snapshot (no GSC; that's row-based). */
export function auditPage(p: PageInput): Finding[] {
    return [
        ...detectMeta(p),
        ...detectAltTags(p),
        ...detectSchema(p),
        ...detectCwv(p),
        ...detectOnPage(p),
        ...detectTech(p),
    ];
}

// --- cross-page duplicate / self-plagiarism (site-scope; needs all pages) ---

/** Pages outside every similarity cluster whose body overlaps another page on the site
 *  (self-plagiarism): the shared engine's 6-word shingles, the share of a page's
 *  shingles found on its closest other page. `pages` is every page compared; `skip`
 *  holds the ids that are in a cluster (they get one cluster finding instead). */
export function closestDuplicates(
    pages: { id: string; title: string; url?: string; text: string }[],
    skip: Set<string>,
    threshold = 0.25,
): { id: string; title: string; url?: string; similarity: number; otherTitle: string }[] {
    const MIN = 12; // too few shingles to judge
    const sets = pages.map((p) => shingleSet(p.text));
    // Inverted index: a page only overlaps the pages that share a shingle with it.
    const index = new Map<string, number[]>();
    sets.forEach((set, j) => {
        if (set.size < MIN) return;
        for (const sh of set) { const l = index.get(sh); if (l) l.push(j); else index.set(sh, [j]); }
    });
    const out: { id: string; title: string; url?: string; similarity: number; otherTitle: string }[] = [];
    for (let i = 0; i < pages.length; i++) {
        if (skip.has(pages[i].id) || sets[i].size < MIN) continue;
        const shared = new Map<number, number>();
        for (const sh of sets[i]) for (const j of index.get(sh) ?? []) if (j !== i) shared.set(j, (shared.get(j) ?? 0) + 1);
        // Highest overlap, the lowest index on a tie (as the all-pairs scan picked).
        let best = 0;
        let bestJ = -1;
        for (const [j, n] of shared) {
            const sim = n / sets[i].size;
            if (sim > best || (sim === best && sim > 0 && j < bestJ)) { best = sim; bestJ = j; }
        }
        if (best >= threshold && bestJ >= 0) out.push({ id: pages[i].id, title: pages[i].title, url: pages[i].url, similarity: Math.round(best * 100), otherTitle: pages[bestJ].title });
    }
    return out;
}

/** A page body's shingles, kept by text so a rebuild does not shingle an unchanged page again. */
const SHINGLE_MEMO = new Map<string, Set<string>>();
function shingleSet(text: string): Set<string> {
    const hit = SHINGLE_MEMO.get(text);
    if (hit) return hit;
    const set = shingles(sharedWords(text));
    // ponytail: oldest-first eviction at 1,000 bodies; the duplicate check compares at most 400 pages.
    if (SHINGLE_MEMO.size >= 1000) SHINGLE_MEMO.delete(SHINGLE_MEMO.keys().next().value!);
    SHINGLE_MEMO.set(text, set);
    return set;
}

/** Cluster pages whose titles target the same topic (content cannibalization) when
 *  there is no focus keyword / GSC data to rely on. Significant-token Jaccard. Pure.
 *  Template tokens ("{City:Near You}") and each page's own `mask` terms (its place
 *  names) are dropped first. Pages that share a `groups` entry (one similarity
 *  cluster, with its hub) are location variants by design and never join. */
const TITLE_STOP = new Set("a an the and or for to of in on with your our how what why best top guide tips ways vs 2023 2024 2025 2026 new ultimate complete".split(" "));
export const stripTokens = (s: string) => s.replace(/\{[^}]*\}/g, " ");
/** Lower-cased words of `s` with template tokens and mask terms removed. */
export const unmasked = (s: string, mask: string[] = []) => sharedWords(stripTokens(s), mask).filter((w) => w !== MASK_TOKEN);
type TitlePage = { id: string; title: string; url?: string; mask?: string[]; groups?: string[] };
export function clusterSimilarTitles(
    pages: TitlePage[],
    threshold = 0.6,
): { keyword: string; pages: TitlePage[] }[] {
    const tokens = pages.map((p) => new Set(unmasked(p.title, p.mask).filter((w) => w.length > 2 && !TITLE_STOP.has(w))));
    const sameGroup = (a: TitlePage, b: TitlePage) => !!a.groups?.some((g) => b.groups?.includes(g));
    // Token index (prefix filter): two titles with Jaccard >= threshold must share one of
    // their rarest tokens, so only those pairs are compared, not every pair.
    const freq = new Map<string, number>();
    for (const t of tokens) for (const w of t) freq.set(w, (freq.get(w) ?? 0) + 1);
    const rarest = tokens.map((t) => [...t].sort((a, b) => freq.get(a)! - freq.get(b)! || (a < b ? -1 : 1)));
    const index = new Map<string, number[]>();
    rarest.forEach((ws, i) => {
        if (ws.length < 2) return;
        for (const w of ws.slice(0, ws.length - Math.ceil(threshold * ws.length - 1e-9) + 1)) { const l = index.get(w); if (l) l.push(i); else index.set(w, [i]); }
    });
    const used = new Array(pages.length).fill(false);
    const clusters: { keyword: string; pages: TitlePage[] }[] = [];
    for (let i = 0; i < pages.length; i++) {
        if (used[i] || tokens[i].size < 2) continue;
        const near = new Set<number>();
        for (const w of rarest[i].slice(0, rarest[i].length - Math.ceil(threshold * rarest[i].length - 1e-9) + 1)) for (const j of index.get(w) ?? []) if (j > i) near.add(j);
        const group = [i];
        for (const j of [...near].sort((a, b) => a - b)) {
            if (used[j] || group.some((g) => sameGroup(pages[g], pages[j]))) continue;
            let shared = 0;
            for (const t of tokens[i]) if (tokens[j].has(t)) shared++;
            const jac = shared / new Set([...tokens[i], ...tokens[j]]).size;
            if (jac >= threshold) group.push(j);
        }
        if (group.length >= 2) {
            group.forEach((g) => (used[g] = true));
            const shared = [...tokens[i]].filter((t) => group.every((g) => tokens[g].has(t)));
            clusters.push({ keyword: (shared.length ? shared : [...tokens[i]]).slice(0, 3).join(" "), pages: group.map((g) => pages[g]) });
        }
    }
    return clusters;
}

// --- escalation (which findings deserve an AI pass) ---

export function shouldEscalate(f: Finding, minSeverity: Severity = 2): boolean {
    const c = lookupCode(f.code);
    return !!c && c.ai !== "none" && f.severity >= minSeverity;
}

/** Distinct SEO tasks that have at least one escalating finding (what to queue for AI). */
export function escalationTasks(findings: Finding[], minSeverity: Severity = 2): SeoTask[] {
    const set = new Set<SeoTask>();
    for (const f of findings) if (shouldEscalate(f, minSeverity)) set.add(f.task);
    return [...set];
}

// --- presentation layer (codes -> readable UI; the consumer never sees raw codes) ---

export interface RenderedFinding {
    code: string;
    task: SeoTask;
    severity: Severity;
    severityLabel: "Critical" | "Warning" | "Minor";
    label: string;
    explanation: string;
    fixHint: string;
    graphKey: string;
    ai: "fix" | "explain" | "none";
    values?: Finding["values"];
    ref?: string;
}

const SEVERITY_LABELS: Record<Severity, RenderedFinding["severityLabel"]> = { 3: "Critical", 2: "Warning", 1: "Minor" };

function interpolate(tpl: string, values?: Finding["values"]): string {
    if (!values) return tpl;
    return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m));
}

/** Expand a compact finding into the full, user-friendly object the UI renders. */
export function renderFinding(f: Finding): RenderedFinding | null {
    const c = lookupCode(f.code);
    if (!c) return null; // unknown code from a misbehaving model -> dropped
    return {
        code: c.code,
        task: c.task,
        severity: f.severity,
        severityLabel: SEVERITY_LABELS[f.severity],
        label: c.label,
        explanation: interpolate(c.explanation, f.values),
        fixHint: interpolate(c.fixHint, f.values),
        graphKey: c.graphKey,
        ai: c.ai,
        values: f.values,
        ref: f.ref,
    };
}

// --- compact AI output -> Findings (the L2 wire format) ---

/** The minimal shape the AI returns for an audit task: an array of coded issues. */
export interface CompactAuditOutput {
    issues: { c: string; s?: Severity; ref?: string; v?: Record<string, string | number> }[];
}

/** Convert the AI's compact coded output into Findings, dropping codes that don't
 *  belong to the task or aren't in the codebook (defends against a bad model). */
export function compactToFindings(task: SeoTask, output: CompactAuditOutput): Finding[] {
    const valid = new Set(codesForTask(task));
    const out: Finding[] = [];
    for (const it of output.issues ?? []) {
        if (!valid.has(it.c)) continue;
        const c = SEO_CODES[it.c];
        out.push({ code: it.c, task: c.task, severity: it.s ?? c.severity, values: it.v, ref: it.ref });
    }
    return out;
}

// --- change detection ---

/** Stable FNV-1a hash of the inputs that matter for an audit, so unchanged pages
 *  are skipped. Excludes volatile fields (e.g. crawl timestamps). */
export function contentHash(p: PageInput): string {
    const norm = JSON.stringify({
        t: p.metaTitle ?? "",
        d: p.metaDescription ?? "",
        k: p.focusKeyword ?? "",
        h: p.headings ?? [],
        i: (p.images ?? []).map((x) => [x.src, x.alt ?? ""]),
        l: p.internalLinkCount ?? 0,
        nf: p.internalNofollow ?? 0,
        b: p.bodyText ?? "",
        j: p.jsonLd ?? null,
        c: p.tech?.canonical ?? null,
        n: p.tech?.noindex ?? false,
        u: p.url ?? "",
        x: [p.tech?.unreachable ?? null, !!p.titleTemplated, !!p.descriptionInherited],
    });
    let h = 2166136261;
    for (let i = 0; i < norm.length; i++) {
        h ^= norm.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}
