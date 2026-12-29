import { stripTags } from "@flowcms/shared";
import { linkableHtml, maskProtected, type LinkSpec } from "./link-edit";
import { buildLinkTargets, isLinkable, MAX_PHRASE_WORDS, type Indexing, type LinkTarget, type NeverLink, type PhraseKind } from "./link-targets";

/**
 * Site-wide link opportunities (v2), on the same target index as Link Assist.
 * - `phrase`: a page names another page's phrase in plain text without linking to it.
 * - `hub` / `to-hub`: a hub page misses a link to a sub-page, or a sub-page misses its hub. The hub of a
 *   page is the published page at its parent path (`/water-damage` for `/water-damage/lodi`).
 * - `sibling`: the same place across two hubs (`/water-damage/lodi` and `/mold/lodi`).
 * Matching goes through a phrase index (one pass per page), so every page is covered: no page cap.
 * ponytail: hubs come from paths. SimilarityRule hub fields would need SimilarityService here, which depends on SeoService.
 */
export type LinkKind = "phrase" | "hub" | "to-hub" | "sibling";
export type Candidate = { targetId: string; targetTitle: string; targetUrl: string; kind: LinkKind };
export type LinkOpportunity = Candidate & {
    sourceId: string;
    sourceTitle: string;
    sourcePath: string;
    /** The text to link, empty for a structural link the page has no phrase for (added by hand). */
    anchor: string;
    snippet: string;
    /** Up to 5 targets for this phrase, best first; the top one is also the fields above. */
    candidates: Candidate[];
};
export type Orphan = { id: string; path: string; title: string };
export type LinkPage = { id: string; path: string; title: string; data: Record<string, unknown>; linkSpec?: LinkSpec[] } & Indexing;
export type LinkScanOptions = {
    impressions?: Map<string, number>;
    never?: NeverLink;
    /** Most phrase suggestions per page (the Link Assist density setting); default 5. */
    maxLinks?: number;
    /** Paths the site layout links from every page (navigation, footer): they are not orphans and need no structural link. */
    layoutPaths?: Iterable<string>;
    /** Host of the public site, so absolute links to it count as internal. */
    siteHost?: string | null;
    /** A headless site renders its own layout links (hub city lists, hub links on city pages), which CMS text does not show. */
    headless?: boolean;
    /** Internal paths each crawled page really links to, by page path. */
    renderedLinks?: Map<string, Set<string>>;
    /** `source>target` pairs the reviewer dismissed: they are left out and returned in `hidden`. */
    dismissed?: Set<string>;
};
/** A dismissed pair, kept so the page can offer to restore it. */
export type HiddenLink = { sourceId: string; sourceTitle: string; sourcePath: string; targetId: string; targetTitle: string; targetUrl: string; anchor: string };

export const MAX_CANDIDATES = 5;
const PER_SOURCE = 5;
const PER_SOURCE_STRUCTURAL = 50;
const MAX_TOTAL = 2000;
const WEIGHT: Record<LinkKind, number> = { "to-hub": 0, hub: 1, sibling: 2, phrase: 3 };
/** Time slice: a long pass hands the event loop back after this many milliseconds. */
const SLICE_MS = 15;
const PHRASE_RANK: Record<PhraseKind, number> = { keyword: 0, title: 1, phrase: 2 };

