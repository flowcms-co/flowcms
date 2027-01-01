import { Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@flowcms/db";
import { CacheService } from "../cache/cache.service";
import { utc } from "../common/utc";
import { PrismaService } from "../prisma/prisma.service";
import { RBAC_PORT, type RbacPort, type RoleRules } from "./rbac.port";
import { AGENT_NAME, agentAuthor } from "../common/actor";

export type EntryPageQuery = {
    q?: string;
    typeIds?: string[];
    /** Database statuses (DRAFT, IN_REVIEW, ...). */
    statuses?: string[];
    /** A user id, or "none" for entries with no author. */
    author?: string;
    locale?: string;
    /** Only these entries (used to label already-picked references). */
    ids?: string[];
    /** Entries whose scheduled (else published) date falls in [from, to). */
    from?: Date;
    to?: Date;
    /** "content" leaves out reference types (tags, cities, ...), which have their own tab. */
    scope?: "content";
    sort?: string;
    dir?: "asc" | "desc";
    page?: number;
    pageSize?: number;
    /** Also return the status counts + author list for the unfiltered view. */
    facets?: boolean;
};

const MAX_PAGE_SIZE = 500;
const MAX_IDS = 20_000; // the most entries one "select all" returns; past this the studio sends the filter itself
/** Filtered totals are counted up to here, then shown as "10,000+". */
const COUNT_CAP = 10_000;
/** Rows skipped before a page is read from whichever end is nearer. */
const FAR = 100;
const COUNTS_TTL = 10; // seconds the per-type counts of a large workspace are kept
const SLOW_MS = 100;
const clamp = (n: number | undefined, min: number, max: number, def: number) =>
    n == null || !Number.isFinite(n) ? def : Math.min(Math.max(min, Math.floor(n)), max);

const STATUSES = ["DRAFT", "IN_REVIEW", "APPROVED", "SCHEDULED", "PUBLISHED", "ARCHIVED"];
/** A number stored in the entry body, or NULL when it is missing or not a number.
 *  The key is written out, not passed as a value, so Postgres sees the index's own words. */
const num = (key: "seoScore" | "views") => Prisma.raw(`CASE WHEN jsonb_typeof(e."data" -> '${key}') = 'number' THEN (e."data" ->> '${key}')::float8 END`);
const WHEN = Prisma.sql`COALESCE(e."scheduledAt", e."publishedAt")`;
/** What a list can be ordered by. Each marked `indexed` has its own index, and
 *  must read exactly as it does there (scale_indexes migration). */
const SORTS: Record<string, { by: Prisma.Sql; indexed?: boolean; nullable?: boolean }> = {
    updated: { by: Prisma.sql`e."updatedAt"`, indexed: true },
    published: { by: Prisma.sql`e."publishedAt"`, indexed: true, nullable: true },
    title: { by: Prisma.sql`lower(left(btrim(e."title"), 200))`, indexed: true, nullable: true },
    seoScore: { by: num("seoScore"), indexed: true, nullable: true },
    views: { by: num("views"), nullable: true },
    date: { by: WHEN, nullable: true },
};

type Conditions = { where: Prisma.Sql[]; author: Prisma.Sql; typeIds: string[]; statuses: string[]; viewTypeIds: string[]; /** Only the type and status are filtered on. */ plain: boolean };
/** How many entries each type has in each status. */
type Counts = { typeId: string; status: string; n: number }[];

type Row = {
    id: string; title: string; slug: string | null; status: string; locale: string;
    publishedAt: Date | null; scheduledAt: Date | null; updatedAt: Date; hasDraft: boolean;
    typeId: string; typeName: string; typeApiId: string;
    seoScore: number | null; views: number | null; authorId: string | null;
};

/**
 * One page of entries for the studio's list screens. Searching, filtering, sorting
 * and paging all happen in the database and entry bodies are never loaded, so a
 * workspace with tens of thousands of entries lists as fast as one with fifty.
 */
@Injectable()
export class ContentListService {
    constructor(
        private readonly prisma: PrismaService,
        @Optional() @Inject(RBAC_PORT) private readonly rbac?: RbacPort,
        @Optional() private readonly cache?: CacheService,
    ) {}

    /** The SQL for a query: the types and statuses it covers, and the user's other filters. */
    private async conditions(workspaceId: string, query: EntryPageQuery, role?: RoleRules, allowedTypes?: string[] | null): Promise<Conditions> {
        const allowed = allowedTypes !== undefined ? allowedTypes : this.rbac && role ? await this.rbac.allowedTypeIds(role) : null; // advanced_rbac (Pro)
        const [ws, types] = await Promise.all([
            this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { authorMode: true } }),
            // The view: what this list shows before the user narrows it down.
            this.prisma.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "ContentType" WHERE "workspaceId" = ${workspaceId} AND "kind" <> 'COMPONENT'
                ${query.scope === "content" ? Prisma.sql`AND COALESCE("schema" ->> 'pageType', '') <> 'reference'` : Prisma.empty}
                ${allowed ? Prisma.sql`AND "id" = ANY(${allowed})` : Prisma.empty}`,
        ]);
        // Mirrors effectiveAuthorId (./author.ts): a hand-picked author wins, else the workspace setting decides.
        const author =
            ws?.authorMode === "lastEditor"
                ? Prisma.sql`COALESCE(e."authorOverrideId", e."lastEditorId", e."authorId")`
                : Prisma.sql`COALESCE(e."authorOverrideId", e."authorId")`;

        const viewTypeIds = types.map((t) => t.id);
        const typeIds = query.typeIds?.length ? viewTypeIds.filter((id) => query.typeIds!.includes(id)) : viewTypeIds;
        const statuses = query.statuses?.length ? STATUSES.filter((s) => query.statuses!.includes(s)) : STATUSES;
        const where: Prisma.Sql[] = [];
        if (query.locale) where.push(Prisma.sql`e."locale" = ${query.locale}`);
        if (query.ids?.length) where.push(Prisma.sql`e."id" = ANY(${query.ids.slice(0, MAX_PAGE_SIZE)})`);
        if (query.author === "none") where.push(Prisma.sql`${author} IS NULL`);
        else if (query.author) where.push(Prisma.sql`${author} = ${query.author}`);
        if (query.from) where.push(Prisma.sql`${WHEN} >= ${utc(query.from)}`);
        if (query.to) where.push(Prisma.sql`${WHEN} < ${utc(query.to)}`);
        const q = query.q?.trim();
        if (q) {
            const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
            where.push(Prisma.sql`(e."title" ILIKE ${like} OR e."slug" ILIKE ${like})`);
        }
        const plain = !where.length;
        where.unshift(
            Prisma.sql`e."workspaceId" = ${workspaceId}`,
            Prisma.sql`e."contentTypeId" = ANY(${typeIds})`,
            ...(statuses.length < STATUSES.length ? [Prisma.sql`e."status" = ANY(${statuses}::"ContentStatus"[])`] : []),
        );
        return { where, author, typeIds, statuses, viewTypeIds, plain };
    }

    /** Entries per type and status, read from an index. Kept a few seconds where it takes a while to count. */
    private async counts(workspaceId: string): Promise<Counts> {
        const key = `dash:${workspaceId}:counts`; // dropped with the dashboard's figures on a content change
        const hit = await this.cache?.get<Counts>(key);
        if (hit) return hit;
        const began = Date.now();
        const rows = await this.prisma.$queryRaw<{ typeId: string; status: string; n: bigint }[]>`
            SELECT "contentTypeId" AS "typeId", "status"::text AS "status", count(*) AS "n" FROM "ContentEntry" WHERE "workspaceId" = ${workspaceId} GROUP BY 1, "status"`;
        const counts = rows.map((r) => ({ ...r, n: Number(r.n) }));
        if (Date.now() - began > SLOW_MS) await this.cache?.set(key, counts, COUNTS_TTL);
        return counts;
    }

    /** Entries per status across the workspace, or only these types. */
    async statusCounts(workspaceId: string, typeIds?: string[] | null): Promise<Record<string, number>> {
        const out: Record<string, number> = {};
        for (const c of await this.counts(workspaceId)) if (!typeIds || typeIds.includes(c.typeId)) out[c.status] = (out[c.status] ?? 0) + c.n;
        return out;
    }

    /** The id of every entry matching the query, for "select all" across pages. */
    async ids(workspaceId: string, query: EntryPageQuery, role?: RoleRules) {
        const { where } = await this.conditions(workspaceId, query, role);
        const rows = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT e."id" FROM "ContentEntry" e WHERE ${Prisma.join(where, " AND ")} LIMIT ${MAX_IDS + 1}`;
        return { ids: rows.slice(0, MAX_IDS).map((r) => r.id), more: rows.length > MAX_IDS };
    }

    /** The types this role may see, kept with a "select all" job so it runs with them. */
    async allowedTypes(role?: RoleRules): Promise<string[] | null> {
        return this.rbac && role ? await this.rbac.allowedTypeIds(role) : null;
    }

    /** The next ids in id order after `after`, for a job that works through everything a
     *  query matches. Entries made since `before` are left out. */
    async idsAfter(workspaceId: string, query: EntryPageQuery, allowed: string[] | null, after: string, before: Date, take: number): Promise<string[]> {
        const { where } = await this.conditions(workspaceId, query, undefined, allowed);
        const rows = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT e."id" FROM "ContentEntry" e WHERE ${Prisma.join(where, " AND ")} AND e."id" > ${after} AND e."createdAt" <= ${utc(before)} ORDER BY e."id" LIMIT ${take}`;
        return rows.map((r) => r.id);
    }

    /** How many entries a query matches, exactly. */
    async countAll(workspaceId: string, query: EntryPageQuery, allowed: string[] | null): Promise<number> {
        const { where } = await this.conditions(workspaceId, query, undefined, allowed);
        const [{ n }] = await this.prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS "n" FROM "ContentEntry" e WHERE ${Prisma.join(where, " AND ")}`;
        return Number(n);
    }

    /** The ids of one page, in order. */
    private async pageIds(c: Conditions, workspaceId: string, sortKey: string, asc: boolean, take: number, skip: number, fromEnd = false): Promise<string[]> {
        const sort = SORTS[sortKey] ?? SORTS.updated;
        const dir = asc !== fromEnd ? Prisma.sql`ASC` : Prisma.sql`DESC`;
        const order = !sort.nullable ? dir : fromEnd ? Prisma.sql`${dir} NULLS FIRST` : Prisma.sql`${dir} NULLS LAST`;
        // Nothing but types and statuses: take the first rows of each pair straight from
        // the index and merge them, so a list of the whole workspace reads a few hundred
        // rows, not all of them. Rows without the sorted value go last, as a second set.
        const rows =
            c.plain && sort.indexed
                ? await this.prisma.$queryRaw<{ id: string }[]>`
                    SELECT p."id" FROM unnest(${c.typeIds}::text[]) AS t("type") CROSS JOIN unnest(${c.statuses}::"ContentStatus"[]) AS s("status")
                    CROSS JOIN LATERAL (
                        ${Prisma.join(
                            (sort.nullable ? [Prisma.sql`AND ${sort.by} IS NOT NULL`, Prisma.sql`AND ${sort.by} IS NULL`] : [Prisma.empty]).map(
                                (part) => Prisma.sql`(SELECT e."id", ${sort.by} AS "k" FROM "ContentEntry" e
                                    WHERE e."workspaceId" = ${workspaceId} AND e."contentTypeId" = t."type" AND e."status" = s."status" ${part}
                                    ORDER BY ${sort.by} ${dir}, e."id" ${dir} LIMIT ${take + skip})`,
                            ),
                            " UNION ALL ",
                        )}
                    ) p ORDER BY p."k" ${order}, p."id" ${dir} LIMIT ${take} OFFSET ${skip}`
                : await this.prisma.$queryRaw<{ id: string }[]>`
                    SELECT e."id" FROM "ContentEntry" e WHERE ${Prisma.join(c.where, " AND ")}
                    ORDER BY ${sort.by} ${order}, e."id" ${dir} LIMIT ${take} OFFSET ${skip}`;
        return fromEnd ? rows.map((r) => r.id).reverse() : rows.map((r) => r.id);
    }

    /** A page in the back half of a long list is read from the end, so the last page opens as fast as the first. */
    private async pageAt(c: Conditions, workspaceId: string, sortKey: string, asc: boolean, take: number, skip: number, total: Promise<number>): Promise<string[]> {
        if (c.plain && skip > FAR) {
            const left = (await total) - skip;
            if (left <= 0) return [];
            if (left < skip) return this.pageIds(c, workspaceId, sortKey, asc, Math.min(take, left), Math.max(0, left - take), true);
        }
        return this.pageIds(c, workspaceId, sortKey, asc, take, skip);
    }

    async page(workspaceId: string, query: EntryPageQuery, role?: RoleRules) {
        const c = await this.conditions(workspaceId, query, role);
        const pageSize = clamp(query.pageSize, 1, MAX_PAGE_SIZE, 25);
        const page = clamp(query.page, 1, Number.MAX_SAFE_INTEGER, 1);
        const sum = (counts: Counts) => counts.filter((x) => c.typeIds.includes(x.typeId) && c.statuses.includes(x.status)).reduce((t, x) => t + x.n, 0);

        const counting = c.plain
            ? this.counts(workspaceId).then(sum)
            : this.prisma.$queryRaw<{ n: bigint }[]>`
                  SELECT count(*) AS "n" FROM (SELECT 1 FROM "ContentEntry" e WHERE ${Prisma.join(c.where, " AND ")} LIMIT ${COUNT_CAP + 1}) x`.then(([r]) => Number(r.n));
        const [ids, total, facets] = await Promise.all([
            this.pageAt(c, workspaceId, query.sort ?? "updated", query.dir === "asc", pageSize, (page - 1) * pageSize, counting),
            counting,
            query.facets ? this.facets(workspaceId, c) : undefined,
        ]);
        const capped = !c.plain && total > COUNT_CAP;
        const found = ids.length
            ? await this.prisma.$queryRaw<Row[]>`
                SELECT e."id", COALESCE(NULLIF(e."title", ''), 'Untitled') AS "title", e."slug", e."status"::text AS "status",
                       e."locale", e."publishedAt", e."scheduledAt", e."updatedAt", e."draftData" IS NOT NULL AS "hasDraft",
                       ct."id" AS "typeId", ct."name" AS "typeName", ct."apiId" AS "typeApiId",
                       ${SORTS.seoScore.by} AS "seoScore", ${SORTS.views.by} AS "views", ${c.author} AS "authorId"
                FROM "ContentEntry" e JOIN "ContentType" ct ON ct."id" = e."contentTypeId" WHERE e."id" = ANY(${ids})`
            : [];
        const byId = new Map(found.map((r) => [r.id, r]));
        const rows = ids.flatMap((id) => byId.get(id) ?? []);

        const userIds = [...new Set([...rows.map((r) => r.authorId), ...(facets?.authorIds ?? [])].filter(Boolean) as string[])];
        const users = userIds.length
            ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true, title: true, avatarUrl: true, avatarStyle: true } })
            : [];
        const userById = new Map(users.map((u) => [u.id, u]));
        const nameOf = (id: string) => userById.get(id)?.name ?? userById.get(id)?.email ?? "Unknown";

        return {
            total: capped ? COUNT_CAP : total,
            // More match than were counted: the total is a minimum.
            ...(capped ? { totalIsMinimum: true } : {}),
            page,
            pageSize,
            items: rows.map((r) => {
                const u = r.authorId ? userById.get(r.authorId) : undefined;
                return {
                    id: r.id, title: r.title, slug: r.slug, status: r.status, locale: r.locale,
                    publishedAt: r.publishedAt, scheduledAt: r.scheduledAt, updatedAt: r.updatedAt, hasDraft: r.hasDraft,
                    contentType: { id: r.typeId, name: r.typeName, apiId: r.typeApiId },
                    // No person as author: the entry was created through a token.
                    author: r.authorId ? { id: r.authorId, kind: "user" as const, name: nameOf(r.authorId), title: u?.title ?? null, avatarUrl: u?.avatarUrl ?? null, avatarStyle: u?.avatarStyle ?? null } : agentAuthor(),
                    data: { seoScore: r.seoScore, views: r.views },
                };
            }),
            ...(facets
                ? {
                      stats: facets.stats,
                      authors: facets.authorIds.map((id) => (id ? { id, name: nameOf(id) } : { id: "none", name: AGENT_NAME })),
                  }
                : {}),
        };
    }

    /** Counts per status + who has content, across the whole view (ignores the user's filters). */
    private async facets(workspaceId: string, c: Conditions) {
        const [counts, authors, anyone] = await Promise.all([
            this.counts(workspaceId),
            // Each author once, hopping through the index from one to the next: a
            // DISTINCT would read every entry.
            this.prisma.$queryRaw<{ id: string }[]>`
                WITH RECURSIVE a("id") AS (
                    (SELECT ${c.author} FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND ${c.author} IS NOT NULL ORDER BY ${c.author} LIMIT 1)
                    UNION ALL
                    SELECT (SELECT ${c.author} FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND ${c.author} > a."id" ORDER BY ${c.author} LIMIT 1) FROM a WHERE a."id" IS NOT NULL
                ) SELECT "id" FROM a WHERE "id" IS NOT NULL
                AND EXISTS (SELECT 1 FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND ${c.author} = a."id" AND e."contentTypeId" = ANY(${c.viewTypeIds}))`,
            this.prisma.$queryRaw<unknown[]>`SELECT 1 FROM "ContentEntry" e WHERE e."workspaceId" = ${workspaceId} AND e."contentTypeId" = ANY(${c.viewTypeIds}) AND ${c.author} IS NULL LIMIT 1`,
        ]);
        const stats: Record<string, number> = { total: 0 };
        for (const x of counts) {
            if (!c.viewTypeIds.includes(x.typeId)) continue;
            stats[x.status] = (stats[x.status] ?? 0) + x.n;
            stats.total += x.n;
        }
        return { stats, authorIds: [...authors.map((a): string | null => a.id), ...(anyone.length ? [null] : [])] };
    }
}
