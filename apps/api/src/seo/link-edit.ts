import { escapeHtml, storedKey, type FieldRules, type ItemRuleSpec } from "@flowcms/shared";
import { isHtml, META_KEYS } from "../content/canonical-content";
import { fieldsOf, rulesOf, type ComponentMap, type SchemaField } from "../content/entry-validation";

/** Escape a string for safe literal use inside a RegExp. */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regions a link is never added into and the finder never reads: existing links, headings, scripts, styles, buttons. */
const PROTECTED_SRC = "<a\\b[^>]*>[\\s\\S]*?</a>|<h[1-6]\\b[^>]*>[\\s\\S]*?</h[1-6]>|<script\\b[\\s\\S]*?</script>|<style\\b[\\s\\S]*?</style>|<button\\b[\\s\\S]*?</button>";
/** The same HTML with every protected region blanked out, so only linkable running text is left. */
export const maskProtected = (html: string) => html.replace(new RegExp(PROTECTED_SRC, "gi"), " ");

/** `html` cut at its list items: even parts are outside any <li>, odd parts are a whole (possibly nested) item. */
function splitListItems(html: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let from = 0;
    for (const m of html.matchAll(/<(\/?)li\b[^>]*>/gi)) {
        if (!m[1]) {
            if (depth++ === 0) { parts.push(html.slice(from, m.index)); from = m.index!; }
        } else if (depth > 0 && --depth === 0) {
            const to = m.index! + m[0].length;
            parts.push(html.slice(from, to));
            from = to;
        }
    }
    // An item never closed runs to the end.
    if (depth > 0) parts.push(html.slice(from), "");
    else parts.push(html.slice(from));
    return parts;
}

