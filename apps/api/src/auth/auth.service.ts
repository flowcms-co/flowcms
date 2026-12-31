import {
    BadRequestException,
    Inject,
    Injectable,
    InternalServerErrorException,
    Logger,
    Optional,
    UnauthorizedException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import * as QRCode from "qrcode";
import { decryptSecret, dummyPasswordHash, encryptSecret, generateToken, hashPassword, hashToken, passwordNeedsRehash, verifyPassword } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { MailService } from "../mail/mail.service";
import { AvatarsService } from "../avatars/avatars.service";
import { AuditService } from "../audit/audit.service";
import { SESSION_IDLE_TTL_MS, SESSION_TTL_MS } from "./constants";
import { SigninDto, UpdateAvatarDto } from "./dto";
import { SESSION_POLICY_PORT, type SessionPolicyPort } from "./session-policy.port";
import type { AuthUser } from "./types";
import { resetFingerprint, resetLink, verifyResetToken } from "./reset-token";
import { assertPersonName } from "../common/actor";
import { PUBLISH_MAIL_PREF } from "../notifications/publish-mail.service";

const STUDIO = process.env.STUDIO_URL ?? "http://localhost:3000";

// Accept the previous/current/next TOTP step (±30s) to tolerate clock skew and
// the few seconds between reading a code and submitting it.
authenticator.options = { window: 1 };

/** Per-account lockout: this many consecutive failed sign-ins (password or 2FA)
 *  lock the account for LOCK_MS. Complements the per-IP throttle, which a
 *  distributed attack spreads across many addresses. */
export const MAX_FAILED_LOGINS = 10;
export const LOCK_MS = 15 * 60_000;
/** The one sign-in failure message: never says whether the email exists or is locked. */
const BAD_CREDENTIALS = "Invalid email or password.";

/** j***@domain.com: enough for an operator to recognise, not a plain address in the log. */
export function maskEmail(email: string): string {
    const at = email.lastIndexOf("@");
    if (at < 1) return "***";
    return `${email[0]}***${email.slice(at)}`;
}

/** The TOTP time step `code` is valid for (within the ±1 window), or null. */
function totpStep(code: string, secret: string): number | null {
    const delta = authenticator.checkDelta(code, secret);
    if (delta === null) return null;
    return Math.floor(Date.now() / 1000 / 30) + delta;
}

@Injectable()
export class AuthService {
    private readonly logger = new Logger(AuthService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly mail: MailService,
        private readonly avatars: AvatarsService,
        private readonly audit: AuditService,
        // EE `ip_policies`: IP allowlist + session policy. Absent (unenforced) in Community.
        @Optional() @Inject(SESSION_POLICY_PORT) private readonly sessionPolicy?: SessionPolicyPort,
    ) {}

    private async primaryWorkspaceId(userId: string): Promise<string | null> {
        const m = await this.prisma.membership.findFirst({ where: { userId }, orderBy: { createdAt: "asc" }, select: { workspaceId: true } });
        return m?.workspaceId ?? null;
    }

    /** Best-effort auth audit (no-ops if the user has no workspace yet). Never
     *  throws into the caller — a logging failure must not break the action it
     *  records (e.g. a transient DB error during the workspace lookup must not
     *  turn a successful signin into a 500). */
    private async auditAuth(userId: string, action: string, ip?: string, metadata?: Record<string, unknown>) {
        try {
            const workspaceId = await this.primaryWorkspaceId(userId);
            if (workspaceId) this.audit.record({ workspaceId, userId, action, resource: "User", resourceId: userId, ip, metadata });
        } catch {
            /* audit is best-effort */
        }
    }

    /** Update the current user's avatar vibe (style / presentation / color). */
    async updateAvatar(userId: string, dto: UpdateAvatarDto) {
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
        const profile = this.avatars.profileFrom({ style: dto.avatarStyle, gender: dto.gender, bg: dto.avatarBg, name: user?.name ?? null, email: user?.email ?? "" });
        await this.prisma.user.update({ where: { id: userId }, data: profile });
        return this.buildAuthUser(userId);
    }

    /** Update the signed-in user's display name + job title. */
    async updateProfile(userId: string, dto: { name?: string; title?: string }) {
        assertPersonName(dto.name);
        await this.prisma.user.update({
            where: { id: userId },
            data: {
                ...(dto.name !== undefined ? { name: dto.name.trim() || null } : {}),
                ...(dto.title !== undefined ? { title: dto.title.trim() || null } : {}),
            },
        });
        return this.buildAuthUser(userId);
    }

    /** Evidence trail for a consent event: server-observed IP, the public IP the
     *  browser reported for itself (free lookup, best-effort), and the user agent
     *  parsed with ua-parser-js. Append-only; never throws. */
    async recordConsent(
        userId: string,
        source: "setup" | "prompt",
        meta?: { ip?: string; clientIp?: string; userAgent?: string },
    ) {
        try {
            // Loaded on demand: consent events are rare (once per account), so the
            // parser never costs boot time or memory on the hot path.
            const { UAParser } = meta?.userAgent ? await import("ua-parser-js") : { UAParser: null };
            const ua = UAParser && meta?.userAgent ? new UAParser(meta.userAgent).getResult() : null;
            await this.prisma.consentRecord.create({
                data: {
                    userId,
                    source,
                    termsAccepted: true,
                    marketingAccepted: true,
                    ip: meta?.ip?.slice(0, 64) || null,
                    clientIp: meta?.clientIp?.slice(0, 64) || null,
                    userAgent: meta?.userAgent?.slice(0, 512) || null,
                    browser: ua?.browser?.name ? `${ua.browser.name}${ua.browser.version ? ` ${ua.browser.version}` : ""}`.slice(0, 120) : null,
                    os: ua?.os?.name ? `${ua.os.name}${ua.os.version ? ` ${ua.os.version}` : ""}`.slice(0, 120) : null,
                    device: (ua?.device?.type || (ua?.browser?.name ? "desktop" : null))?.slice(0, 40) || null,
                },
            });
        } catch {
            /* the acceptance itself must never fail on evidence writing */
        }
    }

    /** Record Terms acceptance + email opt-in for the signed-in user (accounts
     *  created before consent capture existed are asked once in-app). The
     *  original timestamps are kept if consent was somehow already recorded. */
    async acceptConsent(userId: string, meta?: { ip?: string; clientIp?: string; userAgent?: string }) {
        const now = new Date();
        const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { termsAcceptedAt: true, marketingOptInAt: true } });
        await this.prisma.user.update({
            where: { id: userId },
            data: {
                termsAcceptedAt: u?.termsAcceptedAt ?? now,
                marketingOptInAt: u?.marketingOptInAt ?? now,
            },
        });
        await this.recordConsent(userId, "prompt", meta);
        return this.buildAuthUser(userId);
    }

    /** Change the signed-in user's password, verifying the current one first. */
    async changePassword(userId: string, current: string, next: string, ip?: string, currentToken?: string) {
        if (!next || next.length < 12) throw new BadRequestException("New password must be at least 12 characters.");
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
        if (!user?.passwordHash || !(await verifyPassword(current, user.passwordHash))) {
            throw new BadRequestException("Your current password is incorrect.");
        }
        await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(next) } });
        // Sign out every other session (a stolen one included); keep the one making the change.
        await this.prisma.session.deleteMany({
            where: { userId, ...(currentToken ? { NOT: { tokenHash: hashToken(currentToken) } } : {}) },
        });
        await this.auditAuth(userId, "auth.password_changed", ip);
        return { ok: true };
    }

    /** Read the signed-in user's email-notification preferences. */
    async getNotificationPrefs(userId: string) {
        const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true, digestFrequency: true } });
        return { prefs: (u?.notificationPrefs ?? {}) as Record<string, boolean>, digestFrequency: u?.digestFrequency ?? "off" };
    }

    /** Save one email switch and/or the digest frequency. Merged in the database, so
     *  switches that weren't touched keep their value. */
    async setNotificationPrefs(userId: string, prefs: Record<string, boolean>, digestFrequency?: string) {
        const changed = Object.entries(prefs).filter(([, v]) => typeof v === "boolean");
        // A studio tab from before an upgrade sends every switch, stale ones included.
        if (changed.length > 1) throw new BadRequestException("Reload the page, then change the switch again.");
        if (changed.length) {
            const patch = Object.fromEntries(changed);
            const on = patch[PUBLISH_MAIL_PREF];
            // The publish summary counts from the moment it is switched on.
            if (on === true) {
                const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
                if ((u?.notificationPrefs as Record<string, unknown> | null)?.[PUBLISH_MAIL_PREF] !== true) {
                    await this.prisma.membership.updateMany({ where: { userId }, data: { publishMailAt: new Date() } });
                }
            } else if (on === false) {
                await this.prisma.membership.updateMany({ where: { userId }, data: { publishMailAt: null } });
            }
            await this.prisma.$executeRaw`UPDATE "User" SET "notificationPrefs" = (CASE WHEN jsonb_typeof("notificationPrefs") = 'object' THEN "notificationPrefs" ELSE '{}'::jsonb END) || ${JSON.stringify(patch)}::jsonb WHERE "id" = ${userId}`;
        }
        if (digestFrequency && ["off", "daily", "weekly"].includes(digestFrequency)) {
            await this.prisma.user.update({ where: { id: userId }, data: { digestFrequency } });
        }
        return { ok: true };
    }

    /** Delete the signed-in user's own account (password-confirmed). Refuses if
     *  they're the last owner of a workspace, so nothing is orphaned. */
    async deleteAccount(userId: string, password: string) {
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
        if (!user?.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
            throw new BadRequestException("Password is incorrect.");
        }
        const owned = await this.prisma.membership.findMany({ where: { userId, role: { key: "super_admin" } }, select: { workspaceId: true } });
        for (const m of owned) {
            const owners = await this.prisma.membership.count({ where: { workspaceId: m.workspaceId, role: { key: "super_admin" } } });
            if (owners <= 1) {
                throw new BadRequestException("You're the only owner of a workspace. Transfer ownership or delete the workspace first.");
            }
        }
        // Deactivate + anonymize rather than hard-delete: a hard delete cascades the
        // user's Sessions and nulls their AuditLog rows, letting an insider erase their
        // own trail (SECURITY_AUDIT_REPORT F-04). The row is kept (audit integrity);
        // the email is released + scrubbed of PII and the login disabled.
        await this.prisma.session.deleteMany({ where: { userId } });
        await this.prisma.membership.deleteMany({ where: { userId } });
        await this.prisma.user.update({
            where: { id: userId },
            data: { isActive: false, email: `deleted_${userId}@deleted.invalid`, name: null, passwordHash: null, twoFactorSecret: null, twoFactorEnabled: false, twoFactorBackupCodes: [] },
        });
        return { ok: true };
    }

    private async defaultWorkspace() {
        const ws = await this.prisma.workspace.findUnique({ where: { slug: "default" } });
        if (!ws) {
            throw new InternalServerErrorException(
                "Default workspace not found. Run `npm run db:seed`.",
            );
        }
        return ws;
    }

    async signin(
        dto: SigninDto,
        meta?: { userAgent?: string; ip?: string },
    ): Promise<{ token: string; user: AuthUser } | { twoFactorRequired: true }> {
        const email = dto.email.toLowerCase().trim();
        const user = await this.prisma.user.findUnique({ where: { email } });
        const locked = !!user?.lockedUntil && user.lockedUntil > new Date();
        if (!user || !user.passwordHash || locked) {
            // Same scrypt cost as a real check, so timing doesn't reveal which emails exist.
            await verifyPassword(dto.password, await dummyPasswordHash());
            if (locked) await this.auditAuth(user!.id, "auth.signin_failed", meta?.ip, { reason: "locked" });
            throw new UnauthorizedException(BAD_CREDENTIALS);
        }
        if (!(await verifyPassword(dto.password, user.passwordHash))) {
            await this.recordFailedLogin(user.id);
            await this.auditAuth(user.id, "auth.signin_failed", meta?.ip, { reason: "bad_password" });
            throw new UnauthorizedException(BAD_CREDENTIALS);
        }
        if (!user.isActive) {
            await this.auditAuth(user.id, "auth.signin_failed", meta?.ip, { reason: "disabled" });
            throw new UnauthorizedException("This account is disabled.");
        }
        // Enterprise (ip_policies): refuse sign-in from a disallowed network up front,
        // so a blocked IP gets a clear message instead of a session it can't use.
        if (this.sessionPolicy) {
            const wsId = await this.primaryWorkspaceId(user.id);
            if (wsId) await this.sessionPolicy.assertRequestAllowed(wsId, { ip: meta?.ip, sessionCreatedAt: new Date(), lastSeenAt: new Date() });
        }
        // Second factor: ask for a code, then verify it (TOTP or a backup code).
        if (user.twoFactorEnabled) {
            if (!dto.code) return { twoFactorRequired: true };
            if (!(await this.verifyTwoFactor(user, dto.code))) {
                await this.recordFailedLogin(user.id);
                await this.auditAuth(user.id, "auth.signin_failed", meta?.ip, { reason: "bad_2fa" });
                throw new UnauthorizedException("Invalid verification code.");
            }
        }
        // Good sign-in: clear the failure count, and upgrade an old-params hash now
        // that we hold the plaintext.
        const rehash = passwordNeedsRehash(user.passwordHash);
        if (user.failedLoginCount || user.lockedUntil || rehash) {
            await this.prisma.user.update({
                where: { id: user.id },
                data: { failedLoginCount: 0, lockedUntil: null, ...(rehash ? { passwordHash: await hashPassword(dto.password) } : {}) },
            });
        }
        const token = await this.createSession(user.id, meta);
        await this.auditAuth(user.id, "auth.signin", meta?.ip, user.twoFactorEnabled ? { mfa: true } : undefined);
        return { token, user: await this.buildAuthUser(user.id) };
    }

    /** Count a failed sign-in; the MAX_FAILED_LOGINS-th in a row locks the account for LOCK_MS. */
    private async recordFailedLogin(userId: string) {
        const { failedLoginCount } = await this.prisma.user.update({
            where: { id: userId },
            data: { failedLoginCount: { increment: 1 } },
            select: { failedLoginCount: true },
        });
        if (failedLoginCount >= MAX_FAILED_LOGINS) {
            await this.prisma.user.update({ where: { id: userId }, data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } });
        }
    }

    /** Build the public AuthUser shape for a user id. Thin public wrapper around
     *  buildAuthUser so other modules (e.g. the first-run setup claim) can return
     *  the same user payload the auth controller does. */
    async getAuthUser(userId: string, preferredWorkspaceId?: string | null): Promise<AuthUser> {
        return this.buildAuthUser(userId, preferredWorkspaceId);
    }

    async createSession(userId: string, meta?: { userAgent?: string; ip?: string }) {
        const { token, hash } = generateToken("sess");
        await this.prisma.session.create({
            data: {
                userId,
                tokenHash: hash,
                expiresAt: new Date(Date.now() + SESSION_TTL_MS),
                userAgent: meta?.userAgent,
                ip: meta?.ip,
            },
        });
        return token;
    }

    async validate(token: string, ip?: string): Promise<AuthUser | null> {
        const session = await this.prisma.session.findUnique({
            where: { tokenHash: hashToken(token) },
        });
        if (!session || session.expiresAt < new Date()) return null;
        let user: AuthUser;
        try {
            user = await this.buildAuthUser(session.userId, session.activeWorkspaceId);
        } catch {
            return null;
        }
        // Enterprise (ip_policies): IP allowlist + session age/idle. The port throws
        // (403 IP / 401 expired-idle) on violation — propagates to the guard as the
        // right status. No-op unless licensed. (Runs outside the try/catch so its
        // ForbiddenException isn't swallowed into a generic 401.)
        const now = Date.now();
        if (this.sessionPolicy) {
            await this.sessionPolicy.assertRequestAllowed(user.workspaceId, {
                ip,
                sessionCreatedAt: session.createdAt,
                lastSeenAt: session.lastSeenAt,
            });
        } else if (session.lastSeenAt && now - session.lastSeenAt.getTime() > SESSION_IDLE_TTL_MS) {
            // Community idle expiry (F-12). EE ip_policies handles this above when licensed.
            await this.prisma.session.delete({ where: { id: session.id } }).catch(() => {});
            return null;
        }
        // Track activity (throttled to one write/minute) so the idle check above and
        // the EE session policy both have a fresh lastSeenAt.
        if (!session.lastSeenAt || now - session.lastSeenAt.getTime() > 60_000) {
            void this.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
        }
        return user;
    }

    async signout(token: string) {
        const session = await this.prisma.session.findUnique({ where: { tokenHash: hashToken(token) }, select: { userId: true } });
        await this.prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
        if (session) await this.auditAuth(session.userId, "auth.signout");
    }

    /** Email a password-reset link. Always returns ok (never reveals if the email exists). */
    async forgotPassword(email: string) {
        const e = email.toLowerCase().trim();
        const user = await this.prisma.user.findUnique({
            where: { email: e },
            include: { memberships: { take: 1 } },
        });
        const membership = user?.memberships[0];
        if (user && membership) {
            const ws = await this.prisma.workspace.findUnique({ where: { id: membership.workspaceId }, select: { name: true } });
            const r = await this.mail.sendTemplate(membership.workspaceId, "reset_password", e, {
                name: user.name ?? "there",
                workspace: ws?.name ?? "Flow CMS",
                link: resetLink(user, STUDIO),
            });
            // The response stays "ok" either way (no account enumeration), so the
            // server log is the only place an operator can see the email never left.
            if (!r.sent) {
                // Masked: logs get shipped and shared; the operator knows their own address.
                this.logger.warn(
                    `Password reset email NOT sent to ${maskEmail(e)} (${r.reason ?? r.error ?? "unknown"}). ` +
                        `Recover from a shell on the server: node apps/api/dist/recover.js reset-password --email <the address> (see docs/RECOVERY.md).`,
                );
            }
        }
        return { ok: true };
    }

    /** Consume a reset token + set a new password (invalidates all sessions). */
    async resetPassword(token: string, newPassword: string) {
        const payload = verifyResetToken(token);
        if (!payload) {
            throw new BadRequestException("Invalid or expired reset link.");
        }
        if (!payload.uid || !payload.exp || payload.exp < Date.now()) {
            throw new BadRequestException("This reset link has expired. Request a new one.");
        }
        if (newPassword.length < 12) throw new BadRequestException("Password must be at least 12 characters.");
        // Single-use check: the fingerprint must still match the user's current
        // password. After any reset the hash changes, so a used/old link fails here.
        const target = await this.prisma.user.findUnique({ where: { id: payload.uid }, select: { passwordHash: true } });
        if ((payload.fp ?? "") !== resetFingerprint(target?.passwordHash)) {
            throw new BadRequestException("This reset link has already been used or expired. Request a new one.");
        }
        // A reset proves control of the inbox, so it also lifts any lockout.
        await this.prisma.user.update({ where: { id: payload.uid }, data: { passwordHash: await hashPassword(newPassword), failedLoginCount: 0, lockedUntil: null } });
        await this.prisma.session.deleteMany({ where: { userId: payload.uid } });
        await this.auditAuth(payload.uid, "auth.password_reset");
        return { ok: true };
    }

    // ─── Two-factor authentication (TOTP) ────────────────────────────────────

    /** Begin enrolment: make a secret (stored encrypted, not yet active) + a QR. */
    async startTwoFactor(userId: string) {
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
        if (!user) throw new UnauthorizedException();
        const secret = authenticator.generateSecret();
        await this.prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: encryptSecret(secret) } });
        const otpauth = authenticator.keyuri(user.email, "Flow CMS", secret);
        const qr = await QRCode.toDataURL(otpauth);
        return { secret, otpauth, qr };
    }

    /** Confirm a code against the pending secret, activate 2FA, return backup codes once. */
    async enableTwoFactor(userId: string, code: string, ip?: string) {
        const user = await this.prisma.user.findUnique({ where: { id: userId } });
        if (!user?.twoFactorSecret) throw new BadRequestException("Start 2FA setup first.");
        if (user.twoFactorEnabled) throw new BadRequestException("Two-factor is already enabled.");
        const secret = decryptSecret(user.twoFactorSecret);
        const step = totpStep(code.replace(/\D/g, ""), secret);
        if (step === null) {
            throw new BadRequestException("That code didn't match. Check your authenticator app and try again.");
        }
        const { plain, hashed } = this.makeBackupCodes();
        await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: true, twoFactorBackupCodes: hashed, totpLastStep: step } });
        await this.auditAuth(userId, "auth.2fa_enabled", ip);
        return { enabled: true, backupCodes: plain };
    }

    /** Turn 2FA off — requires a current code (TOTP or backup), then wipes the secret. */
    async disableTwoFactor(userId: string, code: string, ip?: string) {
        const user = await this.prisma.user.findUnique({ where: { id: userId } });
        if (!user?.twoFactorEnabled) {
            // Clear any abandoned pending-enrolment secret so it doesn't linger.
            if (user?.twoFactorSecret) await this.prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: null } });
            return { enabled: false };
        }
        if (!(await this.verifyTwoFactor(user, code))) throw new BadRequestException("Invalid verification code.");
        await this.prisma.user.update({
            where: { id: userId },
            data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorBackupCodes: [] },
        });
        await this.auditAuth(userId, "auth.2fa_disabled", ip);
        return { enabled: false };
    }

    /** Issue a fresh set of backup codes (invalidates the old ones); requires a code. */
    async regenerateBackupCodes(userId: string, code: string) {
        const user = await this.prisma.user.findUnique({ where: { id: userId } });
        if (!user?.twoFactorEnabled) throw new BadRequestException("Two-factor is not enabled.");
        if (!(await this.verifyTwoFactor(user, code))) throw new BadRequestException("Invalid verification code.");
        const { plain, hashed } = this.makeBackupCodes();
        await this.prisma.user.update({ where: { id: userId }, data: { twoFactorBackupCodes: hashed } });
        await this.auditAuth(userId, "auth.2fa_backup_regenerated");
        return { backupCodes: plain };
    }

    /** True if `code` is a valid TOTP for the secret OR an unused backup code (which it then consumes). */
    private async verifyTwoFactor(
        user: { id: string; twoFactorSecret: string | null; twoFactorBackupCodes: unknown },
        code: string,
    ): Promise<boolean> {
        const cleaned = code.replace(/[^a-zA-Z0-9]/g, "");
        if (user.twoFactorSecret) {
            let step: number | null = null;
            try {
                step = totpStep(cleaned.replace(/\D/g, ""), decryptSecret(user.twoFactorSecret));
            } catch {
                /* fall through to backup codes */
            }
            if (step !== null) {
                // Replay guard: claim this step atomically; a code from the same or an
                // earlier step (already used, or older than the last one) is refused.
                const { count } = await this.prisma.user.updateMany({
                    where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
                    data: { totpLastStep: step },
                });
                return count === 1;
            }
        }
        // Backup code: consume atomically so two concurrent logins can't both
        // spend the same one-time code (serializable txn — the loser aborts).
        const h = hashToken(cleaned.toUpperCase());
        try {
            return await this.prisma.$transaction(
                async (tx) => {
                    const fresh = await tx.user.findUnique({ where: { id: user.id }, select: { twoFactorBackupCodes: true } });
                    const codes = (fresh?.twoFactorBackupCodes as string[]) ?? [];
                    const idx = codes.indexOf(h);
                    if (idx < 0) return false;
                    codes.splice(idx, 1);
                    await tx.user.update({ where: { id: user.id }, data: { twoFactorBackupCodes: codes } });
                    return true;
                },
                { isolationLevel: "Serializable" },
            );
        } catch {
            return false; // serialization conflict → the other request already spent it
        }
    }

    private makeBackupCodes(): { plain: string[]; hashed: string[] } {
        // 64-bit codes (16 hex chars) — well beyond brute-forcing under the per-IP throttle.
        const plain = Array.from({ length: 10 }, () => randomBytes(8).toString("hex").toUpperCase());
        return { plain, hashed: plain.map((c) => hashToken(c)) };
    }

    private async buildAuthUser(userId: string, preferredWorkspaceId?: string | null): Promise<AuthUser> {
        // Resolve the active workspace: the session's chosen one when the user is
        // genuinely a member of it (a switched workspace), otherwise their first
        // membership. Re-validating membership here means a stale activeWorkspaceId
        // (e.g. access was revoked) safely falls back instead of leaking.
        const membership =
            (preferredWorkspaceId
                ? await this.prisma.membership.findFirst({
                      where: { userId, workspaceId: preferredWorkspaceId },
                      include: { user: true, role: true },
                  })
                : null) ??
            (await this.prisma.membership.findFirst({
                where: { userId },
                orderBy: { createdAt: "asc" }, // deterministic: the user's primary (oldest) workspace
                include: { user: true, role: true },
            }));
        if (!membership) throw new UnauthorizedException("No workspace membership.");
        const { user, role } = membership;
        if (!user.isActive) throw new UnauthorizedException("This account is disabled.");
        return {
            id: user.id,
            email: user.email,
            name: user.name,
            title: user.title,
            avatarUrl: user.avatarUrl,
            avatarStyle: user.avatarStyle,
            avatarBg: user.avatarBg,
            twoFactorEnabled: user.twoFactorEnabled,
            termsAcceptedAt: user.termsAcceptedAt,
            workspaceId: membership.workspaceId,
            role: {
                id: role.id,
                key: role.key,
                name: role.name,
                permissions: (role.permissions as string[]) ?? [],
                dashboard: role.dashboard,
                lockSeoMeta: role.lockSeoMeta,
                allowedTypeIds: (role.allowedTypeIds as string[]) ?? [],
            },
        };
    }
}
