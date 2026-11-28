import type { NeverLink } from "./link-targets";

/** The Enterprise Link Assist settings, stored per workspace in `Workspace.linkAssistConfig`. */
export type LinkSettings = {
    enabled: boolean;
    maxLinks: number;
    neverIds: string[];
    neverPaths: string[];
    /** Weekly digest email + in-app notification of link opportunities (default on). */
    weeklyEmail: boolean;
    /** `source>target` pairs a reviewer dismissed; they never come back. Oldest first. */
    dismissed: string[];
    /** When the weekly digest last ran for this workspace (sent, or nothing to send). ISO time. */
    lastSentAt: string | null;
};

export const DEFAULT_MAX_LINKS = 5;
export const MAX_LINKS_LIMIT = 50;
const MAX_NEVER = 500;
export const MAX_DISMISSED = 2000;
export const dismissKey = (sourceId: string, targetId: string) => `${sourceId}>${targetId}`;
/** Adds a pair (moving it to the newest end), dropping the oldest past the cap. */
export const withDismissed = (list: string[], key: string) => [...list.filter((k) => k !== key), key].slice(-MAX_DISMISSED);

const normPath = (p: string) => {
    const v = p.trim().replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1").toLowerCase();
    return v ? (v.startsWith("/") ? v : `/${v}`) : "";
};
const strings = (v: unknown, map: (s: string) => string): string[] =>
    [...new Set((Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string").map(map).filter(Boolean))].slice(0, MAX_NEVER);

/** Reads whatever is stored (or sent) into a safe shape; anything missing or odd falls back to the default. */
export function parseLinkSettings(raw: unknown): LinkSettings {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const n = Math.floor(Number(r.maxLinks));
    return {
        enabled: r.enabled !== false,
        maxLinks: Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_LINKS_LIMIT) : DEFAULT_MAX_LINKS,
        neverIds: strings(r.neverIds, (s) => s.trim()),
        neverPaths: strings(r.neverPaths, normPath),
        weeklyEmail: r.weeklyEmail !== false,
        dismissed: [...new Set((Array.isArray(r.dismissed) ? r.dismissed : []).filter((x): x is string => typeof x === "string" && x.includes(">")))].slice(-MAX_DISMISSED),
        lastSentAt: typeof r.lastSentAt === "string" && !Number.isNaN(Date.parse(r.lastSentAt)) ? r.lastSentAt : null,
    };
}

export const neverOf = (s: LinkSettings): NeverLink => ({ ids: s.neverIds, paths: s.neverPaths });
