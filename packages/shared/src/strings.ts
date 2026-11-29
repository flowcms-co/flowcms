/** String helpers shared by the API and Studio. Pure functions, no Node APIs,
 *  so this module is safe to import from client-side code via
 *  `@flowcms/shared/strings` (avoids the crypto-bearing main barrel). */

/** URL-safe slug: lowercase, non-alphanumeric runs collapsed to "-", edges
 *  trimmed. `max` truncates (without leaving a trailing dash); `fallback` is
 *  returned when the input yields an empty slug. */
export function slugify(s: string, opts?: { max?: number; fallback?: string }): string {
    let slug = s
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    if (opts?.max) slug = slug.slice(0, opts.max).replace(/-+$/g, "");
    return slug || opts?.fallback || "";
}

/** Plural of a word or apiId: leaves an s-ending word alone and handles the
 *  consonant+y case ("category" -> "categories", "services" stays). */
export function pluralize(word: string): string {
    if (!word) return word;
    if (/s$/i.test(word)) return word;
    if (/[^aeiou]y$/i.test(word)) return word.replace(/y$/i, "ies");
    return `${word}s`;
}

const NAMED: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&", nbsp: " ", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
/** Decode HTML entities in one pass: the named ones above plus any decimal or hex
 *  numeric entity (`&#39;`, `&#x27;`). One pass, so `&amp;lt;` reads back as `&lt;`. */
export function decodeEntities(s: string): string {
    return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, name) => {
        if (name) return NAMED[name.toLowerCase()] ?? m;
        const n = dec ? Number(dec) : parseInt(hex, 16);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    });
}

/** Plain text from an HTML fragment: drops script/style blocks and tags,
 *  decodes entities, collapses whitespace. */
export function stripTags(html: string): string {
    return decodeEntities(
        html
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " "),
    )
        .replace(/\s+/g, " ")
        .trim();
}

/** Escape &, <, >, " for safe interpolation into HTML. */
export function escapeHtml(s: string): string {
    return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

/** Whether a field name reads as alt text: "Alt text", "Image alt", "heroAlt",
 *  "alt_text"; not "Alternative" or "Salt". */
export function isAltFieldName(name: string): boolean {
    // Split camel humps and separators into words, then look for the word "alt".
    return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).some((w) => w.toLowerCase() === "alt");
}

/** The alt-text field paired with a Media field among its sibling fields: a Text
 *  field named after the image ("Hero image alt"), or the only alt field beside the
 *  only image field (the built-in Image component: "Image" + "Alt text"). */
export function pairedAltField(fields: { name: string; type: string }[], media: { name: string }): string | undefined {
    const alts = fields.filter((f) => f.type === "Text" && isAltFieldName(f.name));
    const named = alts.find((a) => a.name.toLowerCase().startsWith(media.name.toLowerCase()));
    if (named) return named.name;
    return fields.filter((f) => f.type === "Media").length === 1 && alts.length === 1 ? alts[0].name : undefined;
}
