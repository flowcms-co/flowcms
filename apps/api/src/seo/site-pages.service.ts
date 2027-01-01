import { getHeapStatistics } from "node:v8";
import { oneAtATime } from "../common/heavy-gate";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { entryPath, isPageType } from "../content/route-path";
import { fieldsOf } from "../content/entry-validation";
import { linkSpec, type LinkSpec } from "./link-edit";
import { placeholdersIn, resolvePlaceholders } from "../content/slug-pattern";
import { createHash } from "node:crypto";
import { decryptSecret } from "@flowcms/shared";
import { DEFAULT_RATE, LEARNED_TTL_MS, RATE_CEILING, RATE_START, clampRps, type Rate } from "./polite";

export type SitePage = {
    id: string;
    slug: string | null;
    locale: string;
    title: string;
    /** Site-relative path on the public site, from the type's page type and URL pattern. */
    path: string;
    typeId: string;
    /** The content type's page type ("blog", "service"…) and JSON-LD type, if set. */
    pageType: string | null;
    typeJsonLd: string | null;
    /** The type keeps its pages out of search on purpose, so noindex is not a warning. */
    noindexIntended: boolean;
    status?: string;
    publishedAt: Date | null;
    /** When anything this page is built from last changed: the entry, an entry it
     *  references, its content type (schema, URL pattern), or a component it uses. */
    changedAt: Date;
    data: Record<string, unknown>;
    /** Where the type lets a link show; only set on a `working` read (the link finder's). */
    linkSpec?: LinkSpec[];
};

const ID = /^c[a-z0-9]{20,}$/;
/** Entry ids referenced from an entry's top-level fields (single or multiple). */
const refIdsOf = (data: Record<string, unknown>): string[] =>
    Object.values(data).flatMap((v) => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && ID.test(x)));
/** apiIds of the reusable components a page uses: its type's component fields and
 *  the sections placed in its dynamic zones. */
const componentsOf = (schema: unknown, data: Record<string, unknown>): string[] => [
    ...(((schema as { fields?: { componentApiId?: string }[] } | null)?.fields ?? []).map((f) => f.componentApiId).filter((x): x is string => !!x)),
    ...Object.values(data).flatMap((v) => (Array.isArray(v) ? v : []).map((x) => (x as { __component?: unknown } | null)?.__component).filter((x): x is string => typeof x === "string")),
];

/** Which pages a capped check looks at, deterministically: most Search Console
 *  impressions first when that data exists, otherwise most recently published
 *  (ties broken by id). */
export function rankPages<T extends { id: string; path: string; publishedAt: Date | null }>(pages: T[], impressionsByPath: Map<string, number>): T[] {
    const imp = (p: T) => impressionsByPath.get(p.path) ?? impressionsByPath.get(`${p.path}/`) ?? 0;
    const byRecency = (a: T, b: T) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1);
    return [...pages].sort((a, b) => (impressionsByPath.size ? imp(b) - imp(a) : 0) || byRecency(a, b));
}

/** Most pages a whole-site calculation (link finder, audit, issue set) reads. A bigger site is checked
 *  on this many and the result says so: they would not fit in memory together. */
export const SITE_CAP = 20_000;
/** Fewest pages checked however long they are. */
const ROOM_MIN = 500;
/** How many pages of these types fit in a sixteenth of the memory this process may use, judged by the
 *  length of some of their bodies: 20,000 short pages, fewer long ones. */
export async function pageRoom(prisma: Pick<PrismaService, "$queryRaw">, workspaceId: string, counts: { typeId: string; size: number }[]): Promise<number> {
    const total = counts.reduce((t, c) => t + c.size, 0);
    if (total <= ROOM_MIN || !prisma.$queryRaw) return SITE_CAP;
    let length = 0;
    for (const c of counts) {
        const [row] = await prisma.$queryRaw<{ n: number | null }[]>`
            SELECT avg(length("data"::text) + COALESCE(length("draftData"::text), 0))::float8 AS "n"
            FROM (SELECT "data", "draftData" FROM "ContentEntry" WHERE "workspaceId" = ${workspaceId} AND "contentTypeId" = ${c.typeId} ORDER BY "id" DESC LIMIT 100) x`;
        length += (row?.n ?? 0) * c.size;
    }
    const room = getHeapStatistics().heap_size_limit / 16 / Math.max(1, length / total);
    return Math.max(ROOM_MIN, Math.min(SITE_CAP, Math.floor(room)));
}
/** `total` is set only when the site is bigger than SITE_CAP: how many published pages it really has. */
export type SitePages = SitePage[] & { total?: number };

