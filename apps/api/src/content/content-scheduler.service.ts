import { Prisma } from "@flowcms/db";
import { Inject, Injectable, Logger, Optional, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { WebhooksService } from "../webhooks/webhooks.service";
import { CacheService } from "../cache/cache.service";
import { eachLimit } from "../common/task-queue";
import { CONTENT_RULES_PORT, activeRules, type ContentRulesPort } from "./content-rules.port";
import { RelationSyncService } from "./relation-sync.service";
import { fieldsOf, validateEntryData, type ComponentMap } from "./entry-validation";

const TICK_MS = 60_000; // check every minute
const BATCH = 200;
const CONCURRENCY = 8;
const LOCK_MS = TICK_MS / 2; // well under a tick, so the boot pass can never make the first interval tick skip

/**
 * Auto-publish scheduler. Every minute (and once on boot) it flips any entry that
 * is SCHEDULED with a due `scheduledAt` to PUBLISHED, stamping `publishedAt`.
 * This is what makes the Publish Queue + Content Calendar "schedule" actually fire.
 * Implemented with a plain interval (no extra deps); single-flight guarded.
 */
@Injectable()
export class ContentSchedulerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(ContentSchedulerService.name);
    private timer: ReturnType<typeof setInterval> | null = null;
    private running = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly redis: RedisService,
        private readonly webhooks: WebhooksService,
        private readonly cache: CacheService,
        // EE `content_rules`; absent (rules never checked) in Community.
        @Optional() @Inject(CONTENT_RULES_PORT) private readonly contentRules?: ContentRulesPort,
        @Optional() private readonly relations?: RelationSyncService,
    ) {}

    onModuleInit() {
        // First pass shortly after boot, then on a fixed interval.
        setTimeout(() => void this.publishDue(), 5_000);
        this.timer = setInterval(() => void this.publishDue(), TICK_MS);
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
    }

    /** Whether a due entry still meets its type's rules. When it does not, it goes back to draft
     *  (so it does not retry every minute) and the activity log says why. */
    private async passesRules(e: { id: string; slug: string | null; title?: string | null; data: unknown; workspaceId: string; contentType: { apiId: string; schema: unknown } }): Promise<boolean> {
        const comps = await this.prisma.contentType.findMany({ where: { workspaceId: e.workspaceId, kind: "COMPONENT" }, select: { apiId: true, schema: true } });
        const components: ComponentMap = {};
        for (const c of comps) components[c.apiId] = fieldsOf(c.schema);
        try {
            validateEntryData(fieldsOf(e.contentType.schema), (e.data ?? {}) as Record<string, unknown>, { enforceRequired: true, slug: e.slug, components, rules: await activeRules(this.contentRules, e.contentType.schema) });
            return true;
        } catch (err) {
            const detail = (err as { getResponse?: () => { message?: string } }).getResponse?.().message ?? "It no longer meets the formatting rules.";
            await this.prisma.contentEntry.update({ where: { id: e.id }, data: { status: "DRAFT", scheduledAt: null } });
            await this.prisma.auditLog
                .create({
                    data: {
                        workspaceId: e.workspaceId,
                        userId: null,
                        actorName: "Scheduled publish",
                        action: "content.publish_blocked",
                        resource: "ContentEntry",
                        resourceId: e.id,
                        entryType: e.contentType.apiId,
                        title: e.title ?? null,
                        slug: e.slug,
                        metadata: { reason: detail },
                    },
                })
                .catch(() => undefined);
            this.logger.warn(`Scheduled entry ${e.id} was not published and went back to draft: ${detail}`);
            return false;
        }
    }

    /** Publish one due entry. A live entry that was scheduled with pending edits goes live WITH
     *  those edits (the draft is promoted), the same as Publish does. Returns false when the
     *  rules sent it back to draft. */
    private async publishOne(
        e: {
            id: string; slug: string | null; title: string | null; data: unknown; draftData: unknown; workspaceId: string;
            contentTypeId: string; scheduledAt: Date | null; publishedAt: Date | null; firstPublishedAt: Date | null; contentType: { apiId: string; schema: unknown };
        },
        now: Date,
    ): Promise<boolean> {
        const hasDraft = e.draftData != null;
        const live = (hasDraft ? e.draftData : e.data) ?? {};
        // The formatting rules are checked again at the moment of going live: a rule
        // switched to "block", or an edit, since it was scheduled must not slip through.
        if ((await activeRules(this.contentRules, e.contentType.schema)) && !(await this.passesRules({ ...e, data: live }))) return false;
        const at = e.scheduledAt ?? now;
        // The schedule has happened: clear it, so the entry stops reading as
        // "scheduled" forever. The first publish date is kept across re-publishes.
        await this.prisma.contentEntry.update({
            where: { id: e.id },
            data: {
                status: "PUBLISHED",
                publishedAt: at,
                firstPublishedAt: e.firstPublishedAt ?? e.publishedAt ?? at,
                scheduledAt: null,
                ...(hasDraft ? { data: e.draftData as object, draftData: Prisma.DbNull, draftApproved: false } : {}),
            },
        });
        // The links of the edits that just went live, as Publish does.
        if (hasDraft) await this.relations?.syncEntry(e.workspaceId, e.id, e.contentTypeId, e.contentType.schema, live as Record<string, unknown>);
        // Who set the schedule: the latest schedule row for this entry in the activity log.
        const scheduler = await Promise.resolve()
            .then(() =>
                this.prisma.auditLog.findFirst({
                    where: { workspaceId: e.workspaceId, resourceId: e.id, action: { in: ["content.schedule", "content.reschedule"] } },
                    orderBy: { createdAt: "desc" },
                    select: { actorName: true, userId: true, tokenId: true },
                }),
            )
            .catch(() => null);
        // A version for what went live, and the activity row: published by the
        // scheduler, not by a person.
        const last = await this.prisma.contentVersion.findFirst({ where: { entryId: e.id }, orderBy: { versionNumber: "desc" }, select: { versionNumber: true } });
        const versionAfter = (last?.versionNumber ?? 0) + 1;
        await this.prisma.contentVersion
            .create({ data: { entryId: e.id, data: live as object, status: "PUBLISHED", versionNumber: versionAfter, actorName: "Scheduled publish", label: "published", note: "scheduled publish" } })
            .catch(() => undefined);
        await this.prisma.auditLog
            .create({
                data: {
                    workspaceId: e.workspaceId,
                    userId: null,
                    actorName: "Scheduled publish",
                    // A token's schedule stays a token's publish: no publish mail for it.
                    ...(scheduler?.tokenId ? { actorRole: "API token" } : {}),
                    action: "content.publish",
                    resource: "ContentEntry",
                    resourceId: e.id,
                    entryType: e.contentType.apiId,
                    title: e.title,
                    slug: e.slug,
                    versionBefore: last?.versionNumber ?? null,
                    versionAfter,
                    metadata: {
                        from: "SCHEDULED",
                        to: "PUBLISHED",
                        scheduledAt: e.scheduledAt,
                        onSchedule: true,
                        scheduledBy: scheduler?.actorName ?? null,
                        scheduledById: scheduler?.userId ?? null,
                        ...(hasDraft ? { draftPublished: true } : {}),
                    },
                },
            })
            .catch(() => undefined);
        void this.cache.delByPrefix(`dash:${e.workspaceId}:`);
        void this.webhooks.dispatch(e.workspaceId, "content.published", { id: e.id, slug: e.slug, type: e.contentType.apiId, status: "PUBLISHED", publishedAt: at });
        return true;
    }

    /** Publish all entries whose scheduled time has arrived. Returns the count. */
    async publishDue(): Promise<number> {
        if (this.running) return 0;
        this.running = true;
        try {
            // Cluster-wide single-flight: only one instance publishes a given tick,
            // so a scheduled entry doesn't fire its content.published webhook twice.
            if (!(await this.redis.tryAcquire("sched:content-publish", LOCK_MS))) return 0;
            const now = new Date();
            // A few hundred at a time: a launch can put thousands on the same minute.
            const batch = (failed: string[]) => this.prisma.contentEntry.findMany({
                where: { status: "SCHEDULED", scheduledAt: { not: null, lte: now }, ...(failed.length ? { id: { notIn: failed } } : {}) },
                orderBy: { scheduledAt: "asc" },
                take: BATCH,
                select: { id: true, slug: true, title: true, data: true, draftData: true, workspaceId: true, contentTypeId: true, scheduledAt: true, publishedAt: true, firstPublishedAt: true, contentType: { select: { apiId: true, schema: true } } },
            });
            let published = 0;
            const failed: string[] = [];
            while (failed.length < BATCH) {
                const due = await batch(failed);
                await eachLimit(due, CONCURRENCY, async (e) => {
                    try {
                        if (await this.publishOne(e, now)) published++;
                    } catch (err) {
                        // One bad entry must not stop the rest; it is retried on the next tick.
                        failed.push(e.id);
                        this.logger.error(`Scheduled entry ${e.id} could not be published`, err as Error);
                    }
                });
                if (due.length < BATCH) break;
                await this.webhooks.room?.();
            }
            if (published) this.logger.log(`Auto-published ${published} scheduled ${published === 1 ? "entry" : "entries"}.`);
            return published;
        } catch (err) {
            this.logger.error("Auto-publish pass failed", err as Error);
            return 0;
        } finally {
            this.running = false;
        }
    }
}
