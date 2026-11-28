import { BadRequestException } from "@nestjs/common";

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

const isTokenText = (stored: string | null | undefined): boolean => !!stored && (stored.endsWith(TOKEN_SUFFIX) || stored === UNKNOWN_AGENT);

/** The agent name alone, or followed by a space or "·": "Flow Agentson" is a person. */
const AGENT_PREFIX = new RegExp(`^${AGENT_NAME}(?![^\\s·])`, "i");

/** Names a person can't take: each reads as a token where a row keeps only the text. */
function isReservedName(name: string): boolean {
    const n = name.trim().toLowerCase();
    return n.endsWith(TOKEN_SUFFIX.trim().toLowerCase()) || n === UNKNOWN_AGENT.toLowerCase() || AGENT_PREFIX.test(n);
}

/** For a name typed into Studio: refuse a reserved one. */
export function assertPersonName(name: string | null | undefined): void {
    if (name && isReservedName(name)) throw new BadRequestException("That name is reserved for API tokens. Choose another one.");
}

/** For a name an identity provider sends: drop the reserved part, so sign-in and
 *  sync don't fail. Null when nothing is left. */
export function stripReservedName(name: string | null | undefined): string | null {
    let n = name?.trim() ?? "";
    while (n && isReservedName(n)) {
        const low = n.toLowerCase();
        if (low.endsWith(TOKEN_SUFFIX.trim().toLowerCase())) n = n.slice(0, -TOKEN_SUFFIX.trim().length);
        else if (low === UNKNOWN_AGENT.toLowerCase()) n = "";
        else n = n.slice(AGENT_NAME.length).replace(/^[\s·:|-]+/, "");
        n = n.trim();
    }
    return n || null;
}

export type ActorKind = "user" | "agent" | "system";
export type PresentedActor = { kind: ActorKind; id: string | null; name: string; role: string | null; tokenName: string | null };

/**
 * A token id wins over a user (a token's review is stored against the person who
 * created the token). Without one, a row with a person is that person whatever the
 * name says; only a row with no person is read from the stored token text. Then
 * the system.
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
    if (a.tokenId || (isTokenText(stored) && !a.user && !a.userId)) {
        return { kind: "agent", id: a.tokenId ?? null, name: agentName(tokenName), role: "Agent", tokenName };
    }
    const userId = a.user?.id ?? a.userId ?? null;
    if (a.user || userId) {
        return { kind: "user", id: userId, name: a.user?.name || stored || a.user?.email || "Former member", role: a.role ?? null, tokenName: null };
    }
    return { kind: "system", id: null, name: stored ?? "System", role: a.role ?? null, tokenName: null };
}

/** A version made by a token's review is stored with the creator's id and the
 *  token's text, and has no token id. There the text decides, so no id is passed. */
export const versionUserId = (actorName: string | null, createdById: string | null): string | null => (isTokenText(actorName) ? null : createdById);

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
