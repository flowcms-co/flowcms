import type { ScorePage } from "@flowcms/shared";
import { entryToCanonicalContent, isHtml, META_KEYS } from "../../content/canonical-content";
import { placeholdersIn } from "../../content/slug-pattern";
import { fieldsOf } from "../../content/entry-validation";

/** Pure rule resolution: entries + the entries they reference + a rule in, scorer input out.
 *  The Nest service only loads and stores. */

export type RuleLike = {
    key: string;
    contentTypeApiId: string;
    groupByField: string;
    hubField?: string | null;
    pathPrefix?: string | null;
    maskFields: string[];
    excludeFields: string[];
    includeDrafts: boolean;
    bands?: unknown;
};
export type EntryRow = { id: string; path: string; title?: string | null; data: Record<string, unknown>; draftData?: Record<string, unknown> | null };
export type RefRow = { id: string; title?: string | null; data: Record<string, unknown> };
export type ClusterInput = { key: string; label: string; hubId: string | null; pages: ScorePage[] };

/** The copy a writer is editing (draft over live), or the live copy only. */
export const workingData = (e: EntryRow, includeDrafts: boolean) => (includeDrafts ? e.draftData ?? e.data : e.data) ?? {};

const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && !!x);
/** Template tokens like "{City:Near You}" are not part of a name. */
const tidy = (t: string) => t.replace(/\s*\{[^}]*\}/g, "").trim();

/** Terms to mask on one page. "city.cityName" reads cityName on the entry(ies) the `city`
 *  field points at; a plain field ("nearbyAreas") is split on commas. */
export function maskTermsOf(data: Record<string, unknown>, maskFields: string[], refs: Map<string, RefRow>): string[] {
    const out: string[] = [];
    for (const f of maskFields) {
        const dot = f.indexOf(".");
        if (dot < 0) {
            const v = data[f];
            for (const s of Array.isArray(v) ? v : [v]) if (typeof s === "string") out.push(...s.split(","));
            continue;
        }
        for (const id of idsOf(data[f.slice(0, dot)])) {
            const v = refs.get(id)?.data[f.slice(dot + 1)];
            if (typeof v === "string") out.push(v);
        }
    }
    return out.map((t) => t.trim()).filter(Boolean);
}

/** One page as the scorer reads it: excluded fields dropped, text in canonical order, mask terms from the rule.
 *  The scan and the editor's live recheck both go through here, so a page scores the same in both. */
export function toScorePage(id: string, path: string, data: Record<string, unknown>, rule: Pick<RuleLike, "excludeFields" | "maskFields">, refs: Map<string, RefRow>): ScorePage {
    const exclude = new Set(rule.excludeFields);
    const kept = Object.fromEntries(Object.entries(data).filter(([k]) => !exclude.has(k)));
    return { id, path, text: entryToCanonicalContent({ data: kept }).ordered.join("\n"), maskTerms: maskTermsOf(data, rule.maskFields, refs) };
}

/** Same clusters as buildClusters, awaiting `tick` every 20 pages so a big workspace does not hold the event loop. */
export async function buildClustersAsync(entries: EntryRow[], refs: Map<string, RefRow>, rule: RuleLike, tick: () => Promise<void>): Promise<ClusterInput[]> {
    const out: ClusterInput[] = [];
    let n = 0;
    for (const c of buildClusters(entries, refs, rule, true)) {
        const pages: ScorePage[] = [];
        for (const e of c.rows) {
            if (++n % 20 === 0) await tick();
            pages.push(toScorePage(e.id, e.path, workingData(e, rule.includeDrafts), rule, refs));
        }
        out.push({ key: c.key, label: c.label, hubId: c.hubId, pages });
    }
    return out;
}

