import { Inject, Injectable, Optional } from "@nestjs/common";
import { PERMISSIONS, can, safeTimeZone } from "@flowcms/shared";
import { Prisma } from "@flowcms/db";
import { ContentListService } from "../content/content-list.service";
import { entryToCanonicalContent } from "../content/canonical-content";
import { RBAC_PORT, type RbacPort } from "../content/rbac.port";
import { utc } from "../common/utc";
import { PrismaService } from "../prisma/prisma.service";
import { CacheService } from "../cache/cache.service";
import type { AuthUser } from "../auth/types";
import { buildActivity, buildMy, weekBounds, type LiteEntry, type MyEntries } from "./dashboard-math";
import { SitePagesService, absoluteUrl } from "../seo/site-pages.service";

const DAY = 86_400_000;

/** Words across every text field of an entry (rich text, components, sections),
 *  not just a field named "body". */
function wordCountOf(data: unknown): number {
    return entryToCanonicalContent({ data: (data ?? {}) as Record<string, unknown> }).wordCount;
}

/** Pieces whose words are counted, newest first; past this the figure is a minimum. */
const WORDS_MAX = 300;
const CALENDAR_MAX = 200;
const LITE = { id: true, title: true, status: true, contentTypeId: true, publishedAt: true, firstPublishedAt: true, scheduledAt: true, updatedAt: true } as const;

