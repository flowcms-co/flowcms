import { escapeHtml } from "@flowcms/shared";
import { isHtml, META_KEYS } from "../content/canonical-content";

/** Escape a string for safe literal use inside a RegExp. */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regions a link is never added into and the finder never reads: existing links, headings, scripts, styles, buttons. */
const PROTECTED_SRC = "<a\\b[^>]*>[\\s\\S]*?</a>|<h[1-6]\\b[^>]*>[\\s\\S]*?</h[1-6]>|<script\\b[\\s\\S]*?</script>|<style\\b[\\s\\S]*?</style>|<button\\b[\\s\\S]*?</button>";
/** The same HTML with every protected region blanked out, so only linkable running text is left. */
export const maskProtected = (html: string) => html.replace(new RegExp(PROTECTED_SRC, "gi"), " ");

/** Wrap the first unlinked, in-text occurrence of `anchor` in an <a> to `url`. Never nests, never links inside a tag or a protected region. */
export function insertLink(html: string, anchor: string, url: string): { html: string; ok: boolean } {
    // Split out the protected regions so we never nest, re-link, or link inside a heading or script.
    const parts = html.split(new RegExp(`(${PROTECTED_SRC})`, "i"));
    // Allow newlines / multiple spaces / &nbsp; between the words of the phrase.
    const flexible = escapeRe(anchor).replace(/\s+/g, "(?:\\s|&nbsp;)+");
    // Unicode-aware word edges. `(?![^<]*>)` => the phrase is in text content, not inside a tag's attributes.
    const re = new RegExp(`(?<![\\p{L}\\p{N}])(${flexible})(?![\\p{L}\\p{N}])(?![^<]*>)`, "iu");
    const href = escapeHtml(url);
    for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) continue; // odd indexes are protected regions
        if (re.test(parts[i])) {
            parts[i] = parts[i].replace(re, (_m, g: string) => `<a href="${href}">${g}</a>`);
            return { html: parts.join(""), ok: true };
        }
    }
    return { html, ok: false };
}

/**
 * Walk the fields entryToCanonicalContent reads, in its order, and offer each HTML string to `edit`.
 * The first string `edit` changes ends the walk; the one top-level field to save is returned.
 * Only strings that are already HTML are offered (plus `body`); plain prose fields never are.
 */
export function editFirstHtml(d: Record<string, unknown>, edit: (html: string) => string | undefined): { key: string; value: unknown } | null {
    const walk = (v: unknown, depth: number): unknown => {
        if (depth > 6 || !v || typeof v !== "object") return undefined;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) {
                const r = walk(v[i], depth + 1);
                if (r !== undefined) return v.map((x, j) => (j === i ? r : x));
            }
            return undefined;
        }
        const o = v as Record<string, unknown>;
        for (const [k, x] of Object.entries(o)) {
            if (k.startsWith("__")) continue;
            if (typeof x === "string") {
                if (!isHtml(x.trim())) continue;
                const r = edit(x);
                if (r !== undefined) return { ...o, [k]: r };
            } else {
                const r = walk(x, depth + 1);
                if (r !== undefined) return { ...o, [k]: r };
            }
        }
        return undefined;
    };
    const keys = ["body", ...Object.keys(d).filter((k) => k !== "body" && !k.startsWith("__") && !META_KEYS.has(k.toLowerCase()))];
    for (const key of keys) {
        const v = d[key];
        if (typeof v === "string") {
            if (key !== "body" && !isHtml(v.trim())) continue;
            const r = edit(v);
            if (r !== undefined) return { key, value: r };
        } else {
            const r = walk(v, 0);
            if (r !== undefined) return { key, value: r };
        }
    }
    return null;
}

/** Every linkable HTML string of a page: the only text a link can really be added to. */
export function linkableHtml(d: Record<string, unknown>): string[] {
    const out: string[] = [];
    editFirstHtml(d, (h) => (out.push(h), undefined));
    return out;
}

export type LinkRequest = { anchor: string; url: string };

/** Link the first unlinked `anchor` in the page's HTML fields. Returns the one top-level field to save, or null. */
export function linkInData(d: Record<string, unknown>, anchor: string, url: string) {
    return editFirstHtml(d, (h) => { const r = insertLink(h, anchor, url); return r.ok ? r.html : undefined; });
}

/**
 * Apply many links to one page in memory. Each link sees the result of the ones before it, so
 * several links in one field all survive. `changes` holds only the top-level fields that changed
 * (one save writes them all); `failed` holds the requests whose phrase was not found.
 */
export function linkMany(d: Record<string, unknown>, links: LinkRequest[]) {
    const work: Record<string, unknown> = { ...d };
    const changes: Record<string, unknown> = {};
    const applied: LinkRequest[] = [];
    const failed: LinkRequest[] = [];
    for (const l of links) {
        const hit = linkInData(work, l.anchor, l.url);
        if (!hit) { failed.push(l); continue; }
        work[hit.key] = hit.value;
        changes[hit.key] = hit.value;
        applied.push(l);
    }
    return { changes, applied, failed };
}
