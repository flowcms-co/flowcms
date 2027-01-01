import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import type { Prisma } from "@flowcms/db";
import { can, escapeHtml, PERMISSIONS } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { MailService } from "../mail/mail.service";
import { RedisService } from "../redis/redis.service";
import { RBAC_PORT, type RbacPort } from "../content/rbac.port";

/** User.notificationPrefs key: "Email me when any page is published". Off unless true. */
export const PUBLISH_MAIL_PREF = "n7";

const TICK_MS = 60_000;
/** Send once publishing has been quiet this long... */
const QUIET_MS = 5 * 60_000;
/** ...or once the oldest unsent publish has waited this long (a long bulk run). */
const MAX_WAIT_MS = 30 * 60_000;
/** Rows younger than this wait for the next tick, so a write still landing isn't skipped. */
const SETTLE_MS = 10_000;
/** Publishes older than this are never mailed (long outage, or a mail provider that keeps failing). */
const LOOKBACK_MS = 24 * 3_600_000;
const MAX_LISTED = 20;
const STUDIO = process.env.STUDIO_URL ?? "http://localhost:3000";

/** Longest wait between tries after the mail provider fails. */
const MAX_BACKOFF_MS = 60 * 60_000;

/** What a role may be told about: nothing without content.read, else all types or the allowed ones. */
export async function summaryScope(role: { permissions: unknown; allowedTypeIds: unknown }, rbac?: RbacPort) {
    const read = can(role.permissions as string[], PERMISSIONS.CONTENT_READ);
    const typeIds = read && rbac ? await rbac.allowedTypeIds({ allowedTypeIds: (role.allowedTypeIds as string[] | null) ?? [] }) : null;
    return { read, typeIds };
}

type Member = {
    id: string;
    workspaceId: string;
    publishMailAt: Date | null;
    user: { email: string; name: string | null };
    role: { permissions: unknown; allowedTypeIds: unknown };
};

/**
 * One grouped "pages published" email per opted-in member. The activity log is the
 * queue: every publish writes a row there (scheduled ones too), so nothing is held
 * in memory and a restart loses nothing. Membership.publishMailAt marks how far
 * each member has been mailed.
 */
