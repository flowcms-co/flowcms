import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@flowcms/db";
import { mergeBands, scoreCluster, type Band, type Bands, type ClusterScore, type ScorePage } from "@flowcms/shared";
import { PrismaService } from "../../prisma/prisma.service";
import { fieldsOf } from "../../content/entry-validation";
import { entryPath } from "../../content/route-path";
import { placeholdersIn, resolvePlaceholders } from "../../content/slug-pattern";
import { SeoService } from "../seo.service";
import { isNoindex } from "../link-targets";
import { buildClusters, buildClustersAsync, suggestRules, toScorePage, workingData, type ClusterInput, type EntryRow, type RefRow, type RuleLike, type TypeRow } from "./similarity-input";
import { checkPage, gatePage } from "./similarity-page";
import type { JobHelpers } from "../../jobs/jobs.service";

export const KEEP_REPORTS = 12;
/** Stored when the last rule is deleted, so the suggested rules do not come back on their own. The key cannot be typed (underscore). */
export const OFF_KEY = "_off";
const SAMPLE = 50;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));
/** Slash-tolerant impressions lookup for one page path. */
export const impressionsOf = (imp: Map<string, number>, path: string) => {
    const bare = path.replace(/(.)\/+$/, "$1") || "/";
    return imp.get(bare) ?? imp.get(`${bare}/`) ?? 0;
};
// ponytail: the CMS has no noindex column, so a page counts as noindex when its data says so
// (allowIndexing false, noindex true or a robots value with noindex). Read the live robots tag if this misses.
export { isNoindex };
/** What a cluster is worth working on: overlap x value, noindex-only clusters last. */
export const rankClusters = <T extends { priority: number; allNoindex: boolean }>(cs: T[]) => cs.sort((a, b) => Number(a.allNoindex) - Number(b.allNoindex) || b.priority - a.priority);
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && !!x);

/** One scored cluster of published pages, as the audit reads it. */
export type AuditCluster = { id: string; label: string; hubId: string | null; band: Band; meanPairwise: number; uniqueWords: number; pages: { id: string; path?: string; maskTerms: string[] }[] };
type AuditPage = { id: string; path: string; typeId: string; data: Record<string, unknown> };

type TypeFull = TypeRow & { pluralApiId: string | null };

@Injectable()
export class SimilarityService {
    constructor(private readonly prisma: PrismaService, private readonly seo: SeoService) {}

    private async types(workspaceId: string): Promise<TypeFull[]> {
        return this.prisma.contentType.findMany({
            where: { workspaceId, kind: { not: "COMPONENT" } },
            select: { id: true, apiId: true, pluralApiId: true, name: true, schema: true },
        });
    }

    /** Entries the given reference fields point at, fetched once. */
    private async refsOf(workspaceId: string, entries: { data: unknown; draftData?: unknown }[], names: string[]): Promise<Map<string, RefRow>> {
        const ids = new Set<string>();
        for (const e of entries) for (const d of [e.data, e.draftData]) for (const n of names) for (const id of idsOf((d as Record<string, unknown> | null)?.[n])) ids.add(id);
        const list = [...ids];
        const out = new Map<string, RefRow>();
        for (let i = 0; i < list.length; i += 5000) {
            const rows = await this.prisma.contentEntry.findMany({ where: { workspaceId, id: { in: list.slice(i, i + 5000) } }, select: { id: true, title: true, data: true } });
            for (const r of rows) out.set(r.id, { id: r.id, title: r.title, data: (r.data ?? {}) as Record<string, unknown> });
        }
        return out;
    }

    /** Stored rules, else the ones suggested from the content types' route patterns. Kept 60 s per workspace
     *  (the editor badge asks on every pause in typing); a rule edit drops it at once. */
    private rulesMemo = new Map<string, { at: number; value: Promise<{ rules: RuleLike[]; suggested: boolean }> }>();
    rules(workspaceId: string): Promise<{ rules: RuleLike[]; suggested: boolean; off?: boolean }> {
        const hit = this.rulesMemo.get(workspaceId);
        if (hit && Date.now() - hit.at < 60_000) return hit.value;
        const value = this.readRules(workspaceId);
        this.rulesMemo.set(workspaceId, { at: Date.now(), value });
        // A failed read is not kept.
        value.catch(() => this.rulesMemo.delete(workspaceId));
        return value;
    }

