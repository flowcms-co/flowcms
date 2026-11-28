/**
 * Who did something, as it is shown. The one home for how an API token (agent)
 * appears. What is stored stays "<token name> (API token)"; the friendly name is
 * applied when a row is read, so old history changes with it.
 */
export const AGENT_NAME = "Flow Agent";
const TOKEN_SUFFIX = " (API token)";
/** Stored or guessed when the token behind a change is unknown. */
export const UNKNOWN_AGENT = "API agent";

export const agentName = (tokenName?: string | null): string => (tokenName ? `${AGENT_NAME} · ${tokenName}` : AGENT_NAME);

/** The text saved on a row a token wrote. Rows are compared on it: don't change it. */
export const storedTokenName = (tokenName: string): string => `${tokenName}${TOKEN_SUFFIX}`;

export type ActorKind = "user" | "agent" | "system";
export type PresentedActor = { kind: ActorKind; id: string | null; name: string; role: string | null; tokenName: string | null };

/**
 * A token id wins over a user (a token's review is stored against the person who
 * created the token), then the stored token text, then the user, then the system.
 * Tables without a token id rely on the text, so a person whose name ends in
 * "(API token)" reads as an agent there.
 */
export function presentActor(a: {
    tokenId?: string | null;
    storedName?: string | null;
    userId?: string | null;
    user?: { id?: string; name?: string | null; email?: string | null } | null;
    role?: string | null;
}): PresentedActor {
    const stored = a.storedName || null;
    const tokenName = stored?.endsWith(TOKEN_SUFFIX) ? stored.slice(0, -TOKEN_SUFFIX.length) : null;
    if (a.tokenId || tokenName !== null || stored === UNKNOWN_AGENT) {
        return { kind: "agent", id: a.tokenId ?? null, name: agentName(tokenName), role: "Agent", tokenName };
    }
    const userId = a.user?.id ?? a.userId ?? null;
    if (a.user || userId) {
        return { kind: "user", id: userId, name: a.user?.name || stored || a.user?.email || "Former member", role: a.role ?? null, tokenName: null };
    }
    return { kind: "system", id: null, name: stored ?? "System", role: a.role ?? null, tokenName: null };
}

/** For tables that keep only the actor's name (media, deleted items, backups). */
export function presentStored(storedName: string | null | undefined, userId?: string | null): { name: string | null; kind: ActorKind | null } {
    if (!storedName) return { name: null, kind: null };
    const { name, kind } = presentActor({ storedName, userId });
    return { name, kind };
}

/** The author shown for an entry that no person is the author of. */
export const agentAuthor = () => ({ id: null, kind: "agent" as const, name: AGENT_NAME, title: null, avatarUrl: null, avatarStyle: null });

/** A write token as needed to guess who made an unattributed change. */
export type WriteToken = { name: string; createdAt: Date; revokedAt: Date | null };

/**
 * Who made a change recorded without an author, in the stored form. Before v1.9.6
 * only API (agent) writes were stored that way, so the actor was a token: named
 * when exactly one Agent/Admin token existed at that moment, otherwise unknown.
 */
export function apiActorAt(tokens: WriteToken[], at: Date): string {
    const live = tokens.filter((t) => t.createdAt <= at && (!t.revokedAt || t.revokedAt > at));
    return live.length === 1 ? storedTokenName(live[0].name) : UNKNOWN_AGENT;
}
