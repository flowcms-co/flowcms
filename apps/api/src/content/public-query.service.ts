import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ContentEntry, ContentType, Prisma } from "@flowcms/db";
import { PrismaService } from "../prisma/prisma.service";
import { entryToCanonicalContent, buildJsonLd } from "./canonical-content";
import { fieldsOf, type ComponentMap, type SchemaField } from "./entry-validation";
import { altBackfillPatch, altLookupFrom, type AltLookup } from "./alt-backfill";
import { CacheService } from "../cache/cache.service";
import { decryptSecret, expandElements, linkedTemplateIds } from "@flowcms/shared";
import { verifyPreviewToken } from "./preview-token";

/** What `shape` needs to default empty alt text from the asset library. */
type AltCtx = { components: ComponentMap; altFor: AltLookup; /** Current values of the element templates these entries link to, by id. */ templates: Map<string, unknown> };

/** Coerce a stored reference value into an id list (single refs store a string,
 *  multiple store an array of ids). */
const refIds = (v: unknown): string[] =>
    Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string" && x.length > 0)
        : typeof v === "string" && v
          ? [v]
          : [];

export type QueryOpts = {
    limit?: number;
    offset?: number;
    sort?: string; // "field:asc" | "field:desc"
    /** Read the whole collection in steps: "" to start, then each answer's `meta.nextCursor`
     *  until it is null. Goes in id order; `sort`, `offset` and the total don't apply. */
    cursor?: string;
    locale?: string;
    /** Project these data keys (+ always id/slug/meta). `ref.field` projects a
     *  referenced entry: `guides.title,guides.slug` delivers only those of each guide. */
    fields?: string[];
    /** Which Reference fields to expand: undefined or "*" = all (the default),
     *  "none" = none (each reference is delivered as { id, slug }), or a
     *  comma-separated list of field names to expand only those. */
    populate?: string;
    filters?: Record<string, string>; // equality on data keys (or top-level slug)
    preview?: boolean; // include non-published (preview tokens only)
};

/** How one request wants entries and their references delivered. */
export type Projection = {
    /** Top-level data keys to keep; undefined = all. */
    top?: string[];
    /** Per Reference field name: the keys to keep on each referenced entry. */
    ref: Map<string, string[]>;
    /** Whether a Reference field is expanded into its entries (else { id, slug }). */
    populated: (field: string) => boolean;
};

/** Read `fields` and `populate` into a Projection. With neither, everything is
 *  delivered in full, as before. */
export function projectionOf(opts: Pick<QueryOpts, "fields" | "populate">): Projection {
    const ref = new Map<string, string[]>();
    const top: string[] = [];
    for (const f of opts.fields ?? []) {
        const [name, ...rest] = f.split(".");
        if (!top.includes(name)) top.push(name);
        if (rest.length) ref.set(name, [...(ref.get(name) ?? []), rest.join(".")]);
    }
    const p = (opts.populate ?? "").trim();
    const only = p && p !== "*" && p !== "none" ? new Set(p.split(",").map((x) => x.trim()).filter(Boolean)) : null;
    return { top: top.length ? top : undefined, ref, populated: (field) => (p === "none" ? false : only ? only.has(field) : true) };
}

/** A referenced entry as its Reference field asked for it: just { id, slug } when
 *  the field is not populated, the named keys when it is projected, else in full. */
export function projectRef(shaped: Record<string, unknown>, field: string, proj: Projection): Record<string, unknown> {
    const base = { id: shaped.id, slug: shaped.slug, ...(shaped.__type !== undefined ? { __type: shaped.__type } : {}) };
    if (!proj.populated(field)) return base;
    const keys = proj.ref.get(field);
    return keys ? { ...base, ...Object.fromEntries(keys.filter((k) => k in shaped).map((k) => [k, shaped[k]])) } : shaped;
}

/** Columns that can be sorted on (JSON data fields can't be ordered in SQL portably). */
const SORTABLE = new Set(["publishedAt", "createdAt", "updatedAt", "slug", "id"]);
/** Keys of a delivered entry that are columns, not part of its body. */
const COLUMNS = new Set(["id", "slug", "locale", "publishedAt", "createdAt", "updatedAt"]);
/** Entries per call when walking a collection with `cursor` and `fields`. */
const WALK_MAX = 1000;
/** Entries linked back to (a service's city pages) in one answer: past the first number they come
 *  as id and slug, past the second the request is refused. Their bodies would not fit in memory. */