    private async readRules(workspaceId: string): Promise<{ rules: RuleLike[]; suggested: boolean; off?: boolean }> {
        const all = await this.prisma.similarityRule.findMany({ where: { workspaceId }, orderBy: { key: "asc" } });
        const stored = all.filter((r) => r.key !== OFF_KEY);
        // Switched off on purpose: no rules, and nothing suggested, until a rule is saved or the marker is removed.
        if (!stored.length && all.length) return { rules: [], suggested: false, off: true };
        if (stored.length) return { rules: stored.map((r) => ({ ...r, hubField: r.hubField ?? undefined, pathPrefix: r.pathPrefix ?? undefined })), suggested: false };
        const types = await this.types(workspaceId);
        const sample = new Map<string, EntryRow[]>();
        const rows: { data: unknown; draftData: unknown }[] = [];
        for (const t of types) {
            const es = await this.prisma.contentEntry.findMany({ where: { workspaceId, contentTypeId: t.id, status: { not: "ARCHIVED" } }, select: { id: true, slug: true, data: true, draftData: true }, take: SAMPLE, orderBy: { id: "asc" } });
            rows.push(...es);
            sample.set(t.id, es.map((e) => ({ id: e.id, path: entryPath(t, e.slug), data: (e.data ?? {}) as Record<string, unknown> })));
        }
        const names = types.flatMap((t) => fieldsOf(t.schema).filter((f) => f.type === "Reference").map((f) => f.name));
        return { rules: suggestRules(types, sample, await this.refsOf(workspaceId, rows, names)), suggested: true };
    }