@Injectable()
export class DashboardService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly cache: CacheService,
        private readonly lists: ContentListService,
        // advanced_rbac (Pro): per-role content types. Absent or unlicensed = no restriction.
        @Optional() @Inject(RBAC_PORT) private readonly rbac?: RbacPort,
        // The public site (URL + real page paths), for "View live" links.
        @Optional() private readonly sitePages?: SitePagesService,
    ) {}

    /** One person's own entries: totals from the database, and only the rows the cards
     *  show, so it costs the same for someone with a million entries. */
    private async mine(workspaceId: string, allowed: string[] | null, userId: string, mode: string, now: Date, tz: string): Promise<MyEntries & { words: number; wordsCapped: boolean }> {
        // Written as in the author indexes (scale_indexes migration); same rule as content/author.ts.
        const author = mode === "lastEditor" ? Prisma.sql`COALESCE("authorOverrideId", "lastEditorId", "authorId")` : Prisma.sql`COALESCE("authorOverrideId", "authorId")`;
        const where = Prisma.sql`"workspaceId" = ${workspaceId} AND ${author} = ${userId} ${allowed ? Prisma.sql`AND "contentTypeId" = ANY(${allowed})` : Prisma.empty}`;
        const { weekStart, weekEnd } = weekBounds(now, tz);
        const since = (days: number) => utc(new Date(+now - days * DAY));
        const newest = (status: string) => Prisma.sql`(SELECT "id" FROM "ContentEntry" WHERE ${where} AND "status" = ${status}::"ContentStatus" ORDER BY "updatedAt" DESC, "id" DESC LIMIT 6)`;
        const [counts, firsts, [scheduled], shown, recent] = await Promise.all([
            this.prisma.$queryRaw<{ status: string; n: bigint }[]>`SELECT "status"::text AS "status", count(*) AS "n" FROM "ContentEntry" WHERE ${where} GROUP BY "status"`,
            // Quarter hours: every time zone's days and weeks start on one.
            this.prisma.$queryRaw<{ at: Date; n: bigint }[]>`
                SELECT min("firstPublishedAt") AS "at", count(*) AS "n" FROM "ContentEntry" WHERE ${where} AND "firstPublishedAt" >= ${since(63)} GROUP BY floor(extract(epoch FROM "firstPublishedAt") / 900)`,
            this.prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS "n" FROM "ContentEntry" WHERE ${where} AND "status" = 'SCHEDULED' AND "scheduledAt" >= ${utc(weekStart)} AND "scheduledAt" < ${utc(weekEnd)}`,
            this.prisma.$queryRaw<{ id: string }[]>`
                ${Prisma.join(["DRAFT", "IN_REVIEW", "APPROVED", "SCHEDULED"].map(newest), " UNION ALL ")}
                UNION ALL (SELECT "id" FROM "ContentEntry" WHERE ${where} AND "status" = 'PUBLISHED' AND "publishedAt" IS NOT NULL ORDER BY "publishedAt" DESC LIMIT 5)`,
            this.prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContentEntry" WHERE ${where} AND "updatedAt" >= ${since(30)} ORDER BY "updatedAt" DESC, "id" DESC LIMIT ${WORDS_MAX + 1}`,
        ]);
        const entries: LiteEntry[] = await this.prisma.contentEntry.findMany({ where: { id: { in: shown.map((r) => r.id) } }, select: LITE, orderBy: [{ updatedAt: "desc" }, { id: "desc" }] });
        // The size of the pieces touched in the last 30 days (pending draft if there is one).
        let words = 0;
        for (let i = 0; i < Math.min(recent.length, WORDS_MAX); i += 50) {
            const bodies = await this.prisma.contentEntry.findMany({ where: { id: { in: recent.slice(i, Math.min(i + 50, WORDS_MAX)).map((r) => r.id) } }, select: { data: true, draftData: true } });
            words += bodies.reduce((t, e) => t + wordCountOf(e.draftData ?? e.data), 0);
        }
        return {
            entries,
            counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
            firsts: firsts.map((f) => ({ at: f.at, n: Number(f.n) })),
            scheduledThisWeek: Number(scheduled?.n ?? 0),
            words,
            wordsCapped: recent.length > WORDS_MAX,
        };
    }

    /** id -> public URL for the given entries: site URL + the entry's real path.
     *  Empty when the workspace has no site URL or the entry is not a page. */
    private async liveUrls(workspaceId: string, ids: string[]): Promise<Map<string, string>> {
        const site = ids.length ? await this.sitePages?.siteUrl(workspaceId) : null;
        if (!site) return new Map();
        const pages = await this.sitePages!.pages(workspaceId, ids);
        return new Map(pages.map((p) => [p.id, absoluteUrl(site, p.path)]));
    }

    /** Cached wrapper (15s, per user). Invalidated on content writes via `dash:<ws>:`. */
    summary(user: AuthUser) {
        return this.cache.wrap(`dash:${user.workspaceId}:${user.id}`, 15, () => this.computeSummary(user));
    }

    /**
     * Aggregates for the home dashboards, scoped to what the caller may see: only
     * the content types their role allows, and the workspace-wide sections
     * (pipeline, recent activity, calendar) only for roles that can publish. Everyone
     * gets their own figures (`my`). Counts come from the database; no entry bodies
     * are loaded apart from the caller's newest work (for the word count).
     */
    private async computeSummary(user: AuthUser) {
        const { workspaceId, id: userId } = user;
        const workspace = await this.prisma.workspace.findUnique({
            where: { id: workspaceId },
            select: { defaultWeeklyGoal: true, authorMode: true, timezone: true, locales: true },
        });
        const mode = workspace?.authorMode ?? "creator";
        const tz = safeTimeZone(workspace?.timezone);
        const now = new Date();
        const { weekStart, weekEnd } = weekBounds(now, tz);

        const allowed = this.rbac ? await this.rbac.allowedTypeIds(user.role) : null;
        const scope = { workspaceId, ...(allowed ? { contentTypeId: { in: allowed } } : {}) };
        const wide = can(user.role.permissions, PERMISSIONS.CONTENT_PUBLISH);

        const [types, membership, aiGenerations, byStatus, mine] = await Promise.all([
            this.prisma.contentType.findMany({ where: { workspaceId }, select: { id: true, name: true } }),
            this.prisma.membership.findFirst({ where: { workspaceId, userId }, select: { weeklyGoal: true, weeklyGoalTopic: true } }),
            this.prisma.usageRecord.count({ where: { workspaceId, userId, createdAt: { gte: new Date(+now - 30 * DAY) } } }),
            this.lists.statusCounts(workspaceId, allowed),
            this.mine(workspaceId, allowed, userId, mode, now, tz),
        ]);
        const names = new Map(types.map((t) => [t.id, t.name]));
        const typeName = (id: string) => names.get(id) ?? "Content";

        const my = buildMy(mine, {
            now,
            tz,
            typeName,
            goalTarget: membership?.weeklyGoal ?? workspace?.defaultWeeklyGoal ?? 3,
            goalTopic: membership?.weeklyGoalTopic ?? null,
            aiGenerations,
            wordsRecent: mine.words,
            wordsCapped: mine.wordsCapped,
        });

        const live = await this.liveUrls(scope.workspaceId, my.recentlyPublished.map((p) => p.id));
        my.recentlyPublished = my.recentlyPublished.map((p) => ({ ...p, liveUrl: live.get(p.id) ?? null }));

        return {
            hasData: Object.values(byStatus).some((n) => n > 0),
            timezone: tz,
            weekStart,
            // Each locale of a piece is its own entry, so every count here is per locale.
            perLocale: Array.isArray(workspace?.locales) && workspace.locales.length > 1,
            ...(wide ? await this.workspaceWide(scope, allowed ?? types.map((t) => t.id), byStatus, weekStart, weekEnd, typeName) : { pipeline: null, activity: null, calendar: null }),
            my,
        };
    }

    /** Pipeline counts, recent activity and this week's calendar for the whole
     *  workspace (within the caller's allowed content types). */
    private async workspaceWide(scope: { workspaceId: string; contentTypeId?: { in: string[] } }, typeIds: string[], byStatus: Record<string, number>, weekStart: Date, weekEnd: Date, typeName: (id: string) => string) {
        const { workspaceId } = scope;
        const inWeek = { gte: weekStart, lt: weekEnd };
        const [approvedDrafts, events, due, out] = await Promise.all([
            // A live page whose pending draft is approved stays PUBLISHED, but it is
            // ready to publish all the same.
            this.prisma.contentEntry.count({ where: { ...scope, status: "PUBLISHED", draftData: { not: Prisma.DbNull }, draftApproved: true } }),
            this.prisma.auditLog.findMany({
                where: { workspaceId, resource: "ContentEntry", action: { startsWith: "content." } },
                orderBy: { createdAt: "desc" },
                take: 200,
                select: { id: true, action: true, userId: true, resourceId: true, createdAt: true, actorName: true, tokenId: true },
            }),
            // Only this week's items: what is still scheduled, and what went live.
            this.prisma.contentEntry.findMany({ where: { ...scope, status: { not: "PUBLISHED" }, scheduledAt: inWeek }, select: LITE, take: CALENDAR_MAX }),
            this.prisma.contentEntry.findMany({ where: { workspaceId, contentTypeId: { in: typeIds }, status: "PUBLISHED", publishedAt: inWeek }, select: LITE, take: CALENDAR_MAX }),
        ]);
        const calendarRows = [...due, ...out].slice(0, CALENDAR_MAX);
        const count = (s: string) => byStatus[s] ?? 0;

        const entryIds = [...new Set(events.map((e) => e.resourceId).filter((x): x is string => !!x))];
        const actorIds = [...new Set(events.map((e) => e.userId).filter((x): x is string => !!x))];
        const [entries, members] = await Promise.all([
            entryIds.length ? this.prisma.contentEntry.findMany({ where: { ...scope, id: { in: entryIds } }, select: { id: true, title: true, contentTypeId: true } }) : [],
            actorIds.length
                ? this.prisma.membership.findMany({
                      where: { workspaceId, userId: { in: actorIds } },
                      include: { user: { select: { id: true, name: true, email: true, avatarUrl: true, avatarStyle: true } }, role: { select: { key: true, name: true } } },
                  })
                : [],
        ]);
        const actorById = new Map(members.map((m) => [m.user.id, { name: m.user.name || m.user.email, role: m.role.key, roleName: m.role.name, avatarUrl: m.user.avatarUrl, avatarStyle: m.user.avatarStyle }]));

        return {
            pipeline: { draft: count("DRAFT"), review: count("IN_REVIEW"), approved: count("APPROVED") + approvedDrafts, scheduled: count("SCHEDULED"), published: count("PUBLISHED") },
            activity: buildActivity(events, new Map(entries.map((e) => [e.id, e])), actorById, typeName),
            calendar: calendarRows
                .map((e) => ({ id: e.id, title: e.title || "Untitled", type: typeName(e.contentTypeId), date: e.status === "PUBLISHED" ? e.publishedAt : e.scheduledAt, status: e.status }))
                .sort((a, b) => +a.date! - +b.date!),
        };
    }
}
