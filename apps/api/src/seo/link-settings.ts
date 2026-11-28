import type { NeverLink } from "./link-targets";

/** The Enterprise Link Assist settings, stored per workspace in `Workspace.linkAssistConfig`. */
export type LinkSettings = { enabled: boolean; maxLinks: number; neverIds: string[]; neverPaths: string[] };

export const DEFAULT_MAX_LINKS = 5;
export const MAX_LINKS_LIMIT = 50;
const MAX_NEVER = 500;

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
    };
}

export const neverOf = (s: LinkSettings): NeverLink => ({ ids: s.neverIds, paths: s.neverPaths });
