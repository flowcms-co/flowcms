// AI Readiness maths: pure functions over what the crawl already read from each
// page. Every share is `null` ("Not measured") when nothing backs it.

export type LdNode = Record<string, unknown>;

/** Every JSON-LD node that has an @type, however deeply nested (@graph, arrays,
 *  mainEntity, hasPart, provider, ...). */
export function ldNodes(json: unknown, out: LdNode[] = [], depth = 0): LdNode[] {
    if (!json || typeof json !== "object" || depth > 12) return out;
    if (Array.isArray(json)) {
        json.forEach((j) => ldNodes(j, out, depth + 1));
        return out;
    }
    const node = json as LdNode;
    if (node["@type"]) out.push(node);
    for (const v of Object.values(node)) ldNodes(v, out, depth + 1);
    return out;
}

const typesOf = (n: LdNode) => ([] as unknown[]).concat(n["@type"] as unknown).map(String);
const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "");
const ORG = /^(Organization|Corporation|LocalBusiness|.+Business|Store|ProfessionalService|Plumber|Electrician|Locksmith|RoofingContractor|GeneralContractor|HousePainter)$/;
const ARTICLE = /^(Article|BlogPosting|NewsArticle)$/;

/** Entity signals of one page: does it carry an organisation with logo and sameAs,
 *  and, where it is a Service or Article page, the extra field that page type needs. */
export type EntitySignals = { org: boolean; ok: boolean };
export function entitySignals(nodes: LdNode[]): EntitySignals {
    const org = nodes.some((n) => typesOf(n).some((t) => ORG.test(t)) && has(n.logo) && has(n.sameAs));
    const service = nodes.filter((n) => typesOf(n).includes("Service"));
    const article = nodes.filter((n) => typesOf(n).some((t) => ARTICLE.test(t)));
    const serviceOk = service.every((n) => has(n.areaServed) || has(n.provider));
    const articleOk = article.every((n) => has(n.author));
    return { org, ok: org && serviceOk && articleOk };
}

export type Share = { value: number | null; n: number; of: number };
const share = (n: number, of: number): Share => ({ value: of ? Math.round((n / of) * 100) : null, n, of });

export type SampledPage = {
    path: string;
    canonicalHref?: string;
    indexable: boolean;
    ldTypes: string[];
    entity?: EntitySignals;
};

const norm = (p: string) => (p.split(/[?#]/)[0].replace(/\/+$/, "") || "/").toLowerCase();

/** Tag, category, author and paginated listing URLs: they list pages, they are not
 *  pages that answer a question. */
export const isListingPath = (path: string) => /\/(tags?|categories|category|topics?|authors?|archive)(\/|$)/i.test(path) || /\/page\/\d+\/?$/i.test(path) || /[?&]page=\d+/i.test(path);

/** The pages a coverage share is measured over: indexable, not a listing page, each
 *  URL once (a page reached through several URLs counts once, by canonical). */
export function countedPages<T extends SampledPage>(pages: T[], site?: string): T[] {
    const seen = new Set<string>();
    return pages.filter((p) => {
        if (!p.indexable || isListingPath(p.path)) return false;
        let key = norm(p.path);
        try { if (p.canonicalHref) key = norm(new URL(p.canonicalHref, `https://${site ?? "x.test"}${p.path}`).pathname); } catch { /* keep path */ }
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

export const schemaCoverage = (counted: SampledPage[]): Share => share(counted.filter((p) => p.ldTypes.length > 0).length, counted.length);
export const faqCoverage = (counted: SampledPage[]): Share => share(counted.filter((p) => p.ldTypes.some((t) => /^FAQPage$/i.test(t))).length, counted.length);
export const entityCoverage = (counted: SampledPage[]): Share => share(counted.filter((p) => p.entity?.ok).length, counted.length);

/** Share of counted pages with at least 3 internal links to other pages that are not
 *  known to be noindex (only the sampled pages' indexability is known). A page whose
 *  links were not read is left out of both sides. */
export function internalLinkCoverage(counted: SampledPage[], all: SampledPage[], linksByPath: Record<string, string[]>): Share {
    const blocked = new Set(all.filter((p) => !p.indexable).map((p) => norm(p.path)));
    const read = counted.filter((p) => linksByPath[p.path] ?? linksByPath[norm(p.path)]);
    const good = read.filter((p) => {
        const targets = new Set((linksByPath[p.path] ?? linksByPath[norm(p.path)] ?? []).map(norm));
        targets.delete(norm(p.path));
        return [...targets].filter((t) => !blocked.has(t)).length >= 3;
    });
    return share(good.length, read.length);
}

/** Interleave by page type so one type with thousands of pages cannot fill the sample. */
export function spreadByType<T extends { typeId: string }>(items: T[]): T[] {
    const by = new Map<string, T[]>();
    for (const i of items) by.set(i.typeId, [...(by.get(i.typeId) ?? []), i]);
    const lists = [...by.values()];
    const out: T[] = [];
    for (let i = 0; out.length < items.length; i++) for (const l of lists) if (i < l.length) out.push(l[i]);
    return out;
}

export function readiness(pages: SampledPage[], linksByPath: Record<string, string[]>, sitemapUrls: number | null, site?: string) {
    const counted = countedPages(pages, site);
    return {
        fetched: pages.length,
        counted: counted.length,
        sitemapUrls,
        schema: schemaCoverage(counted),
        faq: faqCoverage(counted),
        entity: entityCoverage(counted),
        internal: internalLinkCoverage(counted, pages, linksByPath),
    };
}