/** Wrap the first unlinked, in-text occurrence of `anchor` in an <a> to `url`. Never nests, never links inside a tag or a protected region. */
export function insertLink(html: string, anchor: string, url: string, noLists = false): { html: string; ok: boolean } {
    if (noLists) {
        const items = splitListItems(html);
        for (let i = 0; i < items.length; i += 2) {
            const r = insertLink(items[i], anchor, url);
            if (r.ok) return { html: items.map((x, j) => (j === i ? r.html : x)).join(""), ok: true };
        }
        return { html, ok: false };
    }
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
 * Where a content type lets a link show, as plain data (it crosses to the scan's worker thread).
 * `links`: "yes" a rich text box, "outside-lists" one whose rules refuse links in list items,
 * "no" any other declared field. Absent on a component or zone, whose own fields decide.
 */
export type LinkSpec = { name: string; links?: "yes" | "outside-lists" | "no"; fields?: LinkSpec[]; zone?: Record<string, LinkSpec[]>; itemRules?: ItemLinks[] };
/** A component's rules for particular items: what each named sub-field then refuses. */
type ItemLinks = { index: ItemRuleSpec["index"]; links: Record<string, "outside-lists" | "no"> };

/** Whether a stored content rule is switched on (bare value or long form). */
const ruleValue = (def: unknown): unknown => (def && typeof def === "object" && !Array.isArray(def) ? ((def as { value?: unknown }).value ?? true) : def);
const on = (v: unknown) => v !== undefined && v !== null && v !== false;

/** What one field's rules say about links; undefined when they allow them. */
function refuses(r: FieldRules): "outside-lists" | "no" | undefined {
    if (on(ruleValue(r.plainText)) || on(ruleValue(r.mustBeEmpty))) return "no";
    // An allow list names the only formatting the box takes.
    const allow = ruleValue(r.allow);
    if (Array.isArray(allow) && !allow.includes("link")) return "no";
    const no = ruleValue(r.noLinks);
    if (no === "listItem" || (Array.isArray(no) && no.includes("listItem"))) return "outside-lists";
    return on(no) ? "no" : undefined;
}

const stricter = (a: LinkSpec["links"], b: LinkSpec["links"]): LinkSpec["links"] => (a === "no" || b === "no" ? "no" : a === "outside-lists" || b === "outside-lists" ? "outside-lists" : a);

/** The component's spec as it applies to item `i` of `n`, with any rules for that item. */
function forItem(s: LinkSpec | undefined, i: number, n: number): LinkSpec | undefined {
    if (!s?.itemRules) return s;
    const hits = s.itemRules.filter(({ index }) => (index === "all" ? true : index === "first" ? i === 0 : index === "last" ? i === n - 1 : index === "notLast" ? i < n - 1 : i === Number(index) - 1));
    const fields = s.fields?.map((f) => (f.links ? { ...f, links: hits.reduce<LinkSpec["links"]>((links, h) => stricter(links, h.links[f.name]), f.links) } : f));
    return { ...s, fields, itemRules: undefined };
}

/** The type's link spec, from its field types and content rules. Undefined for a type with no fields. */
export function linkSpec(schema: unknown, components: ComponentMap = {}): LinkSpec[] | undefined {
    const top = fieldsOf(schema);
    if (!top.length) return undefined;
    const rules = rulesOf(schema)?.fields ?? {};
    const leaf = (f: SchemaField, paths: string[]): LinkSpec["links"] => {
        if (f.type !== "Rich text") return "no";
        return paths.reduce<LinkSpec["links"]>((links, p) => (rules[p] ? stricter(links, refuses(rules[p])) : links), "yes");
    };
    const itemLinks = (paths: string[]): ItemLinks[] =>
        paths.flatMap((p) => {
            const specs = ruleValue(rules[p]?.itemRules);
            return Array.isArray(specs)
                ? (specs as ItemRuleSpec[]).map((s) => ({ index: s.index, links: Object.fromEntries(Object.entries(s.rules ?? {}).flatMap(([name, r]) => { const no = refuses(r); return no ? [[name, no]] : []; })) }))
                : [];
        }).filter((s) => Object.keys(s.links).length);
    const build = (fields: SchemaField[], prefixes: string[], depth: number): LinkSpec[] =>
        fields.filter((f) => f?.name && f.type).map((f) => {
            const paths = prefixes.length ? prefixes.map((p) => `${p}.${f.name}`) : [f.name];
            if (f.type === "Component") {
                const sub = (f.componentApiId && components[f.componentApiId]) || f.fields;
                // Rule paths carry `[]` under a repeatable component.
                if (!sub?.length || depth >= 6) return { name: f.name };
                const items = itemLinks(paths);
                return { name: f.name, fields: build(sub, paths.flatMap((p) => [p, `${p}[]`]), depth + 1), ...(items.length ? { itemRules: items } : {}) };
            }
            if (f.type === "DynamicZone") {
                const allowed = f.allowedComponents?.length ? f.allowedComponents : Object.keys(components);
                return depth < 3 ? { name: f.name, zone: Object.fromEntries(allowed.filter((id) => components[id]).map((id) => [id, build(components[id], [], depth + 1)])) } : { name: f.name };
            }
            return { name: f.name, links: leaf(f, paths) };
        });
    return build(top, [], 0);
}

/** Each data key's field: exact names first, then the other spellings validation accepts. */
function specByKey(o: Record<string, unknown>, specs: LinkSpec[] | undefined): Map<string, LinkSpec> {
    const out = new Map<string, LinkSpec>();
    if (!specs) return out;
    for (const s of specs) if (s.name in o) out.set(s.name, s);
    for (const s of specs) {
        if (s.name in o) continue;
        const k = storedKey(o, s.name);
        if (k && !out.has(k)) out.set(k, s);
    }
    return out;
}

/**
 * Walk the fields entryToCanonicalContent reads, in its order, and offer each HTML string to `edit`.
 * The first string `edit` changes ends the walk; the one top-level field to save is returned.
 * Only strings that are already HTML are offered (plus `body`); plain prose fields never are.
 * With a `spec`, a field the type declares as anything but linkable rich text is skipped;
 * keys the type does not declare are judged by the value alone.
 */
export function editFirstHtml(d: Record<string, unknown>, edit: (html: string, noLists: boolean) => string | undefined, spec?: LinkSpec[]): { key: string; value: unknown } | null {
    const walk = (v: unknown, depth: number, s: LinkSpec | undefined): unknown => {
        if (depth > 6 || !v || typeof v !== "object") return undefined;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) {
                const r = walk(v[i], depth + 1, forItem(s, i, v.length));
                if (r !== undefined) return v.map((x, j) => (j === i ? r : x));
            }
            return undefined;
        }
        const o = v as Record<string, unknown>;
        // A component holding one block is item 1 of 1.
        const node = forItem(s, 0, 1);
        const specs = specByKey(o, node?.zone ? node.zone[String(o.__component)] : node?.fields);
        for (const [k, x] of Object.entries(o)) {
            if (k.startsWith("__")) continue;
            const field = specs.get(k);
            if (typeof x === "string") {
                if (field?.links === "no" || !isHtml(x.trim())) continue;
                const r = edit(x, field?.links === "outside-lists");
                if (r !== undefined) return { ...o, [k]: r };
            } else {
                const r = walk(x, depth + 1, field);
                if (r !== undefined) return { ...o, [k]: r };
            }
        }
        return undefined;
    };
    const specs = specByKey(d, spec);
    const keys = ["body", ...Object.keys(d).filter((k) => k !== "body" && !k.startsWith("__") && !META_KEYS.has(k.toLowerCase()))];
    for (const key of keys) {
        const v = d[key];
        const field = specs.get(key);
        if (typeof v === "string") {
            if (field?.links === "no" || (key !== "body" && !isHtml(v.trim()))) continue;
            const r = edit(v, field?.links === "outside-lists");
            if (r !== undefined) return { key, value: r };
        } else {
            const r = walk(v, 0, field);
            if (r !== undefined) return { key, value: r };
        }
    }
    return null;
}

