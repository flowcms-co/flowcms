/**
 * Canonical content extraction — the single place that turns ANY entry's `data`
 * (legacy flat `body`, inline components, and dynamic-zone "sections") into the
 * plain text / HTML / headings / images / structured-data the SEO, AEO, AI and
 * plugin layers consume.
 *
 * Why this exists: before this, the SEO/AI/plugin code read `data.body` directly
 * in 8+ places. Once page content moves into components/sections, those reads would
 * see an empty page. Routing everything through one extractor keeps the suites
 * working (and makes structured data / AEO possible).
 *
 * It is deliberately **schema-less** (it detects structure from the data itself),
 * so callers that don't have the content-type schema handy (plugins, the SEO audit)
 * can still extract correctly. Dynamic-zone items carry a `__component` discriminator
 * (the component apiId) which is enough to emit structured-data hints.
 *
 * Pure + dependency-free (regex over the TipTap HTML we control). This is a LEAF
 * module: it must not import other content/* files so plugins/seo can import it
 * without creating a cycle.
 */

export interface EntryLike {
    id?: string;
    title?: string | null;
    slug?: string | null;
    data?: Record<string, unknown> | null;
}

/** A structured-data hint derived from a recognised component (Testimonial → Review…). */
export interface StructuredDataSpec {
    /** schema.org @type to emit. */
    schemaType: "Review" | "FAQPage" | "HowTo" | string;
    /** The component apiId it came from (e.g. "testimonial"). */
    component: string;
    /** Raw, best-effort field values pulled from the component instance. */
    data: Record<string, unknown>;
}

export interface CanonicalContent {
    /** All content text, tags stripped, whitespace-collapsed. */
    plainText: string;
    /** Reassembled HTML (concatenated rich-text + wrapped plain blocks). */
    html: string;
    /** Rich text and plain pieces in document order (html and text interleaved as authored). */
    ordered: string[];
    /** Word count of plainText. */
    wordCount: number;
    /** In-content headings (H2+ from rich text). The page title (H1) is added by callers. */
    headings: { level: number; text: string }[];
    /** Every image found (rich-text <img> + Media fields), for alt-text audits. */
    images: { src: string; alt?: string | null }[];
    /** Internal-link count across all rich text. */
    internalLinkCount: number;
    /** Internal links that carry rel="nofollow" (hrefs). */
    internalNofollow: string[];
    /** Structured-data hints from recognised components. */
    structuredDataSpecs: StructuredDataSpec[];
}

// ── pure HTML helpers (shared; re-exported via parse-content for back-compat) ──

import { stripTags, pairedAltField, internalNofollowLinks } from "@flowcms/shared";
export { stripTags };

/** Asset-library alt text for an image URL (Media.alt), when the caller has it. */
export type AltLookup = (url: string) => string | undefined;

export function str(v: unknown): string {
    return typeof v === "string" ? v : "";
}

function attr(tag: string, name: string): string | undefined {
    const m = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"));
    return m ? m[1] : undefined;
}

export function extractHeadings(html: string): { level: number; text: string }[] {
    const out: { level: number; text: string }[] = [];
    const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) out.push({ level: Number(m[1]), text: stripTags(m[2]) });
    return out;
}

export function extractImages(html: string): { src: string; alt?: string | null }[] {
    const out: { src: string; alt?: string | null }[] = [];
    const re = /<img\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) out.push({ src: attr(m[0], "src") ?? "", alt: attr(m[0], "alt") ?? null });
    return out;
}

export function countInternalLinks(html: string): number {
    let n = 0;
    const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
        const href = m[1];
        if (href.startsWith("/") || (href.startsWith("#") === false && /^[a-z0-9./?_-]+$/i.test(href) && !/^https?:/i.test(href))) n++;
    }
    return n;
}

// ── structure detection ──

/**
 * Build schema.org JSON-LD from the structured-data hints a component-based entry
 * produced (Testimonial → Review, FAQ items → one FAQPage, HowTo steps → one
 * HowTo). Returns ready-to-inject `@context` objects. AEO/SEO can serve these
 * alongside the page so answer engines + search understand the structured content.
 */
