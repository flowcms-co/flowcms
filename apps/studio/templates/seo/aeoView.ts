// What the AI Readiness and What's Limiting cards show. A number is only ever one
// the crawl or the scan measured; anything else is null ("Not measured").

export type Share = { value: number | null; n: number; of: number };
export type ReadinessResp = { fetched: number; counted: number; sitemapUrls: number | null; schema: Share; faq: Share; entity: Share; internal: Share };

const WHAT: Record<string, string> = {
    schema: "Share of sampled indexable pages with any JSON-LD.",
    faq: "Share of sampled indexable pages (tag and listing pages left out) with FAQPage JSON-LD.",
    entity: "Share of sampled indexable pages whose JSON-LD has an Organization or LocalBusiness with logo and sameAs; Service pages also need areaServed or provider, Article pages an author.",
    internal: "Share of sampled indexable pages with at least 3 internal links to other indexable pages.",
};
const ROWS = [
    { key: "schema", label: "Schema Coverage", color: "#10A37F" },
    { key: "faq", label: "FAQ Coverage", color: "#5436DA" },
    { key: "entity", label: "Entity Coverage", color: "#4285F4" },
    { key: "internal", label: "Internal Linking", color: "#F5A623" },
] as const;

export function readinessRows(r: ReadinessResp | null | undefined) {
    return ROWS.map((row) => {
        const s = r?.[row.key];
        return { ...row, value: s && s.value !== null ? s.value : null, definition: WHAT[row.key], basis: s && s.of ? `${s.n} of ${s.of} pages` : "" };
    });
}

/** "N of M pages sampled (of S in sitemap)": N counted in the shares, M fetched. */
export function sampleLine(r: ReadinessResp | null | undefined): string | null {
    if (!r || !r.fetched) return null;
    return `${r.counted} of ${r.fetched} pages sampled${r.sitemapUrls ? ` (of ${r.sitemapUrls} in sitemap)` : ""}`;
}

export function agoLabel(iso: string | null | undefined, now = Date.now()): string {
    const t = Date.parse(iso ?? "");
    if (Number.isNaN(t)) return "not yet run";
    const m = Math.max(0, Math.round((now - t) / 60_000));
    if (m < 2) return "just now";
    if (m < 60) return `${m} minutes ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} ${h === 1 ? "hour" : "hours"} ago`;
    return `${Math.round(h / 24)} days ago`;
}

type Group = { key: string; count: number; pages?: { url: string | null }[] };
export type Limiting = { label: string; count: number; warning: boolean; color: string; href: string };

const STRUCTURE = ["H1_MISSING", "H1_MULTIPLE", "HEADING_SKIP"];

/** Page counts from the full scan's issue groups. null = the scan has not loaded. */
export function limitingRows(groups: Group[] | null | undefined): Limiting[] | null {
    if (!groups) return null;
    const count = (key: string) => groups.find((g) => g.key === key)?.count ?? 0;
    const urls = new Set(groups.filter((g) => STRUCTURE.includes(g.key)).flatMap((g) => (g.pages ?? []).map((p) => p.url ?? "")));
    const structure = urls.size || groups.filter((g) => STRUCTURE.includes(g.key)).reduce((s, g) => s + g.count, 0);
    // The optimizer has no issue filter yet, so every row opens it.
    const href = "/seo/optimizer";
    return [
        { label: "Pages missing FAQ schema", count: count("SCHEMA_FAQ_MISSING"), warning: true, color: "#F5A623", href },
        { label: "Pages missing article schema", count: count("SCHEMA_ARTICLE_MISSING"), warning: true, color: "#F5A623", href },
        { label: "Pages with heading structure issues", count: structure, warning: false, color: "#6C5CE7", href },
    ];
}