const LINKS_FULL = 2_000;
const LINKS_MAX = 50_000;
/** An entry id, as scale_indexes' flowcms_entry_uses() finds them in a body. */
const ENTRY_ID = /^c[a-z0-9]{20,60}$/;

const coerce = (v: string): string | number | boolean => {
    if (v === "true") return true;
    if (v === "false") return false;
    if (v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
    return v;
};

/**
 * Public origin that serves uploaded media. `Media.url` is stored relative
 * ("/media/<key>"), which only resolves when the page is on the CMS origin — a
 * customer's frontend (a different domain) would resolve "/media/..." against
 * ITSELF and 404. So the delivery API rewrites relative "/media/..." values to
 * absolute URLs on the CMS host. MEDIA_PUBLIC_URL overrides (e.g. a CDN); else the
 * canonical CMS URL (STUDIO_URL), under which Caddy proxies /media to the API.
 */
const MEDIA_BASE = (process.env.MEDIA_PUBLIC_URL || process.env.STUDIO_URL || "").replace(/\/$/, "");

/** Deep-expand every stored element (`<div data-flow-element=...>`) in any string into finished HTML. Delivery only: stored data is never rewritten. */
const expandDeep = (v: unknown, templates?: ReadonlyMap<string, unknown>): unknown => {
    if (typeof v === "string") return v.includes("data-flow-element") ? expandElements(v, templates) : v;
    if (Array.isArray(v)) return v.map((x) => expandDeep(x, templates));
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, expandDeep(val, templates)]));
    }
    return v;
};

/** Every template id the rich text anywhere in these values links to. */
const linkedIdsIn = (v: unknown, out = new Set<string>()): Set<string> => {
    if (typeof v === "string") for (const id of v.includes("data-template") ? linkedTemplateIds(v) : []) out.add(id);
    else if (Array.isArray(v)) for (const x of v) linkedIdsIn(x, out);
    else if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) for (const x of Object.values(v)) linkedIdsIn(x, out);
    return out;
};

/** Deep-rewrite relative "/media/..." strings to absolute CMS URLs. */
const absolutizeMedia = (v: unknown): unknown => {
    if (typeof v === "string") return v.startsWith("/media/") ? `${MEDIA_BASE}${v}` : v;
    if (Array.isArray(v)) return v.map(absolutizeMedia);
    // Preserve non-plain objects (Date, Buffer, …). Rebuilding a Date via
    // Object.entries() yields {} (a Date has no enumerable own keys), which would
    // wipe publishedAt/createdAt/updatedAt from every delivered entry.
    if (v instanceof Date) return v;
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = absolutizeMedia(val);
        return out;
    }
    return v;
};

/**
 * Shared read-side query engine for the public delivery API — used by both the
 * REST controller and the GraphQL resolver so filtering/sorting/projection logic
 * lives in one place. Returns delivery-shaped objects (data fields flattened).
 */