@Injectable()
export class PublishMailService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger("PublishMail");
    private timer?: ReturnType<typeof setInterval>;
    private running = false;
    /** Failed sends by workspace and by member. In memory: a restart simply tries once more. */
    private readonly backoff = new Map<string, { fails: number; until: number }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly mail: MailService,
        private readonly redis: RedisService,
        @Optional() @Inject(RBAC_PORT) private readonly rbac?: RbacPort,
    ) {}

    onModuleInit() {
        this.timer = setInterval(() => void this.run(), TICK_MS);
        this.timer.unref?.();
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
    }

    /** One pass over all members. Returns the number of emails sent. */
    async run(now = new Date()): Promise<number> {
        if (this.running) return 0;
        this.running = true;
        let sent = 0;
        try {
            if (!(await this.redis.tryAcquire("sched:publish-mail", TICK_MS - 5_000))) return 0;
            const optedIn: Prisma.UserWhereInput = { notificationPrefs: { path: [PUBLISH_MAIL_PREF], equals: true } };
            // Switching off forgets the position, so switching on again doesn't mail old history.
            // (Checked in code: a JSON "not equals" filter skips users with no key at all.)
            const marked = await this.prisma.membership.findMany({
                where: { publishMailAt: { not: null } },
                select: { id: true, user: { select: { notificationPrefs: true } } },
            });
            const off = marked.filter((m) => (m.user.notificationPrefs as Record<string, unknown> | null)?.[PUBLISH_MAIL_PREF] !== true);
            if (off.length) await this.prisma.membership.updateMany({ where: { id: { in: off.map((m) => m.id) } }, data: { publishMailAt: null } });
            const members: Member[] = await this.prisma.membership.findMany({
                where: { user: { isActive: true, ...optedIn } },
                select: { id: true, workspaceId: true, publishMailAt: true, user: { select: { email: true, name: true } }, role: { select: { permissions: true, allowedTypeIds: true } } },
            });
            // Those whose sends have failed go last, so one bad address can't hold back the rest.
            const fails = (m: Member) => this.backoff.get(`m:${m.id}`)?.fails ?? 0;
            const waiting = (key: string) => (this.backoff.get(key)?.until ?? 0) > +now;
            for (const m of [...members].sort((a, b) => fails(a) - fails(b))) {
                // A failure just now also skips the rest of that workspace in this pass.
                if (waiting(`w:${m.workspaceId}`) || waiting(`m:${m.id}`)) continue;
                try {
                    if (await this.sendFor(m, now)) sent += 1;
                } catch (e) {
                    this.failed(m, now);
                    this.logger.warn(`publish email failed: ${e instanceof Error ? e.message : e}`);
                }
            }
        } catch (e) {
            this.logger.warn(`publish email run failed: ${e instanceof Error ? e.message : e}`);
        } finally {
            this.running = false;
        }
        return sent;
    }

    /** Wait 1, 2, 4... minutes before the next try, up to an hour. */
    private failed(m: Member, now: Date) {
        for (const key of [`w:${m.workspaceId}`, `m:${m.id}`]) {
            const fails = (this.backoff.get(key)?.fails ?? 0) + 1;
            this.backoff.set(key, { fails, until: +now + Math.min(TICK_MS * 2 ** (fails - 1), MAX_BACKOFF_MS) });
        }
    }

    /** Move a member's position only if it is still where we saw it (another copy may have moved it). */
    private async move(id: string, from: Date | null, to: Date | null) {
        const r = await this.prisma.membership.updateMany({ where: { id, publishMailAt: from }, data: { publishMailAt: to } });
        return r.count === 1;
    }

    private async sendFor(m: Member, now: Date): Promise<boolean> {
        const scope = await summaryScope(m.role, this.rbac);
        if (!scope.read) return false;
        let position = m.publishMailAt;
        if (!position) {
            // Switched on straight in the database since the last check: cover that gap.
            position = new Date(+now - TICK_MS - SETTLE_MS);
            if (!(await this.move(m.id, null, position))) return false;
        }
        const since = new Date(Math.max(+position, +now - LOOKBACK_MS));
        const cutoff = new Date(+now - SETTLE_MS);
        const types = await this.prisma.contentType.findMany({ where: { workspaceId: m.workspaceId }, select: { id: true, apiId: true, name: true } });
        const allowed = scope.typeIds;
        const where: Prisma.AuditLogWhereInput = {
            ...(allowed ? { entryType: { in: types.filter((t) => allowed.includes(t.id)).map((t) => t.apiId) } } : {}),
            workspaceId: m.workspaceId,
            createdAt: { gt: since, lte: cutoff },
            // "Restore and publish" is logged as a restore, not as a publish.
            OR: [{ action: "content.publish" }, { action: "content.restore", metadata: { path: ["mode"], equals: "publish" } }],
            // Never what an API token published (or scheduled): only what people did.
            AND: [{ OR: [{ actorRole: null }, { actorRole: { not: "API token" } }] }],
        };
        const oldest = await this.prisma.auditLog.findFirst({ where, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
        if (!oldest) return false;
        const newest = await this.prisma.auditLog.findFirst({ where, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
        if (+now - +newest!.createdAt < QUIET_MS && +now - +oldest.createdAt < MAX_WAIT_MS) return false;

        // One line per page, however many times it was published in the window.
        const pages = await this.prisma.auditLog.groupBy({ by: ["resourceId"], where });
        const listed = await this.prisma.auditLog.findMany({
            where,
            distinct: ["resourceId"],
            orderBy: { createdAt: "desc" },
            take: MAX_LISTED,
            select: { resourceId: true, title: true, entryType: true },
        });
        const typeName = new Map(types.map((t) => [t.apiId, t.name]));
        const items = listed
            .map((r) => {
                const type = typeName.get(r.entryType ?? "") ?? r.entryType ?? "Page";
                return `<a href="${escapeHtml(`${STUDIO}/content/editor?id=${r.resourceId}`)}">${escapeHtml(r.title ?? "Untitled")}</a> (${escapeHtml(type)})`;
            })
            .join("<br>");
        const count = pages.length;
        // Claim before sending, so no other copy (and no crash afterwards) sends it again.
        if (!(await this.move(m.id, position, cutoff))) return false;
        let res;
        try {
            res = await this.mail.sendTemplate(m.workspaceId, "publish_summary", m.user.email, {
                name: escapeHtml(m.user.name ?? "there"),
                count: String(count),
                plural: count === 1 ? "" : "s",
                items,
                more: count > listed.length ? `And ${count - listed.length} more.` : "",
            });
        } catch (e) {
            await this.move(m.id, cutoff, position);
            throw e;
        }
        if (res.sent || res.reason === "email-not-configured") {
            this.backoff.delete(`w:${m.workspaceId}`);
            this.backoff.delete(`m:${m.id}`);
            return res.sent;
        }
        this.failed(m, now);
        // Hand the publishes back for a later try, unless the server may already have the email.
        if (!res.maybeAccepted) await this.move(m.id, cutoff, position);
        return false;
    }
}