export const norm = (p: string) => (p.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1") || "/").toLowerCase();
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
/** Words of a text with their offsets. */
const words = (t: string) => [...t.matchAll(WORD)].map((m) => ({ w: m[0].toLowerCase(), start: m.index!, end: m.index! + m[0].length }));
const parentOf = (path: string) => { const i = path.lastIndexOf("/"); return i > 0 ? path.slice(0, i) : ""; };
const lastSeg = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Internal paths a page's HTML links to. */
export function linkedPaths(htmls: string[], siteHost?: string | null): Set<string> {
    const out = new Set<string>();
    for (const h of htmls) {
        for (const m of h.matchAll(/href\s*=\s*["']([^"']*)["']/gi)) {
            const v = m[1].trim();
            if (v.startsWith("/") && !v.startsWith("//")) out.add(norm(v));
            else if (siteHost && /^https?:\/\//i.test(v)) {
                try { const u = new URL(v); if (u.host.toLowerCase() === siteHost.toLowerCase()) out.add(norm(u.pathname)); } catch { /* not a URL */ }
            }
        }
    }
    return out;
}

/** Pages scanned between two yields to the event loop, so a big site never blocks other requests. */
const tick = () => new Promise<void>((r) => setImmediate(r));
/** A yield that costs nothing until SLICE_MS have passed since the last one. */
const slicer = () => { let at = Date.now(); return async () => { if (Date.now() - at >= SLICE_MS) { await tick(); at = Date.now(); } }; };

export async function findLinkOpportunities(pages: LinkPage[], opts: LinkScanOptions = {}): Promise<{ opportunities: LinkOpportunity[]; orphans: Orphan[]; unchecked: number; pages: number; total: number; hidden: HiddenLink[] }> {
    const targets = buildLinkTargets(pages, opts.impressions ?? new Map(), opts.never ?? {});
    const byId = new Map(targets.map((t) => [t.id, t]));
    const layout = new Set([...(opts.layoutPaths ?? [])].map(norm));

    // What each page links to now, and how many CMS pages link to each page.
    const rendered = new Map([...(opts.renderedLinks ?? [])].map(([k, v]) => [norm(k), v]));
    const htmlOf = new Map<string, string[]>();
    // A page's known outbound links: its CMS text plus what its crawled HTML really links to.
    const linksOf = new Map<string, Set<string>>();
    const slice = slicer();
    for (const p of pages) {
        await slice();
        const h = linkableHtml(p.data);
        // Phrases are only offered where a link would show.
        htmlOf.set(p.id, p.linkSpec ? linkableHtml(p.data, p.linkSpec) : h);
        linksOf.set(p.id, new Set([...linkedPaths(h, opts.siteHost), ...(rendered.get(norm(p.path)) ?? [])]));
    }
    const crawled = (id: string) => !!byPath(id) && rendered.has(norm(byPath(id)));
    const pathOf = new Map(pages.map((p) => [norm(p.path), p.id]));
    const pathById = new Map(pages.map((p) => [p.id, p.path]));
    const byPath = (id: string) => pathById.get(id) ?? "";
    const inbound = new Map<string, number>();
    for (const p of pages) for (const l of linksOf.get(p.id)!) { const id = pathOf.get(l); if (id && id !== p.id) inbound.set(id, (inbound.get(id) ?? 0) + 1); }

    // Hubs by path, and the kind of link between two pages.
    const hubOf = new Map<string, string>();
    for (const p of pages) { const par = parentOf(norm(p.path)); const h = par ? pathOf.get(par) : undefined; if (h && h !== p.id) hubOf.set(p.id, h); }
    const kindOf = (s: string, t: string): LinkKind => {
        if (hubOf.get(t) === s) return "hub";
        if (hubOf.get(s) === t) return "to-hub";
        const sp = byId.get(s)?.path, tp = byId.get(t)?.path;
        if (sp && tp && hubOf.has(s) && hubOf.has(t) && hubOf.get(s) !== hubOf.get(t) && lastSeg(norm(sp)) === lastSeg(norm(tp))) return "sibling";
        return "phrase";
    };
    const cand = (s: string, t: LinkTarget): Candidate => ({ targetId: t.id, targetTitle: t.title, targetUrl: t.path, kind: kindOf(s, t.id) });

    // Phrase index: lowercase word sequence -> the targets that use it.
    const index = new Map<string, { t: LinkTarget; kind: PhraseKind }[]>();
    for (const t of targets) {
        await slice();
        for (const ph of t.phrases) {
            const key = words(ph.text).map((x) => x.w).join(" ");
            (index.get(key) ?? index.set(key, []).get(key)!).push({ t, kind: ph.kind });
        }
    }

    const opps: LinkOpportunity[] = [];
    const paired = new Set<string>();
    const title = new Map(pages.map((p) => [p.id, p.title]));
    // Best first. Worked out once per opportunity, not on every comparison.
    const imp = (o: LinkOpportunity) => byId.get(o.targetId)?.impressions ?? 0;
    const order = (list: LinkOpportunity[]) => {
        const keyed = list.map((o) => ({ o, w: WEIGHT[o.kind], a: o.anchor.length, i: imp(o), k: o.sourceId + o.targetId }));
        keyed.sort((a, b) => a.w - b.w || b.a - a.a || b.i - a.i || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
        return keyed.map((x) => x.o);
    };
    const perPage = opts.maxLinks ?? PER_SOURCE;
    const isStructural = (o: LinkOpportunity) => o.kind === "hub" || o.kind === "to-hub";
    for (const p of pages) {
        await slice();
        const firstOfPage = opps.length;
        const linked = linksOf.get(p.id)!;
        const used = new Set<string>();
        for (const html of htmlOf.get(p.id)!) {
            // Only unlinked text: an existing link is never offered again.
            const text = stripTags(maskProtected(html).replace(/&nbsp;/g, " "));
            const ws = words(text);
            const found: { from: number; to: number; n: number; key: string }[] = [];
            for (let i = 0; i < ws.length; i++) {
                for (let n = 2; n <= MAX_PHRASE_WORDS && i + n <= ws.length; n++) {
                    const key = ws.slice(i, i + n).map((x) => x.w).join(" ");
                    if (!index.has(key)) continue;
                    // The apply step needs plain whitespace between the words.
                    let ok = true;
                    for (let j = i; j < i + n - 1 && ok; j++) ok = /^\s+$/.test(text.slice(ws[j].end, ws[j + 1].start));
                    if (ok) found.push({ from: ws[i].start, to: ws[i + n - 1].end, n, key });
                }
            }
            // Longest phrase first; overlapping shorter ones are dropped.
            found.sort((a, b) => b.n - a.n || a.from - b.from);
            const taken: [number, number][] = [];
            for (const f of found) {
                await slice(); // a page can match hundreds of phrases
                if (taken.some(([a, b]) => f.from < b && f.to > a)) continue;
                const best = new Map<string, { t: LinkTarget; kind: PhraseKind }>();
                let seen = 0;
                for (const e of index.get(f.key)!) {
                    if (++seen % 256 === 0) await slice(); // a phrase can be shared by thousands of pages
                    if (e.t.id === p.id || used.has(e.t.id) || linked.has(norm(e.t.path))) continue;
                    const cur = best.get(e.t.id);
                    if (!cur || PHRASE_RANK[e.kind] < PHRASE_RANK[cur.kind]) best.set(e.t.id, e);
                }
                // The best MAX_CANDIDATES, kept as they are found: the same ones a full sort and slice would give.
                const first = (a: { e: { t: LinkTarget; kind: PhraseKind }; c: Candidate }, b: typeof a) => WEIGHT[a.c.kind] - WEIGHT[b.c.kind] || PHRASE_RANK[a.e.kind] - PHRASE_RANK[b.e.kind] || b.e.t.impressions - a.e.t.impressions || (a.e.t.id < b.e.t.id ? -1 : 1);
                const ranked: { e: { t: LinkTarget; kind: PhraseKind }; c: Candidate }[] = [];
                for (const e of best.values()) {
                    if (++seen % 256 === 0) await slice();
                    const item = { e, c: cand(p.id, e.t) };
                    let at = ranked.length;
                    while (at > 0 && first(item, ranked[at - 1]) < 0) at--;
                    if (at < MAX_CANDIDATES) { ranked.splice(at, 0, item); if (ranked.length > MAX_CANDIDATES) ranked.pop(); }
                }
                if (!ranked.length) continue;
                taken.push([f.from, f.to]);
                for (const r of ranked) paired.add(`${p.id}|${r.c.targetId}`);
                used.add(ranked[0].c.targetId);
                const from = Math.max(0, f.from - 40);
                const candidates = ranked.map((r) => r.c);
                opps.push({
                    ...candidates[0],
                    sourceId: p.id,
                    sourceTitle: title.get(p.id) ?? "",
                    sourcePath: p.path,
                    anchor: text.slice(f.from, f.to),
                    snippet: (from > 0 ? "…" : "") + text.slice(from, f.to + 40).trim() + "…",
                    candidates,
                });
            }
        }
        // Only a page's best few can survive the per-page caps below, so the rest are dropped now
        // (the same total order, so the same survivors). Not with dismissed pairs: a dismissal
        // removes an opportunity and the next one takes its place.
        if (!opts.dismissed?.size && opps.length - firstOfPage > perPage) {
            const mine = order(opps.splice(firstOfPage));
            let plain = 0, structural = 0;
            for (const o of mine) if (isStructural(o) ? structural++ < PER_SOURCE_STRUCTURAL : plain++ < perPage) opps.push(o);
        }
    }

    // Structural links with no phrase on the page: the page needs the link added by hand.
    const manual = (s: string, t: LinkTarget, kind: LinkKind) => {
        // On a headless site the layout links are only known for crawled pages; the rest are not guessed.
        if (opts.headless && !crawled(s)) return;
        if (paired.has(`${s}|${t.id}`) || linksOf.get(s)!.has(norm(t.path)) || layout.has(norm(t.path))) return;
        const c = { targetId: t.id, targetTitle: t.title, targetUrl: t.path, kind };
        opps.push({ ...c, sourceId: s, sourceTitle: title.get(s) ?? "", sourcePath: pathById.get(s) ?? "", anchor: "", snippet: "", candidates: [c] });
    };
    for (const [m, h] of hubOf) {
        const member = byId.get(m), hub = byId.get(h);
        if (hub && member) { manual(h, member, "hub"); manual(m, hub, "to-hub"); }
    }

    // Dismissed pairs: dropped from each opportunity's candidates (the next candidate takes over), kept in `hidden`.
    const hidden: HiddenLink[] = [];
    const dis = opts.dismissed;
    if (dis?.size) {
        for (let i = opps.length - 1; i >= 0; i--) {
            const o = opps[i];
            const gone = o.candidates.filter((c) => dis.has(`${o.sourceId}>${c.targetId}`));
            if (!gone.length) continue;
            for (const c of gone) hidden.push({ sourceId: o.sourceId, sourceTitle: o.sourceTitle, sourcePath: o.sourcePath, targetId: c.targetId, targetTitle: c.targetTitle, targetUrl: c.targetUrl, anchor: o.anchor });
            const left = o.candidates.filter((c) => !dis.has(`${o.sourceId}>${c.targetId}`));
            if (!left.length) opps.splice(i, 1);
            else opps[i] = { ...o, ...left[0], candidates: left };
        }
    }

    // Best first, then the per-page and overall caps.
    const sorted = order(opps);
    opps.length = 0;
    for (const o of sorted) opps.push(o);
    const perSource = new Map<string, number>();
    const limited: LinkOpportunity[] = [];
    for (const o of opps) {
        const structural = isStructural(o);
        const key = `${o.sourceId}|${structural}`;
        const n = perSource.get(key) ?? 0;
        if (n >= (structural ? PER_SOURCE_STRUCTURAL : perPage)) continue;
        perSource.set(key, n + 1);
        limited.push(o);
        if (limited.length >= MAX_TOTAL) break;
    }

    // Indexable pages no CMS page links to and the layout does not link either.
    // Headless: a page with a hub is judged only when that hub was crawled (its layout lists sub-pages the home
    // page never does); a page without a hub is judged by the crawled home page.
    const homeId = pages.find((p) => p.path === "/")?.id ?? "";
    const checkable = (id: string) => !opts.headless || (hubOf.has(id) ? crawled(hubOf.get(id)!) : crawled(homeId));
    const unchecked = opts.headless ? pages.filter((p) => !crawled(p.id) && !checkable(p.id)).length : 0;
    const orphans = pages
        .filter((p) => p.path !== "/" && isLinkable(p) && !inbound.has(p.id) && !layout.has(norm(p.path)) && checkable(p.id))
        .map((p) => ({ id: p.id, path: p.path, title: p.title }))
        .sort((a, b) => (opts.impressions?.get(b.path) ?? 0) - (opts.impressions?.get(a.path) ?? 0) || (a.path < b.path ? -1 : 1));
    return { opportunities: limited, orphans, unchecked, pages: pages.length, total: pages.length, hidden };
}
