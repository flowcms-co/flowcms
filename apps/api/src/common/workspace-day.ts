import { safeTimeZone, zonedDayKey } from "@flowcms/shared";

type WorkspaceReader = { workspace: { findUnique(args: { where: { id: string }; select: { timezone: true } }): Promise<{ timezone: string | null } | null> } };

// The zone changes rarely and these keys are read on every AI call, so a short memory
// keeps this off the database. A saved zone shows within the minute.
const TTL_MS = 60_000;
const cache = new Map<string, { tz: string; until: number }>();

/** The workspace's IANA time zone ("UTC" when unset, invalid or unreadable). */
export async function workspaceZone(prisma: WorkspaceReader, workspaceId: string, now = Date.now()): Promise<string> {
    const hit = cache.get(workspaceId);
    if (hit && hit.until > now) return hit.tz;
    let tz = "UTC";
    try {
        const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } });
        tz = safeTimeZone(ws?.timezone);
    } catch {
        // A zone that cannot be read means UTC days, as before.
    }
    cache.set(workspaceId, { tz, until: now + TTL_MS });
    return tz;
}

/** Forget the remembered zone (after it is saved, and in tests). */
export function forgetWorkspaceZone(workspaceId?: string) {
    if (workspaceId) cache.delete(workspaceId);
    else cache.clear();
}

/** "YYYY-MM-DD" of `at` on the workspace's calendar. API JSON stays ISO UTC; only day keys use this. */
export async function workspaceDayKey(prisma: WorkspaceReader, workspaceId: string, at: Date = new Date()): Promise<string> {
    return zonedDayKey(at, await workspaceZone(prisma, workspaceId, at.getTime()));
}
