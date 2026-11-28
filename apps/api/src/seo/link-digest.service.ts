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

// Six days, not seven: a digest sent at 09:30 one Monday must not push the next one past the following Monday 09:00.
const WEEK_MS = 6 * 86400_000;
const MONDAY = 1;
const SEND_FROM_HOUR_UTC = 9;
// The user setting "Weekly internal link opportunities email" (Settings > Profile), on by default. Only an explicit off skips a member.
const USER_DIGEST_PREF = "n6";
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
    private readonly bootAt = Date.now();
    private warnedNoMail = false;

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
                // Never within an hour of a deploy: the app is still warming up and a restart loop would re-run this.
                if (Date.now() - this.bootAt < TICK_MS + 60_000) return;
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
        // Mondays from 09:00 UTC only: one of that day's hourly ticks picks it up.
        const d = new Date(now);
        if (d.getUTCDay() !== MONDAY || d.getUTCHours() < SEND_FROM_HOUR_UTC) return { sent: 0 };
        if (!(await this.license.has("link_assist"))) return { sent: 0 };
        const workspaces = await this.prisma.workspace.findMany({ select: { id: true, linkAssistConfig: true } });
        let sent = 0;
        for (const w of workspaces) {
            try {
                if (!parseLinkSettings(w.linkAssistConfig).weeklyEmail) continue;
                if (await this.runWorkspace(w.id, now)) sent += 1;
            } catch (e) {
                this.logger.warn(`link digest failed for ${w.id}: ${e instanceof Error ? e.message : e}`);
            }
        }
        return { sent };
    }

    private async runWorkspace(workspaceId: string, now: number): Promise<boolean> {
        // Read again here: the pass over many workspaces is long, and the stored time or switch may have changed since the list was read.
        const cfg = await this.seo.linkSettings(workspaceId);
        if (!cfg.weeklyEmail) return false;
        if (cfg.lastSentAt && now - Date.parse(cfg.lastSentAt) < WEEK_MS) return false;
        // No mail provider: skip without using up the week, and say so once.
        if (!(await this.mail.status(workspaceId)).connected) {
            if (!this.warnedNoMail) { this.warnedNoMail = true; this.logger.log("no mail provider configured: link digest skipped until one is connected"); }
            return false;
        }

        // The finder applies the never-link list and dismissed pairs; it reads the cached crawl and never starts one.
        const found = await this.seo.internalLinks(workspaceId, true, true);
        const opps = found.opportunities;
        if (opps.length === 0) return false;

        const members = await this.prisma.membership.findMany({
            where: { workspaceId },
            include: { role: { select: { key: true } }, user: { select: { id: true, email: true, name: true, isActive: true, notificationPrefs: true } } },
        });
        const to = members.filter((m) => RECIPIENT_ROLES.has(m.role.key) && m.user?.isActive !== false);
        if (!to.length) return false;
        // A member who switched the weekly SEO digest off in their own profile gets no email (the in-app note stays).
        const mailTo = to.filter((m) => m.user?.email && (m.user.notificationPrefs as Record<string, unknown> | null)?.[USER_DIGEST_PREF] !== false);

        const siteUrl = await this.sitePages.siteUrl(workspaceId);
        let sentMails = 0;
        for (const m of mailTo) {
            const r = await this.mail.sendTemplate(workspaceId, DIGEST_KEY, m.user!.email, linkDigestVars(opps, siteUrl, m.user!.name ?? "there")).catch(() => ({ sent: false }));
            if (r.sent) sentMails += 1;
        }
        // Mail was possible but none went out: leave the week open so the next Monday tick tries again.
        if (mailTo.length && !sentMails) return false;

        const n = opps.length;
        // One email each (the new template), so the generic alert email is skipped.
        await this.notifications.createMany(
            workspaceId,
            to.map((m) => m.userId),
            { type: DIGEST_TYPE, title: `${n} internal link ${n === 1 ? "opportunity" : "opportunities"} to review`, href: DIGEST_HREF },
            { email: false },
        );
        await this.seo.markDigestRun(workspaceId, new Date(now).toISOString());
        return true;
    }
}