/** Split `room` over groups of these sizes: small groups whole, the rest an equal share of what is left. */
export function shares<T>(groups: { key: T; size: number }[], room: number): Map<T, number> {
    const sorted = [...groups].sort((a, b) => a.size - b.size || (String(a.key) < String(b.key) ? -1 : 1));
    const out = new Map<T, number>();
    sorted.forEach((g, i) => {
        const n = Math.min(g.size, Math.floor(room / (sorted.length - i)));
        out.set(g.key, n);
        room -= n;
    });
    return out;
}

/** A site origin with no trailing slash ("https://example.com"), or null. Accepts a
 *  bare host, a full URL (a preview URL template, a Search Console URL-prefix
 *  property) and a Search Console domain property ("sc-domain:example.com"). */
export function normalizeSiteUrl(raw: string | null | undefined): string | null {
    let v = (raw ?? "").trim();
    if (!v) return null;
    if (v.startsWith("sc-domain:")) v = v.slice("sc-domain:".length);
    try {
        const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
        return u.hostname.includes(".") || u.hostname === "localhost" ? u.origin : null;
    } catch {
        return null;
    }
}

/** Join a site origin and a site-relative path. */
export const absoluteUrl = (site: string, path: string) => `${site.replace(/\/+$/, "")}${path === "/" ? "/" : path}`;

/**
 * The workspace's public site: its URL and which entries are pages on it, at which
 * path. One place so the audit, the crawler, internal links and "View live" agree.
 */
/** The learned ceilings younger than LEARNED_TTL_MS (the row keeps `host` and `host@at`); older or untimed ones are ignored. */
function freshCeilings(raw: unknown): Record<string, number> | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const row = raw as Record<string, number>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(row)) {
        if (k.endsWith("@at") || typeof v !== "number") continue;
        const at = row[`${k}@at`];
        if (typeof at === "number" && Date.now() - at < LEARNED_TTL_MS) out[k] = v;
    }
    return out;
}

/** Entries read per query when loading every page: a few MB of data, so decoding one never holds the event loop for long. */
const PAGE_CHUNK = 250;

@Injectable()
export class SitePagesService {
    constructor(private readonly prisma: PrismaService) {}