export function buildJsonLd(specs: StructuredDataSpec[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const reviews = specs.filter((s) => s.schemaType === "Review");
    const faqs = specs.filter((s) => s.schemaType === "FAQPage");
    const howtos = specs.filter((s) => s.schemaType === "HowTo");

    for (const r of reviews) {
        const author = str(r.data.author);
        const body = stripTags(str(r.data.reviewBody));
        const rating = str(r.data.reviewRating);
        if (!author && !body) continue;
        out.push({
            "@context": "https://schema.org",
            "@type": "Review",
            ...(author ? { author: { "@type": "Person", name: author } } : {}),
            ...(body ? { reviewBody: body } : {}),
            ...(rating && !Number.isNaN(Number(rating)) ? { reviewRating: { "@type": "Rating", ratingValue: Number(rating) } } : {}),
        });
    }

    const faqItems = faqs
        .filter((f) => str(f.data.question))
        .map((f) => ({ "@type": "Question", name: stripTags(str(f.data.question)), acceptedAnswer: { "@type": "Answer", text: stripTags(str(f.data.answer)) } }));
    if (faqItems.length) out.push({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faqItems });

    const steps = howtos.filter((h) => str(h.data.text) || str(h.data.name)).map((h) => ({ "@type": "HowToStep", ...(str(h.data.name) ? { name: stripTags(str(h.data.name)) } : {}), text: stripTags(str(h.data.text)) }));
    if (steps.length) out.push({ "@context": "https://schema.org", "@type": "HowTo", step: steps });

    return out;
}

/** Entry-level keys that are metadata/SEO config, never page body content. */
export const META_KEYS = new Set([
    "title", "slug", "summary", "excerpt", "metatitle", "metadescription",
    "focuskeyword", "canonical", "robots", "jsonld", "jsonldtype", "wordcount",
    "readingtime", "status", "scheduledat", "ogimage", "og_image", "ogtitle",
    "ogdescription", "locale", "author", "publishedat",
]);

export const isHtml = (s: string) => /<[a-z][\s\S]*>/i.test(s);
/** A real image URL or path: one token that starts like a URL/path and either ends
 *  in an image extension or sits under a media folder. Plain text that merely starts
 *  with "Image" or "Media" ("Media coverage of…") is not an image. */
export const isImageUrl = (s: string) =>
    /^(https?:\/\/|\/|data:image\/)\S+$/i.test(s) &&
    (/^data:image\//i.test(s) || /\.(jpe?g|png|gif|webp|avif|svg)([?#]|$)/i.test(s) || /\/(images?|media|uploads)\//i.test(s) || /\/\/picsum\.photos\//i.test(s));
export const isUrlOrPath = (s: string) => /^(https?:\/\/|\/|data:|mailto:|tel:|#)/i.test(s) || s.split(/\s+/).length === 1;

type Acc = {
    html: string[];
    text: string[];
    /** Every html and text piece in document order. */
    seq: string[];
    images: { src: string; alt?: string | null }[];
    links: number;
    specs: StructuredDataSpec[];
    altFor?: AltLookup;
};

/** Images in rich text; an empty alt falls back to the asset's alt text. */
function htmlImages(html: string, acc: Acc) {
    for (const i of extractImages(html)) acc.images.push(i.alt?.trim() ? i : { src: i.src, alt: acc.altFor?.(i.src) ?? i.alt ?? null });
}

/** Collect an image value held in `obj[key]`. Its alt is the paired alt field
 *  beside it (same rule the editor and the delivery API use), else the asset's
 *  alt text, else null. */
function pushImage(obj: Record<string, unknown>, key: string, src: string, acc: Acc) {
    const fields = Object.entries(obj)
        .filter(([, v]) => typeof v === "string")
        .map(([name, v]) => ({ name, type: isImageUrl((v as string).trim()) ? "Media" : "Text" }));
    const altName = pairedAltField(fields, { name: key });
    const paired = altName ? str(obj[altName]).trim() : "";
    acc.images.push({ src, alt: paired || acc.altFor?.(src) || null });
}

/** Map a recognised component instance to a structured-data hint. */
function structuredFor(component: string, item: Record<string, unknown>): StructuredDataSpec | null {
    const t = component.toLowerCase();
    const pick = (...keys: string[]) => {
        for (const k of keys) {
            for (const dk of Object.keys(item)) {
                if (dk.toLowerCase().replace(/[^a-z0-9]/g, "") === k) {
                    const v = item[dk];
                    // Capture numbers too (e.g. a testimonial Rating), not just strings.
                    if (v != null && v !== "") return typeof v === "string" ? v : String(v);
                }
            }
        }
        return "";
    };
    if (t.includes("testimonial") || t.includes("review")) {
        return { schemaType: "Review", component, data: { author: pick("author", "name"), reviewBody: pick("quote", "text", "content", "review", "body"), reviewRating: pick("rating", "stars") } };
    }
    if (t.includes("faq")) {
        return { schemaType: "FAQPage", component, data: { question: pick("question", "q"), answer: pick("answer", "a") } };
    }
    if (t.includes("howto") || t.includes("step")) {
        return { schemaType: "HowTo", component, data: { name: pick("title", "name", "step"), text: pick("text", "instruction", "content") } };
    }
    return null;
}

/** Recurse a component/section instance, pulling content strings + images + specs. */
function collectInstance(obj: Record<string, unknown>, acc: Acc, depth: number) {
    if (depth > 6) return;
    const component = str(obj.__component);
    if (component) {
        const spec = structuredFor(component, obj);
        if (spec) acc.specs.push(spec);
    }
    for (const [k, v] of Object.entries(obj)) {
        if (k.startsWith("__")) continue;
        if (typeof v === "string") {
            const s = v.trim();
            if (!s) continue;
            if (isHtml(s)) {
                acc.html.push(s);
                acc.seq.push(s);
                htmlImages(s, acc);
                acc.links += countInternalLinks(s);
            } else if (isImageUrl(s)) {
                pushImage(obj, k, s, acc);
            } else if (isUrlOrPath(s)) {
                // CTA url / single-token value — not body content.
            } else {
                acc.text.push(s);
                acc.seq.push(s);
            }
        } else if (v && typeof v === "object") {
            collectValue(v, acc, depth + 1);
        }
    }
}

/** Recurse arbitrary nested values (arrays of components, nested objects). */
function collectValue(value: unknown, acc: Acc, depth: number) {
    if (depth > 6 || value == null) return;
    if (Array.isArray(value)) {
        for (const item of value) {
            if (item && typeof item === "object" && !Array.isArray(item)) collectInstance(item as Record<string, unknown>, acc, depth + 1);
            else collectValue(item, acc, depth + 1);
        }
    } else if (typeof value === "object") {
        collectInstance(value as Record<string, unknown>, acc, depth + 1);
    }
}

/**
 * Extract canonical content from any entry shape.
 *
 * Rules (back-compat by design):
 *  - `data.body` (legacy main content) is always included as rich text.
 *  - Other top-level **rich-text** strings (containing HTML) are included; plain
 *    top-level strings (title, labels, meta) are NOT (so body-only entries are
 *    unchanged and a flat "Headline" label isn't counted as body).
 *  - Top-level **image** values (Media fields) are collected as page images, with
 *    the alt from their paired alt field or the asset library.
 *  - Top-level **objects/arrays** are treated as component/section instances and
 *    recursed: inside a component, BOTH rich text and plain text fields count as
 *    content (a Hero's Title/Subtitle are real page text); url/single-token and
 *    image values are skipped from text (images are collected separately).
 */
export function entryToCanonicalContent(entry: EntryLike, opts?: { altFor?: AltLookup; siteHost?: string | null }): CanonicalContent {
    const d = (entry.data ?? {}) as Record<string, unknown>;
    const acc: Acc = { html: [], text: [], seq: [], images: [], links: 0, specs: [], altFor: opts?.altFor };

    // 1. Legacy body first (keeps ordering + output identical for body-only entries).
    const body = str(d.body);
    if (body.trim()) {
        acc.html.push(body);
        acc.seq.push(body);
        htmlImages(body, acc);
        acc.links += countInternalLinks(body);
    }

    // 2. Walk the rest of the data.
    for (const [key, value] of Object.entries(d)) {
        if (key === "body") continue;
        if (key.startsWith("__")) continue;
        if (META_KEYS.has(key.toLowerCase())) continue;
        if (typeof value === "string") {
            const s = value.trim();
            if (s && isHtml(s)) {
                acc.html.push(s);
                acc.seq.push(s);
                htmlImages(s, acc);
                acc.links += countInternalLinks(s);
            } else if (s && isImageUrl(s)) {
                // A top-level Media field (hero image…) is a page image too.
                pushImage(d, key, s, acc);
            }
        } else if (value && typeof value === "object") {
            collectValue(value, acc, 0);
        }
    }

    const headings = acc.html.flatMap((h) => extractHeadings(h));
    const htmlAssembled = [...acc.html, ...acc.text.map((t) => `<p>${t}</p>`)].join("\n");
    const plainText = [...acc.html.map((h) => stripTags(h)), ...acc.text]
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

    return {
        plainText,
        html: htmlAssembled,
        ordered: acc.seq,
        wordCount: plainText ? plainText.split(/\s+/).filter(Boolean).length : 0,
        headings,
        images: acc.images,
        internalLinkCount: acc.links,
        internalNofollow: acc.html.flatMap((h) => internalNofollowLinks(h, opts?.siteHost)),
        structuredDataSpecs: acc.specs,
    };
}