/** Every linkable HTML string of a page: the only text a link can really be added to. */
export function linkableHtml(d: Record<string, unknown>, spec?: LinkSpec[]): string[] {
    const out: string[] = [];
    editFirstHtml(d, (h, noLists) => {
        // The bar keeps the text either side of a dropped list item from reading as one phrase.
        out.push(noLists ? splitListItems(h).filter((_, i) => i % 2 === 0).join(" | ") : h);
        return undefined;
    }, spec);
    return out;
}

export type LinkRequest = { anchor: string; url: string };

/** Link the first unlinked `anchor` in the page's HTML fields. Returns the one top-level field to save, or null. */
export function linkInData(d: Record<string, unknown>, anchor: string, url: string, spec?: LinkSpec[]) {
    return editFirstHtml(d, (h, noLists) => { const r = insertLink(h, anchor, url, noLists); return r.ok ? r.html : undefined; }, spec);
}

/**
 * Apply many links to one page in memory. Each link sees the result of the ones before it, so
 * several links in one field all survive. `changes` holds only the top-level fields that changed
 * (one save writes them all); `failed` holds the requests whose phrase was not found.
 * A URL is linked once: later requests for it are only tried while it is still unlinked.
 */
export function linkMany(d: Record<string, unknown>, links: LinkRequest[], spec?: LinkSpec[]) {
    const work: Record<string, unknown> = { ...d };
    const changes: Record<string, unknown> = {};
    const applied: LinkRequest[] = [];
    const failed: LinkRequest[] = [];
    for (const l of links) {
        if (applied.some((a) => a.url === l.url)) continue;
        const hit = linkInData(work, l.anchor, l.url, spec);
        if (!hit) { failed.push(l); continue; }
        work[hit.key] = hit.value;
        changes[hit.key] = hit.value;
        applied.push(l);
    }
    return { changes, applied, failed };
}
