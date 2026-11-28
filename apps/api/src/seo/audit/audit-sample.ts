/**
 * Checking a large page type by sample. A type over SAMPLE_OVER pages is checked by
 * fetching SAMPLE_SIZE of them, stratified by the CMS grouping (the parent a page
 * references, at least MIN_PER_GROUP each), the rest the stalest pages and the pages
 * with the most search impressions. When the sample disagrees, the type is split by
 * facts the CMS already knows (has FAQs, a robots field, the parent), SAMPLE_SIZE more
 * are fetched in each disagreeing part, at most ESCALATE_ROUNDS times; what is still
 * unresolved is "mixed" and its unverified pages wait for the background sweep.
 * Pure: the caller does the fetching.
 */
import { templateOf, type PlanPage, type PlanRow, type Sampled, type Template } from "./audit-plan";

/** A page type with more pages than this to check is checked by sample; at most this many are fetched whole. */
export const SAMPLE_OVER = 30;
export const SAMPLE_SIZE = 20;
export const MIN_PER_GROUP = 2;
export const ESCALATE_ROUNDS = 3;
/** Most live requests one run makes (the sweep is the way to every URL). */
export const RUN_BUDGET = 1500;

/** What the CMS knows about a page without fetching it. */
export type Cand = PlanPage & { group?: string; facts?: Record<string, string> };
const FEATURES = ["hasFaqs", "robots", "group"] as const;

const staleAt = (rows: Map<string, PlanRow>, p: PlanPage) => rows.get(p.id)?.fetchedAt?.getTime() ?? 0;
const byStale = (rows: Map<string, PlanRow>) => (a: PlanPage, b: PlanPage) => staleAt(rows, a) - staleAt(rows, b) || (a.id < b.id ? -1 : 1);

/** Up to `size` pages of `list` to fetch: one per group, then a second per group, then
 *  half of what is left from the top pages by impressions and the rest the stalest. */
export function pickSample<T extends Cand>(list: T[], rows: Map<string, PlanRow>, impressions: Map<string, number>, size = SAMPLE_SIZE): T[] {
    const stale = [...list].sort(byStale(rows));
    const out: T[] = [];
    const taken = new Set<string>();
    const add = (p: T) => { if (out.length < size && !taken.has(p.id)) { taken.add(p.id); out.push(p); } };
    const groups = new Map<string, T[]>();
    for (const p of stale) groups.set(p.group ?? "", [...(groups.get(p.group ?? "") ?? []), p]);
    const ordered = [...groups.values()].sort((a, b) => byStale(rows)(a[0], b[0]));
    for (let k = 0; k < MIN_PER_GROUP; k++) for (const g of ordered) if (g[k]) add(g[k]);
    const left = size - out.length;
    const imp = (p: T) => impressions.get(p.path) ?? 0;
    for (const p of [...list].sort((a, b) => imp(b) - imp(a) || byStale(rows)(a, b))) { if (out.length >= size - Math.floor(left / 2) || !imp(p)) break; add(p); }
    for (const p of stale) add(p);
    return out;
}

/** What a fetched page says about its template, as one comparable key. */
const keyOf = (s: Sampled) => `${s.live.status}|${[...s.live.ldTypes].sort().join(",")}|${!!s.live.canonical}|${s.live.noindex}`;

/** The parts of a type that can be judged apart. All one part while the fetched pages
 *  agree; else split on the first CMS fact that separates the pages that disagree. */
export function splitByFacts<T extends Cand>(members: T[], fetched: Map<string, Sampled>): T[][] {
    const got = members.filter((m) => fetched.has(m.id));
    if (new Set(got.map((m) => keyOf(fetched.get(m.id)!))).size <= 1) return [members];
    for (const f of FEATURES) {
        const seen = new Map<string, string>();
        const explains = got.every((m) => {
            const v = f === "group" ? m.group ?? "" : m.facts?.[f] ?? "";
            const k = keyOf(fetched.get(m.id)!);
            if (seen.has(v) && seen.get(v) !== k) return false;
            seen.set(v, k);
            return true;
        });
        if (!explains || seen.size < 2) continue;
        const parts = new Map<string, T[]>();
        for (const m of members) { const v = f === "group" ? m.group ?? "" : m.facts?.[f] ?? ""; parts.set(v, [...(parts.get(v) ?? []), m]); }
        return [...parts.values()];
    }
    return [members];
}

export type Verified<T extends Cand> = {
    /** Parts the fetched pages agree on: their unfetched pages are inferred from the template. */
    agreed: { members: T[]; template: Template; sample: number }[];
    /** Unfetched pages of parts still disagreeing after the last round: left for the sweep. */
    mixed: T[];
};

/**
 * Verify one sampled type. `fetched` holds what the first sample returned; `fetchMore`
 * fetches the pages it is given, adds them to `fetched` and returns how many were
 * actually requested (0 when the run budget is spent).
 */
export async function verifyType<T extends Cand>(o: { members: T[]; fetched: Map<string, Sampled>; fetchMore: (pages: T[]) => Promise<number>; rows: Map<string, PlanRow>; impressions: Map<string, number> }): Promise<Verified<T>> {
    for (let round = 0; ; round++) {
        const judged = splitByFacts(o.members, o.fetched).map((g) => {
            const got = g.filter((m) => o.fetched.has(m.id)).map((m) => o.fetched.get(m.id)!);
            const enough = got.length > 0 && got.length >= Math.min(SAMPLE_SIZE, g.length) / 2;
            return { members: g, sample: got.length, template: enough ? templateOf(got) : null };
        });
        const bad = judged.filter((j) => !j.template);
        const agreed = judged.filter((j): j is typeof j & { template: Template } => !!j.template);
        const more = round < ESCALATE_ROUNDS ? bad.flatMap((b) => pickSample(b.members.filter((m) => !o.fetched.has(m.id)), o.rows, o.impressions)) : [];
        if (more.length && (await o.fetchMore(more)) > 0) continue;
        return { agreed, mixed: bad.flatMap((b) => b.members.filter((m) => !o.fetched.has(m.id))) };
    }
}