    /** The site origin: the workspace setting, else the Search Console property,
     *  else the origin of the live-preview URL. Null when none is known. */
    async siteUrl(workspaceId: string): Promise<string | null> {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { siteUrl: true, previewUrl: true } });
        const own = normalizeSiteUrl(ws?.siteUrl);
        if (own) return own;
        const gsc = await this.prisma.integration.findFirst({ where: { workspaceId, provider: "gsc" }, select: { config: true } });
        return normalizeSiteUrl((gsc?.config as { siteUrl?: string } | null)?.siteUrl) ?? normalizeSiteUrl(ws?.previewUrl);
    }

    /** Most requests per second the audit and crawler may send to the site. */
    async crawlRps(workspaceId: string): Promise<number> {
        return (await this.crawlRate(workspaceId)).start;
    }

    /** The rate the audit and crawler start at, and the most they may adapt up to. */
    async crawlRate(workspaceId: string): Promise<Rate> {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { seoCrawlRps: true, seoCrawlMaxRps: true, seoLearnedRate: true, seoFetchPrefixEnc: true } });
        // Polite for every site: start at 2 requests a second, never above 3, whatever the row
        // stores (its defaults are 1 and 10). A deliberate setting under 1 is kept.
        const stored = clampRps(ws?.seoCrawlRps);
        const start = stored < 1 ? stored : Math.min(RATE_CEILING, Math.max(RATE_START, stored));
        const max = Math.min(RATE_CEILING, Math.max(start, clampRps(ws?.seoCrawlMaxRps, DEFAULT_RATE.max)));
        const prefix = ws?.seoFetchPrefixEnc ? decryptSecret(ws.seoFetchPrefixEnc) : undefined;
        return {
            start,
            max,
            prefix,
            // A ceiling was learned for one maximum and one fetch path; either changing voids it.
            epoch: `${max}|${ws?.seoFetchPrefixEnc ? createHash("sha256").update(ws.seoFetchPrefixEnc).digest("hex").slice(0, 8) : "direct"}`,
            learned: freshCeilings(ws?.seoLearnedRate),
            onLearn: (host, rps) => void this.rememberCeiling(workspaceId, host, rps).catch(() => undefined),
        };
    }

    /** Store the ceiling a host taught us, so later runs start below it. */
    private async rememberCeiling(workspaceId: string, host: string, rps: number) {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { seoLearnedRate: true } });
        // Each ceiling carries the time it was learned, so it can expire.
        const learned = { ...((ws?.seoLearnedRate ?? {}) as Record<string, number>), [host]: Math.round(rps * 100) / 100, [`${host}@at`]: Date.now() };
        await this.prisma.workspace.update({ where: { id: workspaceId }, data: { seoLearnedRate: learned } });
    }

    /** Every page is re-verified against the live site within this many days. */
    async recheckDays(workspaceId: string): Promise<number> {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { seoRecheckDays: true } });
        return Math.min(365, Math.max(1, ws?.seoRecheckDays ?? 14));
    }

    /** Content types that have published entries but are not marked as pages, so
     *  the audit skips them. Listed on the audit page so a missed flag is noticed. */
    async nonPageTypes(workspaceId: string): Promise<{ id: string; name: string; published: number; hasPattern: boolean }[]> {
        const types = await this.prisma.contentType.findMany({
            where: { workspaceId, kind: { not: "COMPONENT" } },
            select: { id: true, name: true, apiId: true, pluralApiId: true, kind: true, schema: true },
        });
        const off = types.filter((t) => !isPageType(t));
        if (!off.length) return [];
        const counts = await this.prisma.contentEntry.groupBy({ by: ["contentTypeId"], where: { workspaceId, status: "PUBLISHED", contentTypeId: { in: off.map((t) => t.id) } }, _count: { _all: true } });
        const n = new Map(counts.map((c) => [c.contentTypeId, c._count._all]));
        return off
            .filter((t) => (n.get(t.id) ?? 0) > 0)
            .map((t) => ({ id: t.id, name: t.name, published: n.get(t.id) ?? 0, hasPattern: !!String((t.schema as { routePattern?: unknown } | null)?.routePattern ?? "").trim() }))
            .sort((a, b) => b.published - a.published);
    }

    /** Ids of the content types whose entries are pages. */
    async pageTypes(workspaceId: string) {
        const types = await this.prisma.contentType.findMany({
            where: { workspaceId, kind: { not: "COMPONENT" } },
            select: { id: true, name: true, apiId: true, pluralApiId: true, kind: true, schema: true, updatedAt: true },
        });
        return types.filter(isPageType);
    }

    /** On a site over SITE_CAP, the pages a whole-site read takes: every small page type whole (the hubs),
     *  the rest of the room split over the big types, most recently published first. Else null. */
    private async capped(workspaceId: string, typeIds: string[]): Promise<{ ids: string[]; total: number } | null> {
        const where = { workspaceId, status: "PUBLISHED" as const, contentTypeId: { in: typeIds } };
        const total = (await this.prisma.contentEntry.count?.({ where })) ?? 0;
        if (total <= ROOM_MIN) return null;
        const counts = (await this.prisma.contentEntry.groupBy({ by: ["contentTypeId"], where, _count: { _all: true } })).map((c) => ({ typeId: c.contentTypeId, size: c._count._all }));
        const room = await pageRoom(this.prisma, workspaceId, counts);
        if (total <= room) return null;
        const ids: string[] = [];
        for (const [contentTypeId, take] of shares(counts.map((c) => ({ key: c.typeId, size: c.size })), room)) {
            const rows = await this.prisma.contentEntry.findMany({ where: { ...where, contentTypeId }, select: { id: true }, orderBy: [{ publishedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }], take });
            for (const r of rows) ids.push(r.id);
        }
        return { ids, total };
    }

    /** Every published page with its real path, in a stable order. `ids` narrows it.
     *  Without `ids`, at most SITE_CAP pages (`total` then says how many there are).
     *  `working`: `data` is the editor's working copy (draft over live) instead of the live data.
     *  `lean`: paths and types only, `data` left empty.
     *  A whole-site read takes its turn (oneAtATime); a caller that holds on to the pages
     *  for a while does its work in the same turn. */
    pages(workspaceId: string, ids?: string[], working = false, lean = false): Promise<SitePages> {
        const read = () => this.readPages(workspaceId, ids, working, lean);
        return ids ? read() : oneAtATime(read);
    }

    private async readPages(workspaceId: string, ids: string[] | undefined, working: boolean, lean: boolean): Promise<SitePages> {
        const types = await this.pageTypes(workspaceId);
        if (!types.length) return [];
        const typeById = new Map(types.map((t) => [t.id, t]));
        // In chunks of PAGE_CHUNK rows, not one query that carries every page's data at once.
        const load = (extra: object) =>
            this.prisma.contentEntry.findMany({
                where: { workspaceId, status: "PUBLISHED", contentTypeId: { in: [...typeById.keys()] }, ...extra },
                select: { id: true, slug: true, locale: true, title: true, contentTypeId: true, status: true, publishedAt: true, updatedAt: true, data: true, ...(working ? { draftData: true } : {}) },
                orderBy: { id: "asc" },
                take: PAGE_CHUNK,
            });
        const entries: Awaited<ReturnType<typeof load>> = [];
        const cap = ids ? null : await this.capped(workspaceId, [...typeById.keys()]);
        if (cap) ids = cap.ids;
        if (ids) {
            const wanted = [...ids].sort();
            for (let i = 0; i < wanted.length; i += PAGE_CHUNK) entries.push(...(await load({ id: { in: wanted.slice(i, i + PAGE_CHUNK) } })));
        } else {
            for (let last = ""; ; ) {
                const chunk = await load(last ? { id: { gt: last } } : {});
                entries.push(...chunk);
                if (chunk.length < PAGE_CHUNK) break;
                last = chunk[chunk.length - 1].id;
                await new Promise<void>((r) => setImmediate(r));
            }
        }

        // Every entry these pages reference, fetched once: their slug/title fill
        // {ref.slug} in URL patterns, and their updatedAt tells when a parent changed.
        const keysByType = new Map(types.map((t) => [t.id, placeholdersIn(String((t.schema as { routePattern?: unknown } | null)?.routePattern ?? ""))]));
        const refIds = new Set<string>();
        for (const e of entries) {
            const data = (e.data ?? {}) as Record<string, unknown>;
            for (const id of refIdsOf(data)) refIds.add(id);
            // The fields a URL pattern names are references whatever their ids look like.
            for (const k of keysByType.get(e.contentTypeId) ?? []) {
                const [name, prop] = k.split(".");
                const v = prop ? data[name] : undefined;
                const id = Array.isArray(v) ? v[0] : v;
                if (typeof id === "string" && id) refIds.add(id);
            }
        }
        const refs: { id: string; slug: string | null; title: string | null; updatedAt: Date }[] = [];
        const refList = [...refIds];
        for (let i = 0; i < refList.length; i += 5000) {
            refs.push(...(await this.prisma.contentEntry.findMany({ where: { workspaceId, id: { in: refList.slice(i, i + 5000) } }, select: { id: true, slug: true, title: true, updatedAt: true } })));
        }
        const refById = new Map(refs.map((r) => [r.id, { slug: r.slug, title: r.title ?? "Untitled", updatedAt: r.updatedAt }]));
        const components = await this.prisma.contentType.findMany({ where: { workspaceId, kind: "COMPONENT" }, select: { apiId: true, updatedAt: true, ...(working ? { schema: true } : {}) } });
        const componentAt = new Map(components.map((c) => [c.apiId, c.updatedAt]));
        const fieldMap = Object.fromEntries(components.map((c) => [c.apiId, fieldsOf((c as { schema?: unknown }).schema)]));
        const specByType = new Map(working ? types.map((t) => [t.id, linkSpec(t.schema, fieldMap)] as const) : []);

        const out: SitePages = [];
        if (cap) out.total = cap.total;
        for (const e of entries) {
            if (out.length % 200 === 199) await new Promise<void>((r) => setImmediate(r));
            const t = typeById.get(e.contentTypeId)!;
            const data = (e.data ?? {}) as Record<string, unknown>;
            const shown = working && (e as { draftData?: unknown }).draftData ? ((e as { draftData?: unknown }).draftData as Record<string, unknown>) : data;
            const ts = (t.schema ?? {}) as { pageType?: unknown; jsonLd?: unknown; noindexIntended?: unknown };
            const keys = keysByType.get(e.contentTypeId) ?? [];
            const values = keys.length ? await resolvePlaceholders(fieldsOf(t.schema), data, keys, async (id) => refById.get(id) ?? null) : undefined;
            out.push({
                id: e.id,
                slug: e.slug,
                locale: e.locale,
                title: e.title ?? (e.slug || "Untitled"),
                path: entryPath(t, e.slug, { locale: e.locale, values }),
                typeId: t.id,
                pageType: typeof ts.pageType === "string" ? ts.pageType : null,
                typeJsonLd: typeof ts.jsonLd === "string" ? ts.jsonLd : null,
                noindexIntended: ts.noindexIntended === true,
                status: e.status,
                publishedAt: e.publishedAt,
                changedAt: new Date(
                    Math.max(
                        e.updatedAt?.getTime() ?? 0,
                        t.updatedAt?.getTime() ?? 0,
                        ...refIdsOf(data).map((id) => refById.get(id)?.updatedAt?.getTime() ?? 0),
                        ...componentsOf(t.schema, data).map((c) => componentAt.get(c)?.getTime() ?? 0),
                    ),
                ),
                data: lean ? {} : shown,
                ...(specByType.get(t.id) ? { linkSpec: specByType.get(t.id) } : {}),
            });
        }
        return out;
    }
}
