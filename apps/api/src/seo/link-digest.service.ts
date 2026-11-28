import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { MailService } from "../mail/mail.service";
import { NotificationsService } from "../notifications/notifications.service";
import { RedisService } from "../redis/redis.service";
import { LicenseService } from "../license/license.service";
import { SeoService } from "./seo.service";
import { SitePagesService } from "./site-pages.service";
import { parseLinkSettings } from "./link-settings";
import { DIGEST_HREF, DIGEST_KEY, DIGEST_TYPE, linkDigestVars } from "./link-digest";

const WEEK_MS = 7 * 86400_000;
const TICK_MS = 60 * 60 * 1000; // hourly, like DigestScheduler
const RECIPIENT_ROLES = new Set(["super_admin", "admin", "search_strategist"]);

/**
 * Weekly internal-link digest (Enterprise `link_assist`): one email and one in-app notification per
 * super_admin / admin / search_strategist member, only when the finder has something to review.
 */
@Injectable()
export class LinkDigestService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger("LinkDigest");
    private timer?: ReturnType<typeof setInterval>;

    constructor(
        private readonly prisma: PrismaService,
        private readonly seo: SeoService,
        private readonly sitePages: SitePagesService,
        private readonly mail: MailService,
        private readonly notifications: NotificationsService,
        private readonly redis: RedisService,
        private readonly license: LicenseService,
    ) {}

    onModuleInit() {
        this.timer = setInterval(() => {
            void (async () => {
                // Single-flight across instances so a digest is not double-sent.
                if (!(await this.redis.tryAcquire("sched:link-digest", TICK_MS - 60_000))) return;
                try {
                    const r = await this.run();
                    if (r.sent > 0) this.logger.log(`sent ${r.sent} link digest(s)`);
                } catch (e) {
                    this.logger.warn(`link digest run failed: ${e instanceof Error ? e.message : e}`);
                }
            })();
        }, TICK_MS);
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
    }

    /** One pass over every workspace: send the digest where one is due. Returns how many workspaces were mailed. */
    async run(now = Date.now()) {
        if (!(await this.license.has("link_assist"))) return { sent: 0 };
        const workspaces = await this.prisma.workspace.findMany({ select: { id: true, linkAssistConfig: true } });
        let sent = 0;
        for (const w of workspaces) {
            try {
                if (await this.runWorkspace(w.id, parseLinkSettings(w.linkAssistConfig), now)) sent += 1;
            } catch (e) {
                this.logger.warn(`link digest failed for ${w.id}: ${e instanceof Error ? e.message : e}`);
            }
        }
        return { sent };
    }

    private async runWorkspace(workspaceId: string, cfg: ReturnType<typeof parseLinkSettings>, now: number): Promise<boolean> {
        if (!cfg.weeklyEmail) return false;
        if (cfg.lastSentAt && now - Date.parse(cfg.lastSentAt) < WEEK_MS) return false;

        // The finder applies the never-link list and dismissed pairs.
        const found = await this.seo.internalLinks(workspaceId, true);
        // A finder error throws before this point, so the week is not marked done.
        await this.seo.markDigestRun(workspaceId, new Date(now).toISOString());
        const opps = found.opportunities;
        if (opps.length === 0) return false;

        const members = await this.prisma.membership.findMany({
            where: { workspaceId },
            include: { role: { select: { key: true } }, user: { select: { id: true, email: true, name: true, isActive: true } } },
        });
        const to = members.filter((m) => RECIPIENT_ROLES.has(m.role.key) && m.user?.isActive !== false);
        if (!to.length) return false;

        const siteUrl = await this.sitePages.siteUrl(workspaceId);
        const n = opps.length;
        // One email each (the new template), so the generic alert email is skipped.
        await this.notifications.createMany(
            workspaceId,
            to.map((m) => m.userId),
            { type: DIGEST_TYPE, title: `${n} internal link ${n === 1 ? "opportunity" : "opportunities"} to review`, href: DIGEST_HREF },
            { email: false },
        );
        for (const m of to) {
            if (!m.user?.email) continue;
            await this.mail.sendTemplate(workspaceId, DIGEST_KEY, m.user.email, linkDigestVars(opps, siteUrl, m.user.name ?? "there")).catch(() => {});
        }
        return true;
    }
}