@Injectable()
export class PublicQueryService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly cache: CacheService,
    ) {}

    /** The workspace's asset alt text plus component schemas, for filling empty alt
     *  fields at delivery. Cached for a minute, so an edit to an asset's alt reaches
     *  the site without anyone re-saving the pages that use it. */
    private async altCtx(workspaceId: string, rows: { data: unknown }[]): Promise<AltCtx> {
        const media = await this.cache.wrap(`media:alt:${workspaceId}`, 60, () =>
            this.prisma.media.findMany({ where: { workspaceId, alt: { not: null } }, select: { url: true, alt: true } }),
        );
        const components: ComponentMap = Object.fromEntries(await this.componentFieldMap(workspaceId));
        // Linked elements: one query for every template these entries use, never cached, so an edit shows at once.
        const ids = [...linkedIdsIn(rows.map((r) => r.data))];
        const found = ids.length ? await this.prisma.elementTemplate.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, values: true } }) : [];
        return { components, altFor: altLookupFrom(media), templates: new Map(found.map((t) => [t.id, t.values] as const)) };
    }

    async resolveType(workspaceId: string, type: string): Promise<ContentType> {
        // Reusable components (kind=COMPONENT) are not deliverable collections.
        const ct = await this.prisma.contentType.findFirst({
            where: { workspaceId, kind: { not: "COMPONENT" }, OR: [{ apiId: type }, { pluralApiId: type }] },
        });
        if (!ct) throw new NotFoundException(`Unknown content type "${type}".`);
        return ct;
    }

    /** All deliverable content types in a workspace (for building the typed GraphQL
     *  schema). Excludes reusable components. */
    async allTypes(workspaceId: string): Promise<ContentType[]> {
        return this.prisma.contentType.findMany({ where: { workspaceId, kind: { not: "COMPONENT" } }, orderBy: { apiId: "asc" } });
    }

    private shape(e: ContentEntry, fields?: string[], schema?: unknown, alt?: AltCtx) {
        let data = (e.data ?? {}) as Record<string, unknown>;
        // An image with no alt text of its own gets the asset's: paired alt fields
        // and <img> tags in rich text. Alt text an author wrote is never replaced.
        if (alt && schema) data = { ...data, ...altBackfillPatch(fieldsOf(schema), data, alt.components, alt.altFor) };
        const projected =
            fields && fields.length ? Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]])) : data;
        // Entry columns go last: a stray data.slug (e.g. carried over by Duplicate)
        // must never override the entry's real slug, or links point at another page.
        const base: Record<string, unknown> = {
            ...projected,
            id: e.id,
            slug: e.slug,
            locale: e.locale,
            publishedAt: e.publishedAt,
            createdAt: e.createdAt,
            updatedAt: e.updatedAt,
        };
        // AEO: attach schema.org JSON-LD derived from component/section structured
        // data (merged with any manually-set data.jsonLd). Skipped when projecting a
        // field subset, and short-circuited unless the entry actually has sections.
        if (!fields || !fields.length) {
            const hasSections = Object.values(data).some((v) => Array.isArray(v) && v.some((x) => x && typeof x === "object" && "__component" in (x as object)));
            const manual = Array.isArray(data.jsonLd) ? (data.jsonLd as Record<string, unknown>[]) : data.jsonLd && typeof data.jsonLd === "object" ? [data.jsonLd as Record<string, unknown>] : [];
            const derived = hasSections ? buildJsonLd(entryToCanonicalContent({ id: e.id, slug: e.slug, data }).structuredDataSpecs) : [];
            const jsonLd = [...manual, ...derived];
            if (jsonLd.length) base.jsonLd = jsonLd;
        }
        // Elements become finished HTML on delivery (every public route shapes through here).
        const expanded = expandDeep(base, alt?.templates) as Record<string, unknown>;
        // Make relative "/media/..." refs absolute so they load from the CMS on any
        // frontend domain (not the consuming site's own origin).
        return MEDIA_BASE ? (absolutizeMedia(expanded) as Record<string, unknown>) : expanded;
    }

    /** Fetch + shape entries by id, keyed by id, each tagged with its content type
     *  (`__type`) so polymorphic relation targets can be told apart. Shaped shallowly:
     *  their own relations are NOT expanded, so a relation cycle can't recurse. */
    private async shapedByIds(workspaceId: string, ids: string[], preview?: boolean, light = false): Promise<Map<string, Record<string, unknown>>> {
        if (!ids.length) return new Map();
        if (light) {
            // References that are not populated: their id, slug and type, no content read.
            const rows = await this.prisma.contentEntry.findMany({
                where: { workspaceId, id: { in: ids }, ...(preview ? {} : { status: "PUBLISHED" }) },
                select: { id: true, slug: true, contentType: { select: { apiId: true } } },
            });
            return new Map(rows.map((e) => [e.id, { id: e.id, slug: e.slug, __type: e.contentType.apiId }] as const));
        }
        const rows = await this.prisma.contentEntry.findMany({
            where: { workspaceId, id: { in: ids }, ...(preview ? {} : { status: "PUBLISHED" }) },
            include: { contentType: { select: { apiId: true, schema: true } } },
        });
        const alt = rows.length ? await this.altCtx(workspaceId, rows) : undefined;
        return new Map(
            rows.map((e) => {
                const shaped = this.shape(e, undefined, e.contentType.schema, alt);
                shaped.__type = e.contentType.apiId;
                return [e.id, shaped] as const;
            }),
        );
    }

    /** Map of reusable-component apiId → its field defs, for resolving relation fields
     *  nested inside components / dynamic zones. */
    private async componentFieldMap(workspaceId: string): Promise<Map<string, SchemaField[]>> {
        const comps = await this.prisma.contentType.findMany({ where: { workspaceId, kind: "COMPONENT" }, select: { apiId: true, schema: true } });
        return new Map(comps.map((c) => [c.apiId, fieldsOf(c.schema)] as const));
    }

    /** Walk a field set against a data object, recursing into components / dynamic
     *  zones, and for every forward Reference field either collect its ids (mode
     *  "collect") or replace them with the shaped entries (mode "replace"). Covers
     *  relations at any depth, so component relations populate like top-level ones. */
    private walkForwardRefs(
        fields: SchemaField[],
        data: Record<string, unknown>,
        components: Map<string, SchemaField[]>,
        mode: "collect" | "replace",
        ids: Map<string, Set<string>>,
        byId: Map<string, Record<string, unknown>>,
        proj?: Projection,
    ): void {
        const pick = (field: string, e: Record<string, unknown> | undefined) => (e && proj ? projectRef(e, field, proj) : e);
        for (const f of fields) {
            if (f.type === "Reference" && !f.mappedByField && (f.referencedTypeId || f.referencedTypeIds?.length)) {
                if (!(f.name in data)) continue;
                if (mode === "collect") {
                    const set = ids.get(f.name) ?? new Set<string>();
                    for (const id of refIds(data[f.name])) set.add(id);
                    ids.set(f.name, set);
                } else if (f.multiple) {
                    data[f.name] = refIds(data[f.name])
                        .map((id) => pick(f.name, byId.get(id)))
                        .filter((e): e is Record<string, unknown> => !!e);
                } else {
                    const id = typeof data[f.name] === "string" ? (data[f.name] as string) : null;
                    data[f.name] = id ? (pick(f.name, byId.get(id)) ?? null) : null;
                }
            } else if (f.type === "Component") {
                const sub = f.componentApiId ? (components.get(f.componentApiId) ?? []) : (f.fields ?? []);
                const v = data[f.name];
                if (f.repeatable && Array.isArray(v)) {
                    for (const it of v) if (it && typeof it === "object" && !Array.isArray(it)) this.walkForwardRefs(sub, it as Record<string, unknown>, components, mode, ids, byId, proj);
                } else if (v && typeof v === "object" && !Array.isArray(v)) {
                    this.walkForwardRefs(sub, v as Record<string, unknown>, components, mode, ids, byId, proj);
                }
            } else if (f.type === "DynamicZone" && Array.isArray(data[f.name])) {
                for (const it of data[f.name] as unknown[]) {
                    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
                    const comp = (it as Record<string, unknown>).__component;
                    const sub = typeof comp === "string" ? components.get(comp) : undefined;
                    if (sub) this.walkForwardRefs(sub, it as Record<string, unknown>, components, mode, ids, byId, proj);
                }
            }
        }
    }

    /**
     * Expand Reference (relation) fields in place, both directions:
     *  - Forward: the stored entry id(s) become the full referenced entries
     *    (single → object|null, multiple → array), at any depth — including relations
     *    nested inside components and dynamic zones.
     *  - Reverse (mappedByField): the field is filled from the join table with the
     *    entries whose forward field points at this entry ("posts by this author").
     *    Reverse fields are top-level only (components hold one-way relations).
     * Everything resolves to published entries only (or any status under a preview
     * token), and missing/unpublished refs are dropped.
     */
    private async populateRefs(ct: ContentType, items: Record<string, unknown>[], opts: QueryOpts): Promise<void> {
        if (!items.length) return;
        const proj = projectionOf(opts);
        const schemaFields = fieldsOf(ct.schema);
        const refFields = schemaFields.filter((f) => f.type === "Reference");
        const hasNesting = schemaFields.some((f) => f.type === "Component" || f.type === "DynamicZone");
        const reverse = (proj.top ? refFields.filter((f) => proj.top!.includes(f.name)) : refFields).filter((f) => f.mappedByField && f.referencedTypeId);
        const hasForward = refFields.some((f) => !f.mappedByField && (f.referencedTypeId || f.referencedTypeIds?.length)) || hasNesting;
        if (!hasForward && !reverse.length) return;

        // ── Forward: ids stored in the entry data, at any depth ─────────────────────
        if (hasForward) {
            const components = hasNesting ? await this.componentFieldMap(ct.workspaceId) : new Map<string, SchemaField[]>();
            const ids = new Map<string, Set<string>>();
            const empty = new Map<string, Record<string, unknown>>();
            for (const item of items) this.walkForwardRefs(schemaFields, item, components, "collect", ids, empty);
            // Entries behind populated fields are read in full; the rest only need
            // their id and slug, so their content is never loaded.
            const full = new Set<string>();
            const light = new Set<string>();
            for (const [field, set] of ids) for (const id of set) (proj.populated(field) ? full : light).add(id);
            const byId = await this.shapedByIds(ct.workspaceId, [...full], opts.preview);
            const lightById = await this.shapedByIds(ct.workspaceId, [...light].filter((id) => !full.has(id)), opts.preview, true);
            for (const [id, e] of lightById) byId.set(id, e);
            for (const item of items) this.walkForwardRefs(schemaFields, item, components, "replace", new Map(), byId, proj);
        }

        // ── Reverse: derived from the join table (entries that link here) ───────────
        if (reverse.length) {
            const entryIds = items.map((it) => it.id).filter((x): x is string => typeof x === "string");
            for (const f of reverse) {
                const rels = await this.prisma.entryRelation.findMany({
                    where: { workspaceId: ct.workspaceId, toId: { in: entryIds }, fromTypeId: f.referencedTypeId, fromField: f.mappedByField },
                    orderBy: { order: "asc" },
                    select: { toId: true, fromId: true },
                    take: LINKS_MAX + 1,
                });
                if (rels.length > LINKS_MAX) throw new BadRequestException(`"${f.name}" links more than ${LINKS_MAX.toLocaleString("en-US")} entries here. Ask for fewer entries, leave the field out with fields=, or list the linked entries with filters[${f.mappedByField}]=<id>.`);
                const byTo = new Map<string, string[]>();
                for (const r of rels) {
                    const arr = byTo.get(r.toId) ?? [];
                    arr.push(r.fromId);
                    byTo.set(r.toId, arr);
                }
                const byId = await this.shapedByIds(ct.workspaceId, [...new Set(rels.map((r) => r.fromId))], opts.preview, !proj.populated(f.name) || rels.length > LINKS_FULL);
                for (const item of items) {
                    const linked = (byTo.get(item.id as string) ?? [])
                        .map((id) => byId.get(id))
                        .filter((e): e is Record<string, unknown> => !!e)
                        .map((e) => projectRef(e, f.name, proj));
                    item[f.name] = f.multiple ? linked : (linked[0] ?? null);
                }
            }
        }
    }

    private where(ct: ContentType, opts: QueryOpts): Prisma.ContentEntryWhereInput {
        const AND: Prisma.ContentEntryWhereInput[] = [];
        if (opts.locale) AND.push({ locale: opts.locale });
        for (const [k, v] of Object.entries(opts.filters ?? {})) {
            if (k === "slug") AND.push({ slug: String(v) });
            else AND.push({ data: { path: [k], equals: coerce(String(v)) } });
        }
        return {
            workspaceId: ct.workspaceId,
            contentTypeId: ct.id,
            ...(opts.preview ? {} : { status: "PUBLISHED" }),
            ...(AND.length ? { AND } : {}),
        };
    }

    private sortOf(sort?: string): { by: Prisma.Sql; dir: Prisma.Sql } {
        const [[field, dir]] = Object.entries(this.orderBy(sort)) as [string, string][];
        return { by: Prisma.raw(`e."${field}"`), dir: dir === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC` }; // field is one of SORTABLE
    }

    private orderBy(sort?: string): Prisma.ContentEntryOrderByWithRelationInput {
        if (sort) {
            const [field, dir] = sort.split(":");
            if (SORTABLE.has(field)) return { [field]: dir === "asc" ? "asc" : "desc" };
        }
        return { publishedAt: "desc" };
    }

    /** The same conditions as `where`, in SQL over `e`, for lists. */
    private conditions(ct: ContentType, opts: QueryOpts): Prisma.Sql {
        const and = [Prisma.sql`e."workspaceId" = ${ct.workspaceId}`, Prisma.sql`e."contentTypeId" = ${ct.id}`];
        if (!opts.preview) and.push(Prisma.sql`e."status" = 'PUBLISHED'`);
        if (opts.locale) and.push(Prisma.sql`e."locale" = ${opts.locale}`);
        const ids: string[] = [];
        for (const [k, raw] of Object.entries(opts.filters ?? {})) {
            const v = String(raw);
            if (k === "slug") {
                and.push(Prisma.sql`e."slug" = ${v}`);
                continue;
            }
            const value = coerce(v);
            and.push(Prisma.sql`e."data" -> ${k} = ${JSON.stringify(value)}::jsonb`);
            if (k === "title" && typeof value === "string") and.push(Prisma.sql`e."title" = ${v}`);
            if (ENTRY_ID.test(v)) ids.push(v);
        }
        // Entries pointing at another entry (a page's service, its city) are found through
        // the index of everything a body names, not by opening every body of the type.
        if (ids.length) and.push(Prisma.sql`flowcms_entry_uses(e."data", e."draftData") @> ${ids}::text[]`);
        return Prisma.join(and, " AND ");
    }

    /** How many entries a list has in all. Kept a few seconds where it takes a while to count. */
    private async total(ct: ContentType, opts: QueryOpts): Promise<number> {
        const key = `dash:${ct.workspaceId}:total:${ct.id}:${JSON.stringify([!!opts.preview, opts.locale, opts.filters])}`;
        const hit = await this.cache.get<number>(key);
        if (hit !== null && hit !== undefined) return hit;
        const began = Date.now();
        const [{ n }] = await this.prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS "n" FROM "ContentEntry" e WHERE ${this.conditions(ct, opts)}`;
        if (Date.now() - began > 50) await this.cache.set(key, Number(n), 10);
        return Number(n);
    }

    /** Entries by id, in that order. Bodies are left unread when only an entry's own columns were asked for. */
    private async rowsOf(ids: string[], columnsOnly: boolean, preview?: boolean): Promise<ContentEntry[]> {
        // Asked again: one unpublished since its id was read must not be delivered.
        const where = { id: { in: ids }, ...(preview ? {} : { status: "PUBLISHED" as const }) };
        const rows = columnsOnly
            ? ((await this.prisma.contentEntry.findMany({ where, omit: { data: true, draftData: true } })) as unknown as ContentEntry[])
            : await this.prisma.contentEntry.findMany({ where });
        const byId = new Map(rows.map((r) => [r.id, r]));
        return ids.flatMap((id) => byId.get(id) ?? []);
    }

    async listForType(ct: ContentType, opts: QueryOpts) {
        const top = projectionOf(opts).top;
        const columnsOnly = !!top?.length && top.every((f) => COLUMNS.has(f));
        // Walking a whole collection (a sitemap): id order, from where the last call ended, so
        // the last page costs the same as the first and an edit meanwhile skips nothing.
        const walk = opts.cursor !== undefined;
        const take = Math.min(Math.max(opts.limit ?? 25, 1), walk && top?.length ? WALK_MAX : 100);
        const skip = Math.max(opts.offset ?? 0, 0);
        const { by, dir } = this.sortOf(opts.sort);
        const where = this.conditions(ct, opts);
        const [found, total] = await Promise.all([
            walk
                ? this.prisma.$queryRaw<{ id: string }[]>`SELECT e."id" FROM "ContentEntry" e WHERE ${where} AND e."id" > ${opts.cursor} ORDER BY e."id" LIMIT ${take}`
                : // Entries that share a date (a bulk publish) keep one order, so no page repeats or skips one.
                  this.prisma.$queryRaw<{ id: string }[]>`SELECT e."id" FROM "ContentEntry" e WHERE ${where} ORDER BY ${by} ${dir}, e."id" ${dir} LIMIT ${take} OFFSET ${skip}`,
            walk ? undefined : this.total(ct, opts),
        ]);
        const rows = await this.rowsOf(found.map((r) => r.id), columnsOnly, opts.preview);
        const alt = rows.length && !columnsOnly ? await this.altCtx(ct.workspaceId, rows) : undefined;
        const data = rows.map((e) => this.shape(e, top, ct.schema, alt));
        await this.populateRefs(ct, data, opts);
        if (walk) return { data, meta: { limit: take, nextCursor: found.length === take ? found[found.length - 1].id : null } };
        return { data, meta: { total, limit: take, offset: skip } };
    }

    /** Seconds-since-epoch expiry of a preview token that is valid for this exact workspace, type and slug; else null.
     *  Read-only: a workspace with no preview secret yet simply has no valid tokens. */
    async previewExpiry(workspaceId: string, typeApiId: string, slug: string, token: string): Promise<number | null> {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { slug: true, previewSecretEnc: true } });
        if (!ws?.previewSecretEnc) return null;
        let secret: string;
        try {
            secret = decryptSecret(ws.previewSecretEnc);
        } catch {
            return null;
        }
        if (!verifyPreviewToken(secret, ws.slug, typeApiId, slug, token)) return null;
        return Number(token.slice(0, token.indexOf(".")));
    }

    /** `previewToken` is an extra permission for this one entry: when it checks out, the entry is
     *  delivered even as a draft, from its pending draft copy when there is one (what Studio shows).
     *  Anything else about the token (wrong, expired, other entry) is ignored: normal published delivery. */
    async oneForType(ct: ContentType, idOrSlug: string, opts: QueryOpts, previewToken?: string) {
        const match = { OR: [{ id: idOrSlug }, { slug: idOrSlug }] };
        if (previewToken && !opts.preview) {
            const any = await this.prisma.contentEntry.findFirst({ where: { ...this.where(ct, { ...opts, filters: {}, preview: true }), ...match } });
            if (any && (await this.previewExpiry(ct.workspaceId, ct.apiId, any.slug ?? "", previewToken))) {
                // Relations stay published-only (opts.preview unset): the token unlocks one entry, not the ones it links to.
                return this.deliver(ct, { ...any, data: any.draftData ?? any.data }, opts);
            }
        }
        const entry = await this.prisma.contentEntry.findFirst({ where: { ...this.where(ct, { ...opts, filters: {} }), ...match } });
        if (!entry) throw new NotFoundException("Not found.");
        return this.deliver(ct, entry, opts);
    }

    private async deliver(ct: ContentType, entry: ContentEntry, opts: QueryOpts) {
        const data = this.shape(entry, projectionOf(opts).top, ct.schema, await this.altCtx(ct.workspaceId, [entry]));
        await this.populateRefs(ct, [data], opts);
        return { data };
    }

    async singleForType(ct: ContentType, opts: QueryOpts) {
        const entry = await this.prisma.contentEntry.findFirst({
            where: this.where(ct, { ...opts, filters: {} }),
            orderBy: this.orderBy(opts.sort),
        });
        const data = entry ? this.shape(entry, projectionOf(opts).top, ct.schema, await this.altCtx(ct.workspaceId, [entry])) : null;
        if (data) await this.populateRefs(ct, [data], opts);
        return { data };
    }

    /** REST entry point: resolves the type and dispatches collection vs single. */
    async list(workspaceId: string, type: string, opts: QueryOpts) {
        const ct = await this.resolveType(workspaceId, type);
        if (ct.kind === "SINGLE") return this.singleForType(ct, opts);
        return this.listForType(ct, opts);
    }

    async one(workspaceId: string, type: string, idOrSlug: string, opts: QueryOpts, previewToken?: string) {
        const ct = await this.resolveType(workspaceId, type);
        if (ct.kind === "SINGLE") return this.singleForType(ct, opts);
        return this.oneForType(ct, idOrSlug, opts, previewToken);
    }

    /** Does this preview token open this entry? Unknown types are just "not valid". */
    async verifyPreview(workspaceId: string, type: string, slug: string, token: string): Promise<{ valid: boolean; expiresAt?: number }> {
        const ct = await this.resolveType(workspaceId, type).catch(() => null);
        const exp = ct && token ? await this.previewExpiry(workspaceId, ct.apiId, slug, token) : null;
        return exp ? { valid: true, expiresAt: exp } : { valid: false };
    }
}