export function buildClusters(entries: EntryRow[], refs: Map<string, RefRow>, rule: RuleLike): ClusterInput[];
/** Group only: each cluster with its entries, the pages not built yet. */
export function buildClusters(entries: EntryRow[], refs: Map<string, RefRow>, rule: RuleLike, groupOnly: true): (Omit<ClusterInput, "pages"> & { rows: EntryRow[] })[];
export function buildClusters(entries: EntryRow[], refs: Map<string, RefRow>, rule: RuleLike, groupOnly = false): (ClusterInput | (Omit<ClusterInput, "pages"> & { rows: EntryRow[] }))[] {
    const groups = new Map<string, EntryRow[]>();
    for (const e of entries) {
        if (rule.pathPrefix && !e.path.startsWith(rule.pathPrefix)) continue;
        const data = workingData(e, rule.includeDrafts);
        const key = rule.groupByField ? idsOf(data[rule.groupByField])[0] ?? "" : e.path.split("/")[1] ?? "";
        if (!key) continue;
        (groups.get(key) ?? groups.set(key, []).get(key)!).push(e);
    }
    const out: (ClusterInput | (Omit<ClusterInput, "pages"> & { rows: EntryRow[] }))[] = [];
    for (const [key, es] of groups) {
        if (es.length < 2) continue;
        const hub = rule.groupByField ? refs.get(key) : undefined;
        const head = { key, label: tidy(hub?.title ?? String(hub?.data.title ?? "")) || key, hubId: hub ? hub.id : null };
        out.push(groupOnly ? { ...head, rows: es } : { ...head, pages: es.map((e) => toScorePage(e.id, e.path, workingData(e, rule.includeDrafts), rule, refs)) });
    }
    return out;
}

// ── auto-suggested rules ──

export type TypeRow = { id: string; apiId: string; name: string; schema: unknown };
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const plainShort = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !isHtml(v) && wordCount(v) <= 4;

/**
 * A type whose route pattern carries two reference fields (`/{service.slug}/{city.slug}`)
 * is grouped by the first; the second reference's short text fields and the pages' own
 * plain comma lists are the mask. A type with no reference pattern but a path prefix is
 * grouped by that first path segment.
 * `sample` gives some entries per type id, `refs` the entries they reference.
 */
/** A rule key the controller accepts: lowercase letters, digits and dashes, 64 at most. */
export const ruleKeyOf = (apiId: string) => apiId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 64) || "rule";

export function suggestRules(types: TypeRow[], sample: Map<string, EntryRow[]>, refs: Map<string, RefRow>): RuleLike[] {
    const rules: RuleLike[] = [];
    for (const t of types) {
        const es = sample.get(t.id) ?? [];
        if (es.length < 2) continue;
        const schema = (t.schema ?? {}) as { routePattern?: unknown };
        const pattern = String(schema.routePattern ?? "");
        const fields = fieldsOf(t.schema);
        const refNames = placeholdersIn(pattern).filter((k) => k.includes(".")).map((k) => k.split(".")[0])
            .filter((n, i, a) => a.indexOf(n) === i && fields.find((f) => f.name === n)?.type === "Reference");
        if (refNames.length < 2) {
            // Fallback: no reference pattern, so group by the first path segment.
            const prefixed = es.every((e) => e.path.split("/").filter(Boolean).length >= 2);
            if (prefixed) rules.push({ key: ruleKeyOf(t.apiId), contentTypeApiId: t.apiId, groupByField: "", maskFields: [], excludeFields: [], includeDrafts: true });
            continue;
        }
        const [first, second] = refNames;
        // Fields of the second reference whose values are short plain strings on every referenced entry.
        const seen = new Map<string, { ok: number; bad: number }>();
        for (const e of es) {
            for (const id of idsOf(e.data[second])) {
                for (const [k, v] of Object.entries(refs.get(id)?.data ?? {})) {
                    if (typeof v !== "string" || !v.trim() || k === "slug") continue;
                    const c = seen.get(k) ?? seen.set(k, { ok: 0, bad: 0 }).get(k)!;
                    if (plainShort(v)) c.ok++; else c.bad++;
                }
            }
        }
        const refMask = [...seen].filter(([, c]) => c.ok && !c.bad).map(([k]) => `${second}.${k}`);
        // The pages' own top-level plain comma lists ("Lodi, Lathrop, Manteca").
        const lists = new Map<string, number>();
        for (const e of es) {
            for (const [k, v] of Object.entries(e.data)) {
                if (META_KEYS.has(k.toLowerCase()) || typeof v !== "string" || isHtml(v) || !v.includes(",")) continue;
                if (v.split(",").every((p) => plainShort(p))) lists.set(k, (lists.get(k) ?? 0) + 1);
            }
        }
        const listMask = [...lists].filter(([, n]) => n >= es.length / 2).map(([k]) => k);
        rules.push({ key: ruleKeyOf(t.apiId), contentTypeApiId: t.apiId, groupByField: first, hubField: first, maskFields: [...refMask, ...listMask], excludeFields: [], includeDrafts: true });
    }
    return rules;
}