    async upsertRule(workspaceId: string, key: string, dto: Omit<RuleLike, "key">) {
        const data = {
            contentTypeApiId: dto.contentTypeApiId,
            groupByField: dto.groupByField ?? "",
            hubField: dto.hubField ?? null,
            pathPrefix: dto.pathPrefix ?? null,
            maskFields: dto.maskFields ?? [],
            excludeFields: dto.excludeFields ?? [],
            includeDrafts: dto.includeDrafts ?? true,
            bands: (dto.bands ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        };
        await this.prisma.similarityRule.deleteMany({ where: { workspaceId, key: OFF_KEY } });
        const saved = await this.prisma.similarityRule.upsert({ where: { workspaceId_key: { workspaceId, key } }, create: { workspaceId, key, ...data }, update: data });
        this.rulesMemo.delete(workspaceId);
        return saved;
    }

    async deleteRule(workspaceId: string, key: string) {
        await this.prisma.similarityRule.deleteMany({ where: { workspaceId, key } });
        // Deleting the last rule must not bring the suggestions back as active rules: leave the off marker.
        if (key !== OFF_KEY && !(await this.prisma.similarityRule.count({ where: { workspaceId } }))) {
            await this.prisma.similarityRule.create({ data: { workspaceId, key: OFF_KEY, contentTypeApiId: "", groupByField: "", maskFields: [], excludeFields: [], includeDrafts: true, bands: Prisma.JsonNull } });
        }
        this.rulesMemo.delete(workspaceId);
        return { ok: true };
    }

    /** The latest report for each rule. Without `full` (no `similarity_meter`) the worst pages and
     *  repeated passages, the per-page data, are left out. */
    async latest(workspaceId: string, full = true) {
        const keys = (await this.rules(workspaceId)).rules.map((r) => r.key); // deleted rules' reports stay out
        const rows = await this.prisma.similarityReport.findMany({ where: { workspaceId, ruleKey: { in: keys } }, orderBy: { createdAt: "desc" }, distinct: ["ruleKey"] });
        const strip = (result: unknown) => {
            const r = result as { clusters?: Record<string, unknown>[] } | null;
            if (!r?.clusters) return result;
            // `means` (every page's own figure) is read through pages(), not here.
            return { ...r, clusters: r.clusters.map(({ means, worst, topPassages, ...rest }) => (void means, full ? { ...rest, worst, topPassages } : rest)) };
        };
        return { reports: rows.map((r) => ({ ruleKey: r.ruleKey, createdAt: r.createdAt, result: strip(r.result) })) };
    }

    /** The last KEEP_REPORTS reports of one rule, oldest first, with each cluster's headline numbers. */
    async history(workspaceId: string, ruleKey: string) {
        const rows = await this.prisma.similarityReport.findMany({ where: { workspaceId, ruleKey }, orderBy: { createdAt: "desc" }, take: KEEP_REPORTS });
        const reports = rows.reverse().map((r) => ({
            createdAt: r.createdAt,
            clusters: ((r.result as { clusters?: { key: string; label: string; meanPairwise: number; uniqueWords8: number; band: Band }[] } | null)?.clusters ?? []).map((c) => ({ key: c.key, label: c.label, meanPairwise: c.meanPairwise, uniqueWords8: c.uniqueWords8, band: c.band })),
        }));
        return { reports };
    }

    /** Reference fields a rule reads: its group, hub, mask paths and the type's URL pattern. */
    private refNames(type: TypeFull, rule: RuleLike): string[] {
        const pattern = placeholdersIn(String((type.schema as { routePattern?: unknown } | null)?.routePattern ?? ""));
        const names = new Set([rule.groupByField, rule.hubField ?? "", ...rule.maskFields.filter((f) => f.includes(".")).map((f) => f.split(".")[0]), ...pattern.map((k) => k.split(".")[0])]);
        names.delete("");
        return [...names];
    }

    /** The audit's view: every rule's clusters over the given published pages (live
     *  copy), scored with the rule's bands. Stored rules, else the suggested ones. */
    async forAudit(workspaceId: string, pages: AuditPage[], opts: { score?: (pages: ScorePage[], bands: Bands) => Promise<Pick<ClusterScore, "band" | "meanPairwise" | "uniqueWords8">> } = {}): Promise<AuditCluster[]> {
        const { rules } = await this.rules(workspaceId);
        const types = await this.types(workspaceId);
        const out: AuditCluster[] = [];
        for (const rule of rules) {
            // A path-prefix rule with no group field and no mask (the auto fallback) is no
            // template: its pages are unrelated articles, so they keep the per-page checks.
            if (!rule.groupByField && !rule.maskFields.length) continue;
            const type = types.find((t) => t.apiId === rule.contentTypeApiId);
            const mine = pages.filter((p) => p.typeId === type?.id);
            if (!type || mine.length < 2) continue;
            const refs = await this.refsOf(workspaceId, mine, this.refNames(type, rule));
            const entries: EntryRow[] = mine.map((p) => ({ id: p.id, path: p.path, data: p.data }));
            for (const c of await buildClustersAsync(entries, refs, rule, yieldLoop)) {
                const bands = mergeBands(rule.bands as Partial<Bands> | null);
                // The scoring is the heavy part: the audit hands in a scorer that runs in a worker thread.
                const s = await (opts.score ? opts.score(c.pages, bands) : scoreCluster(c.pages, { bands, yield: yieldLoop }));
                await yieldLoop();
                out.push({ id: `${rule.key}:${c.key}`, label: c.label, hubId: c.hubId, band: s.band, meanPairwise: s.meanPairwise, uniqueWords: s.uniqueWords8, pages: c.pages.map((p) => ({ id: p.id, path: p.path, maskTerms: p.maskTerms })) });
            }
        }
        return out;
    }

    /** Pages of the rule's type with their real paths, and what they reference. */
    private async load(workspaceId: string, rule: RuleLike) {
        const type = (await this.types(workspaceId)).find((t) => t.apiId === rule.contentTypeApiId);
        if (!type) return { entries: [] as EntryRow[], refs: new Map<string, RefRow>() };
        const rows = await this.prisma.contentEntry.findMany({
            where: { workspaceId, contentTypeId: type.id, status: rule.includeDrafts ? { not: "ARCHIVED" } : "PUBLISHED" },
            select: { id: true, slug: true, locale: true, title: true, data: true, draftData: true },
            orderBy: { id: "asc" },
        });
        const pattern = placeholdersIn(String((type.schema as { routePattern?: unknown } | null)?.routePattern ?? ""));
        const refs = await this.refsOf(workspaceId, rows, this.refNames(type, rule));
        const fields = fieldsOf(type.schema);
        const entries: EntryRow[] = [];
        for (const e of rows) {
            const data = (e.data ?? {}) as Record<string, unknown>;
            const values = pattern.length ? await resolvePlaceholders(fields, (e.draftData ?? data) as Record<string, unknown>, pattern, async (id) => { const r = refs.get(id); return r ? { slug: String(r.data.slug ?? "") || null, title: r.title ?? "" } : null; }) : undefined;
            entries.push({ id: e.id, title: e.title, path: entryPath(type, e.slug, { locale: e.locale, values }), data, draftData: (e.draftData ?? null) as Record<string, unknown> | null });
        }
        return { entries, refs };
    }

    /** Pages of the rule's type, clustered, kept 30 s so typing in the editor does not reload the type each time. */
    private cache = new Map<string, { at: number; clusters: ClusterInput[]; entries: Map<string, EntryRow>; refs: Map<string, RefRow> }>();
    private async clustered(workspaceId: string, rule: RuleLike) {
        const k = `${workspaceId}:${rule.key}`;
        const hit = this.cache.get(k);
        if (hit && Date.now() - hit.at < 30_000) return hit;
        const { entries, refs } = await this.load(workspaceId, rule);
        const fresh = { at: Date.now(), clusters: buildClusters(entries, refs, rule), entries: new Map(entries.map((e) => [e.id, e])), refs };
        // Drop every expired entry now, so a workspace that stopped editing does not keep its pages in memory.
        for (const [key, v] of this.cache) if (Date.now() - v.at >= 30_000) this.cache.delete(key);
        this.cache.set(k, fresh);
        return fresh;
    }

    /** Every clustered page's own figure from the latest reports (the scan's numbers, Community). */
    async pages(workspaceId: string) {
        // Only rules that still exist: a deleted rule's old reports must not feed the lists.
        const keys = (await this.rules(workspaceId)).rules.map((r) => r.key);
        const rows = await this.prisma.similarityReport.findMany({ where: { workspaceId, ruleKey: { in: keys } }, orderBy: { createdAt: "desc" }, distinct: ["ruleKey"] });
        const out: Record<string, { percent: number; band: Band; ruleKey: string; clusterKey: string; label: string }> = {};
        for (const r of rows) {
            for (const c of (r.result as { clusters?: { key: string; label: string; band: Band; means?: Record<string, number> }[] } | null)?.clusters ?? []) {
                for (const [id, percent] of Object.entries(c.means ?? {})) out[id] = { percent, band: c.band, ruleKey: r.ruleKey, clusterKey: c.key, label: c.label };
            }
        }
        return { pages: out };
    }

    /** The editor badge: the page's cluster, the stored figure from the last report and a live check of the
     *  open text (`draft` laid over the working copy) against the cluster's other pages. null when the page is in no cluster. */
    async pageView(workspaceId: string, entryId: string, full: boolean, draft?: Record<string, unknown>) {
        const entry = await this.prisma.contentEntry.findFirst({ where: { id: entryId, workspaceId }, select: { contentTypeId: true } });
        if (!entry) throw new NotFoundException("Page not found");
        const type = (await this.types(workspaceId)).find((t) => t.id === entry.contentTypeId);
        if (!type) return null;
        const { rules } = await this.rules(workspaceId);
        for (const rule of rules.filter((r) => r.contentTypeApiId === type.apiId)) {
            const L = await this.clustered(workspaceId, rule);
            const cluster = L.clusters.find((c) => c.pages.some((p) => p.id === entryId));
            if (!cluster) continue;
            const row = L.entries.get(entryId)!;
            const titles = new Map([...L.entries.values()].map((e) => [e.id, e.title ?? e.path]));
            const open = draft ? toScorePage(entryId, row.path, { ...workingData(row, rule.includeDrafts), ...draft }, rule, L.refs) : undefined;
            const live = checkPage(cluster, entryId, titles, open)!;
            const report = await this.prisma.similarityReport.findFirst({ where: { workspaceId, ruleKey: rule.key }, orderBy: { createdAt: "desc" } });
            const rc = (report?.result as { clusters?: { key: string; band: Band; meanPairwise: number; means?: Record<string, number> }[] } | null)?.clusters?.find((c) => c.key === cluster.key);
            return { ruleKey: rule.key, clusterKey: cluster.key, label: cluster.label, pages: cluster.pages.length, band: rc?.band ?? null, clusterPercent: rc?.meanPairwise ?? null, stored: rc?.means?.[entryId] ?? null, scannedAt: report?.createdAt ?? null, ...gatePage(live, full) };
        }
        return null;
    }

    /** Score every rule and store one report per rule (the last KEEP_REPORTS are kept). */
    async scan(workspaceId: string, helpers?: JobHelpers) {
        const { rules } = await this.rules(workspaceId);
        await helpers?.setTotal(rules.length);
        const impressions = await this.seo.impressionsByPath(workspaceId).catch(() => new Map<string, number>());
        const valueSource = impressions.size ? "impressions" : "pages";
        let done = 0;
        let clusters = 0;
        for (const rule of rules) {
            const { entries, refs } = await this.load(workspaceId, rule);
            const scored = [];
            const byId = new Map(entries.map((e) => [e.id, e]));
            for (const c of buildClusters(entries, refs, rule)) {
                const { perPage, ...s } = await scoreCluster(c.pages, { bands: mergeBands(rule.bands as Partial<Bands> | null), yield: yieldLoop });
                const uniqueWordsFull = perPage.length ? perPage.reduce((a, p) => a + p.uniqueFull * p.words, 0) / perPage.length : 0;
                const value = valueSource === "impressions" ? c.pages.reduce((a, p) => a + impressionsOf(impressions, p.path ?? ""), 0) : c.pages.length;
                const allNoindex = c.pages.every((p) => { const e = byId.get(p.id); return !!e && isNoindex(workingData(e, rule.includeDrafts)); });
                const pathOf = new Map(c.pages.map((p) => [p.id, p.path]));
                const worst = s.worst.map((w) => ({ ...w, closestPath: w.closestId ? pathOf.get(w.closestId) ?? null : null }));
                const means = Object.fromEntries(perPage.map((p) => [p.id, Math.round(p.mean * 1e4) / 1e4]));
                scored.push({ key: c.key, label: c.label, hubId: c.hubId, ...s, uniqueWordsFull, worst, means, value, valueSource, priority: s.meanPairwise * value, allNoindex });
            }
            rankClusters(scored);
            clusters += scored.length;
            await this.store(workspaceId, rule.key, { ruleKey: rule.key, includeDrafts: rule.includeDrafts, pages: entries.length, clusters: scored });
            await helpers?.progress(++done);
        }
        return { summary: `Scored ${clusters} cluster${clusters === 1 ? "" : "s"} across ${rules.length} rule${rules.length === 1 ? "" : "s"}` };
    }

    async store(workspaceId: string, ruleKey: string, result: Prisma.InputJsonValue) {
        await this.prisma.similarityReport.create({ data: { workspaceId, ruleKey, result } });
        const old = await this.prisma.similarityReport.findMany({ where: { workspaceId, ruleKey }, orderBy: { createdAt: "desc" }, skip: KEEP_REPORTS, select: { id: true } });
        if (old.length) await this.prisma.similarityReport.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    }
}
