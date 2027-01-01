import { currentActor } from "../common/request-context";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { escapeHtml } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { MailService } from "../mail/mail.service";
import { RealtimeGateway } from "../realtime/realtime.gateway";
import { PUBLISH_MAIL_PREF, summaryScope } from "./publish-mail.service";
import { RBAC_PORT, type RbacPort } from "../content/rbac.port";

export type NotificationInput = { type: string; title: string; body?: string; href?: string; viaToken?: boolean };

const REVIEWER_ROLES = new Set(["super_admin", "admin", "search_strategist"]);
const STUDIO = process.env.STUDIO_URL ?? "http://localhost:3000";

/** The profile toggle (User.notificationPrefs key) that controls each notice's email. */
const EMAIL_PREF: Record<string, string> = {
    review_requested: "n1",
    approved: "n1",
    changes_requested: "n1",
    scheduled: "n1",
    published: "n2",
    mention: "n3",
    // "n5" (the older switch for these) is ignored: it was saved as off by default.
    job: "n8",
};

@Injectable()
export class NotificationsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly mail: MailService,
        private readonly realtime: RealtimeGateway,
        @Optional() @Inject(RBAC_PORT) private readonly rbac?: RbacPort,
    ) {}

    /** Push the new notification + fresh unread count to the user's live sockets. */
    private async pushRealtime(workspaceId: string, userId: string, created?: unknown) {
        try {
            if (created) this.realtime.emitToUser(userId, "notification:new", created);
            const { count } = await this.unreadCount(workspaceId, userId);
            this.realtime.emitToUser(userId, "notification:count", { count });
        } catch {
            /* realtime is best-effort */
        }
    }

    /** Create one notification + fire a best-effort email alert (no-op without SMTP). */
    async create(workspaceId: string, userId: string, n: NotificationInput, opts: { email?: boolean; alwaysEmail?: boolean } = {}) {
        const created = await this.store(workspaceId, userId, n);
        void this.pushRealtime(workspaceId, userId, created);
        if (opts.email !== false) void this.emailAlert(workspaceId, userId, n, opts.alwaysEmail).catch(() => {});
        return created;
    }

    /** Create the same notification for several users (deduped). */
    async createMany(workspaceId: string, userIds: (string | null | undefined)[], n: NotificationInput, opts: { email?: boolean } = {}) {
        const ids = [...new Set(userIds.filter(Boolean) as string[])];
        if (ids.length === 0) return { count: 0 };
        // A script's notices are batched one by one (see store); a person's go in together.
        if (currentActor().tokenId) for (const userId of ids) await this.store(workspaceId, userId, n);
        else await this.prisma.notification.createMany({ data: ids.map((userId) => ({ workspaceId, userId, ...n })) });
        for (const userId of ids) {
            void this.pushRealtime(workspaceId, userId);
            if (opts.email !== false) void this.emailAlert(workspaceId, userId, n).catch(() => {});
        }
        return { count: ids.length };
    }

    /** Save a notice. What an API token causes is marked (it is never mailed, digests included), and
     *  repeats of one kind within the hour become one unread notice with a count, so a script that
     *  goes through thousands of pages does not flood the bell. */
    private async store(workspaceId: string, userId: string, n: NotificationInput) {
        if (!currentActor().tokenId) return this.prisma.notification.create({ data: { workspaceId, userId, ...n } });
        const open = await this.prisma.notification.findFirst({
            where: { workspaceId, userId, type: n.type, viaToken: true, read: false, createdAt: { gt: new Date(Date.now() - 3_600_000) } },
            orderBy: { createdAt: "desc" },
        });
        if (!open) return this.prisma.notification.create({ data: { workspaceId, userId, ...n, viaToken: true } });
        const more = Number(/\(and (\d+) more\)$/.exec(open.body ?? "")?.[1] ?? 0) + 1;
        return this.prisma.notification.update({ where: { id: open.id }, data: { ...n, body: `${n.body ?? n.title} (and ${more} more)`, createdAt: new Date() } });
    }

    private async emailAlert(workspaceId: string, userId: string, n: NotificationInput, always = false) {
        // Nothing done with an API token or agent token sends mail: the bell and the activity log have it.
        if (currentActor().tokenId) return;
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, notificationPrefs: true } });
        if (!user?.email) return;
        const prefs = (user.notificationPrefs ?? {}) as Record<string, unknown>;
        // Only an explicit "off" stops the email; a user who never saved toggles gets it.
        const key = EMAIL_PREF[n.type];
        if (!always && key && prefs[key] === false) return;
        // The publish summary email already covers this one.
        if (n.type === "published" && prefs[PUBLISH_MAIL_PREF] === true && (await this.inSummary(workspaceId, userId, n.href))) return;
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } });
        await this.mail.sendTemplate(workspaceId, "alert", user.email, {
            name: user.name ?? "there",
            workspace: ws?.name ?? "Flow CMS",
            title: n.title,
            body: n.body ?? "",
            link: STUDIO + (n.href ?? "/notifications"),
        });
    }

    /** Whether the user's publish summary will list the entry this notice links to. */
    private async inSummary(workspaceId: string, userId: string, href?: string) {
        const m = await this.prisma.membership.findFirst({ where: { workspaceId, userId }, select: { role: { select: { permissions: true, allowedTypeIds: true } } } });
        if (!m) return false;
        const scope = await summaryScope(m.role, this.rbac);
        if (!scope.read) return false;
        if (!scope.typeIds) return true;
        const id = href?.split("id=")[1];
        const entry = id ? await this.prisma.contentEntry.findFirst({ where: { id, workspaceId }, select: { contentTypeId: true } }) : null;
        return !!entry && scope.typeIds.includes(entry.contentTypeId);
    }

    /** Members who should be notified of review-worthy events (excluding the actor). */
    async reviewers(workspaceId: string, exceptUserId?: string): Promise<string[]> {
        const members = await this.prisma.membership.findMany({
            where: { workspaceId },
            include: { role: { select: { key: true } } },
        });
        return members.filter((m) => REVIEWER_ROLES.has(m.role.key) && m.userId !== exceptUserId).map((m) => m.userId);
    }

    list(workspaceId: string, userId: string, opts: { limit?: number; unreadOnly?: boolean }) {
        return this.prisma.notification.findMany({
            where: { workspaceId, userId, ...(opts.unreadOnly ? { read: false } : {}) },
            orderBy: { createdAt: "desc" },
            take: Math.min(Math.max(opts.limit ?? 30, 1), 100),
        });
    }

    async unreadCount(workspaceId: string, userId: string) {
        return { count: await this.prisma.notification.count({ where: { workspaceId, userId, read: false } }) };
    }

    async markRead(workspaceId: string, userId: string, id: string) {
        await this.prisma.notification.updateMany({ where: { id, workspaceId, userId }, data: { read: true } });
        return { ok: true };
    }

    async markAllRead(workspaceId: string, userId: string) {
        await this.prisma.notification.updateMany({ where: { workspaceId, userId, read: false }, data: { read: true } });
        return { ok: true };
    }

    // ── Email digests ────────────────────────────────────────────────────────
    async getPreferences(userId: string) {
        const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { digestFrequency: true, lastDigestAt: true } });
        return { digestFrequency: u?.digestFrequency ?? "off", lastDigestAt: u?.lastDigestAt ?? null };
    }

    async setPreferences(userId: string, digestFrequency: "off" | "daily" | "weekly") {
        // Stamp lastDigestAt when enabling so the first digest arrives after a full window.
        await this.prisma.user.update({
            where: { id: userId },
            data: { digestFrequency, ...(digestFrequency !== "off" ? { lastDigestAt: new Date() } : {}) },
        });
        return this.getPreferences(userId);
    }

    /** Build a digest of notifications since `since` (or last 7 days) for a user. */
    private async buildDigest(workspaceId: string, userId: string, since: Date | null) {
        const from = since ?? new Date(Date.now() - 7 * 86400_000);
        const items = await this.prisma.notification.findMany({
            where: { workspaceId, userId, createdAt: { gt: from }, viaToken: false },
            orderBy: { createdAt: "desc" },
            take: 25,
        });
        return items;
    }

    /** Send one user's digest now (used by the scheduler + the "send test" action). */
    async sendDigest(workspaceId: string, userId: string, opts: { force?: boolean } = {}) {
        const user = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { email: true, name: true, digestFrequency: true, lastDigestAt: true },
        });
        if (!user?.email) return { sent: false, count: 0, reason: "no-email" };
        const items = await this.buildDigest(workspaceId, userId, opts.force ? null : user.lastDigestAt);
        if (items.length === 0 && !opts.force) return { sent: false, count: 0, reason: "nothing-new" };

        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } });
        const list =
            "<ul>" +
            items
                .map((n) => `<li><b>${escapeHtml(n.title)}</b>${n.body ? ` — ${escapeHtml(n.body)}` : ""}</li>`)
                .join("") +
            "</ul>";
        const res = await this.mail.sendTemplate(workspaceId, "digest", user.email, {
            name: user.name ?? "there",
            workspace: ws?.name ?? "Flow CMS",
            count: String(items.length),
            plural: items.length === 1 ? "" : "s",
            items: items.length ? list : "<p>No new activity.</p>",
            link: STUDIO + "/notifications",
        });
        await this.prisma.user.update({ where: { id: userId }, data: { lastDigestAt: new Date() } });
        return { sent: true, count: items.length, delivery: res };
    }

    /** Scheduler tick: send digests to users whose window has elapsed. */
    async runDigests() {
        const now = Date.now();
        const users = await this.prisma.user.findMany({
            where: { digestFrequency: { in: ["daily", "weekly"] }, isActive: true },
            select: { id: true, digestFrequency: true, lastDigestAt: true, memberships: { select: { workspaceId: true }, take: 1 } },
        });
        let sent = 0;
        for (const u of users) {
            const windowMs = u.digestFrequency === "weekly" ? 7 * 86400_000 : 86400_000;
            const due = !u.lastDigestAt || now - +u.lastDigestAt >= windowMs;
            const workspaceId = u.memberships[0]?.workspaceId;
            if (!due || !workspaceId) continue;
            try {
                const r = await this.sendDigest(workspaceId, u.id);
                if (r.sent) sent += 1;
            } catch {
                /* best-effort per user */
            }
        }
        return { processed: users.length, sent };
    }
}
