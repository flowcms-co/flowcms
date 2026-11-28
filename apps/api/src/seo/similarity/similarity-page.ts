import { pageWords, scoreAgainst, shingles, type AgainstScore, type ScorePage } from "@flowcms/shared";
import type { ClusterInput } from "./similarity-input";

/** A page checked against the other pages of its cluster. */
export type PageCheck = {
    /** Share of the page's phrases found on the other pages, averaged: the scan's per-page mean. */
    percent: number;
    closest: number;
    closestId: string | null;
    closestPath: string | null;
    closestTitle: string | null;
    passages: AgainstScore["passages"];
    siblings: number;
    /** True when the cluster was bigger than the cap, so only the first pages by id were compared. */
    sampled: boolean;
};

/** Siblings compared per check. A cluster over this is sampled (by id, so a rerun picks the same pages). */
export const SIBLING_CAP = 200;

/** Each sibling's shingle set, built once per page object. The pages live in the service's cluster cache entry, so the sets
 *  live exactly as long as the entry: typing in the editor never reshingles the siblings. */
const shingleMemo = new WeakMap<ScorePage, ReturnType<typeof shingles>>();
const shinglesOf = (p: ScorePage) => {
    let set = shingleMemo.get(p);
    if (!set) shingleMemo.set(p, (set = shingles(pageWords(p.text, p.maskTerms))));
    return set;
};

/** `draft` is the open text (same shape the scan builds); without it the saved copy is checked. */
export function checkPage(cluster: ClusterInput, entryId: string, titles: Map<string, string>, draft?: ScorePage): PageCheck | null {
    const self = cluster.pages.find((p) => p.id === entryId);
    if (!self) return null;
    const others = cluster.pages.filter((p) => p.id !== entryId).sort((a, b) => (a.id < b.id ? -1 : 1));
    const used = others.slice(0, SIBLING_CAP);
    const me = draft ?? self;
    const s = scoreAgainst(pageWords(me.text, me.maskTerms), used.map((p) => ({ id: p.id, path: p.path, set: shinglesOf(p) })));
    return { percent: s.mean, closest: s.closest, closestId: s.closestId, closestPath: s.closestPath ?? null, closestTitle: s.closestId ? titles.get(s.closestId) ?? null : null, passages: s.passages, siblings: used.length, sampled: others.length > used.length };
}

/** Community sees the headline number only; the closest page and the shared passages are `similarity_meter`. */
export const gatePage = (c: PageCheck, full: boolean) => (full ? c : { percent: c.percent, siblings: c.siblings, sampled: c.sampled });
