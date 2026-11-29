
// Lives here, not in similarity.service: that file imports SeoService, which imports this one (a cycle Nest cannot resolve).
export const isNoindex = (d: Record<string, unknown> | null | undefined) => !!d && (d.allowIndexing === false || d.noindex === true || /noindex/i.test(String(d.robots ?? "")));

/** What a page says about being found, from its content type and the crawl. Absent means unknown, which does not exclude. */
export type Indexing = { noindexIntended?: boolean; indexable?: boolean; isPage?: boolean; status?: string };
/** Whether a page may be linked to: a published page of a page type, not noindex by its own data, its type (`noindexIntended`) or what the crawl saw (`indexable === false`). The one filter for the target index, the link finder and its orphan list. */
export const isLinkable = (p: { data: Record<string, unknown> } & Indexing): boolean =>
    !isNoindex(p.data) && p.noindexIntended !== true && p.indexable !== false && p.isPage !== false && (p.status === undefined || p.status === "PUBLISHED");

/** Where a phrase came from, best first: the focus keyword, the title, the editor's own "Link phrases". */
export type PhraseKind = "keyword" | "title" | "phrase";
export type LinkTarget = { id: string; path: string; title: string; impressions: number; phrases: { text: string; kind: PhraseKind }[] };
type PageLike = { id: string; path: string; data: Record<string, unknown> } & Indexing;
/** Entries or paths the workspace never links to (the Enterprise never-link list; slice 6 stores it). */
export type NeverLink = { ids?: Iterable<string>; paths?: Iterable<string> };

/** Template tokens like "{City:Near You}" are not part of a name. */
const tidy = (t: string) => t.replace(/\s*\{[^}]*\}/g, "").replace(/\s+/g, " ").trim();
const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).filter((x): x is string => typeof x === "string");
export const MAX_PHRASE_WORDS = 6;
const MAX_LINK_PHRASES = 5;

/**
 * The target index behind Link Assist: every published, indexable page at its routed path with the
 * phrases a writer might use for it. Phrases are 2 to 6 words; noindex pages and never-link pages are left out.
 * ponytail: the derived service-name phrase for city pages is read from `serviceName` when a page has it;
 * resolving it through the service reference comes with the structural links in slice 5.
 */
export function buildLinkTargets(pages: PageLike[], impressions: Map<string, number> = new Map(), never: NeverLink = {}): LinkTarget[] {
    const neverIds = new Set(never.ids ?? []);
    const key = (x: string) => (x.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1") || "/").toLowerCase();
    const neverPaths = new Set([...(never.paths ?? [])].map(key));
    const out: LinkTarget[] = [];
    for (const p of pages) {
        if (p.path === "/" || !isLinkable(p) || p.data.neverLink === true || neverIds.has(p.id) || neverPaths.has(key(p.path))) continue;
        const d = p.data;
        const title = tidy(typeof d.title === "string" ? d.title : "");
        const found: { text: string; kind: PhraseKind }[] = [
            ...[...list(d.focusKeyword), ...list(d.keywords)].map((t) => ({ text: tidy(t), kind: "keyword" as const })),
            { text: title, kind: "title" as const },
            ...list(d.serviceName).map((t) => ({ text: tidy(t), kind: "title" as const })),
            ...list(d.linkPhrases).slice(0, MAX_LINK_PHRASES).map((t) => ({ text: tidy(t), kind: "phrase" as const })),
        ];
        const seen = new Set<string>();
        const phrases = found.filter((f) => {
            const n = f.text.split(/\s+/).length;
            const k = f.text.toLowerCase();
            if (!f.text || n < 2 || n > MAX_PHRASE_WORDS || seen.has(k)) return false;
            seen.add(k);
            return true;
        });
        if (!phrases.length) continue;
        out.push({ id: p.id, path: p.path, title: title || p.path, impressions: impressions.get(p.path) ?? 0, phrases });
    }
    return out;
}
