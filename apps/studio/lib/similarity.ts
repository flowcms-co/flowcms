import type { Band, Bands } from "@flowcms/shared";

export type { Band, Bands };

export type WorstPage = { id: string; path?: string; words: number; mean: number; closest: number; closestId: string | null; closestPath?: string | null; uniqueFull: number };
export type Cluster = {
    key: string;
    label: string;
    hubId: string | null;
    pages: number;
    meanPairwise: number;
    medianClosest: number;
    uniqueWords8: number;
    uniqueWordsFull?: number;
    band: Band;
    value?: number;
    valueSource?: "impressions" | "pages";
    priority?: number;
    allNoindex?: boolean;
    /** Only present with the similarity_meter feature. */
    topPassages?: { text: string; count: number }[];
    worst?: WorstPage[];
};
export type Report = { ruleKey: string; createdAt: string; result: { pages: number; clusters: Cluster[] } };
export type Rule = {
    key: string;
    contentTypeApiId: string;
    groupByField: string;
    hubField?: string | null;
    maskFields: string[];
    excludeFields: string[];
    includeDrafts: boolean;
    bands?: Partial<Bands> | null;
};
export type Row = Cluster & { id: string; ruleKey: string };

export const pct = (v: number) => `${Math.round(v * 100)}%`;
export const clusterId = (ruleKey: string, key: string) => `${ruleKey}:${key}`;

/** Every cluster of every report in one list: priority first, noindex-only clusters last. */
export function rowsOf(reports: Report[]): Row[] {
    return reports
        .flatMap((r) => (r.result?.clusters ?? []).map((c) => ({ ...c, id: clusterId(r.ruleKey, c.key), ruleKey: r.ruleKey })))
        .sort((a, b) => Number(!!a.allNoindex) - Number(!!b.allNoindex) || (b.priority ?? b.meanPairwise) - (a.priority ?? a.meanPairwise));
}

export const BAND_STYLE: Record<Band, { chip: string; label: string }> = {
    green: { chip: "bg-success/10 text-success", label: "Healthy" },
    amber: { chip: "bg-warning/15 text-warning", label: "Watch" },
    red: { chip: "bg-error/10 text-error", label: "Too similar" },
};

/** Audit findings with no AI fix: a cluster needs its own words, and the batch-fix job refuses it. */
export const NO_AI_FIX = new Set(["SIMILARITY_CLUSTER"]);
export const aiFixable = (key: string) => !NO_AI_FIX.has(key);

/** The editor badge: `closest*` and `passages` only come with `similarity_meter`. */
export type PageView = {
    ruleKey: string;
    clusterKey: string;
    label: string;
    pages: number;
    band: Band | null;
    clusterPercent: number | null;
    /** This page's figure in the last scan, if it had one. */
    stored: number | null;
    scannedAt: string | null;
    /** Live: the open text against the cluster's other pages. */
    percent: number;
    siblings: number;
    sampled: boolean;
    closest?: number;
    closestId?: string | null;
    closestPath?: string | null;
    closestTitle?: string | null;
    passages?: { text: string; count: number }[];
};
/** Every clustered page's figure from the last scan (Community). */
export type PageFigures = Record<string, { percent: number; band: Band; ruleKey: string; clusterKey: string; label: string }>;

/** The badge line: "37% shared with its cluster · closest: Lodi, CA 64%". */
export const badgeLine = (v: Pick<PageView, "percent" | "closest" | "closestTitle" | "closestPath">) =>
    `${pct(v.percent)} shared with its cluster${v.closest != null && (v.closestTitle || v.closestPath) ? ` · closest: ${v.closestTitle || v.closestPath} ${pct(v.closest)}` : ""}`;
