import { LicenseService } from "../../license/license.service";
import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@flowcms/db";
import { decodeEntities } from "@flowcms/shared";
import { PrismaService } from "../../prisma/prisma.service";
import { MODEL_REGISTRY, type ModelId } from "../../ai/model-tiers";
import {
    auditPage,
    renderFinding,
    escalationTasks,
    contentHash,
    unmasked,
    trimMeta,
    type Finding,
    type LiveFacts,
    type RenderedFinding,
} from "./audit-engine";
import { lookupCode } from "./seo-codes";
import { entryToPageInput, type ParseContext } from "./parse-content";
import { SitePagesService, absoluteUrl, rankPages, type SitePage } from "../site-pages.service";
import { Stopped, isTransient, type Rate } from "../polite";
import { ESCALATE_ROUNDS, RUN_BUDGET, SAMPLE_SIZE, estimateSeconds, fetchOrder, inferLive, planRun, pushTo, type Action, type Cand, type PlanRow, type RunMode, type Sampled } from "./audit-plan";
import { verifyType } from "./audit-sample";
import { FetchSession } from "../../common/ssrf";
import { resolveTokens, str } from "./parse-content";
import { RULES_VERSION, expectsArticle, hasArticle, missingArticle, noindexFindings, rankSignal, toPaths, withRules } from "./indexing";
import { CacheService } from "../../cache/cache.service";
import { ContentEntriesService } from "../../content/content-entries.service";
import { altBackfillPatch, altLookupFrom, type AltLookup } from "../../content/alt-backfill";
import { entryToCanonicalContent } from "../../content/canonical-content";
import { fieldsOf } from "../../content/entry-validation";
import { mapLimit, psiReason } from "../seo-math";
import { buildIssues, type Coverage, type IssuePage, type PageRow, type SiteFinding } from "./audit-issues";
import { SeoService } from "../seo.service";
import { AssetsService } from "../../assets/assets.service";
import { oneAtATime } from "../../common/heavy-gate";
import { SimilarityService, type AuditCluster } from "../similarity/similarity.service";
import { openHeavy, type Heavy } from "./audit-heavy";
import { stringifyChunked } from "../../common/chunked-json";

/** Synthetic task scope for a full-page L1 audit row. */
const PAGE = "page";
/** Pages the pairwise duplicate-content check compares. */
const DUPLICATES_CAP = 400;
/** Pages handled between two yields to the event loop, so one pass never holds the API for long. */
const YIELD_EVERY = 50;
const tick = () => new Promise<void>((r) => setImmediate(r));
/** A yield that costs a clock read until 15 ms of work have gone by since the last one: bounds a block to one iteration. */
const slicer = () => { let at = Date.now(); return async () => { if (Date.now() - at >= 15) { await tick(); at = Date.now(); } }; };
/** Rows per write transaction, and ids per bulk update. */
const TX_ROWS = 200;
const BULK_IDS = 10_000;
/** The issue set is kept this long; a change marks it stale and the next read rebuilds it. */
const SNAPSHOT_TTL = 24 * 3600;
const SNAPSHOT_MAX_AGE_MS = 15 * 60_000;
/** The ledger row as the run reads it up front (no findings: a run never needs them). */
type Ledger = { id: string; contentHash: string; lastCheckedAt: Date | null; fetchedAt: Date | null; live: unknown; l1Findings?: unknown };
/** The issue set as JSON text (never parsed on the request path) and when its build started. */
type Snapshot = { builtAt: number; json: string };
/** Extra passes over pages the site refused (429/5xx) before leaving them for later. */
const RETRY_ROUNDS = 3;

type Progress = (p: { done: number; total: number; notChecked: number; failed: number; waitingSeconds?: number }) => Promise<void> | void;
/** Why a row holds no verdict: the live page answered 429/5xx or not at all. */
export type NotChecked = { notChecked: "rate limited" | "server error" | "no response"; status: number };
type RunState = { done: number; total: number; startedAt: string; mode?: RunMode; paused?: boolean; /** Held until then: the site asked us to slow down. */ waitingUntil?: string | null };

/** The site stopped serving pages through the audit fetch prefix (a rotated key, a
 *  removed rule). The run stops rather than record every page as broken. */
export class PrefixRejected extends Error {
    constructor() {
        super("Audit fetch prefix is no longer accepted by the site");
    }
}
/** A page with what the CMS knows of it before any fetch: its group (the first parent it references) and a few facts. */
const REF_ID = /^c[a-z0-9]{20,}$/;
function annotate(p: SitePage): SitePage & Cand {
    let group = "";
    for (const v of Object.values(p.data)) {
        const id = Array.isArray(v) ? v[0] : v;
        if (typeof id === "string" && REF_ID.test(id)) { group = id; break; }
    }
    const hasFaqs = Object.entries(p.data).some(([k, v]) => /faq/i.test(k) && Array.isArray(v) && v.length > 0);
    return { ...p, group, facts: { hasFaqs: hasFaqs ? "yes" : "no", robots: String(p.data.robots ?? "").trim().toLowerCase() } };
}
const notCheckedOf = (status: number): NotChecked => ({ status, notChecked: status === 429 ? "rate limited" : status === 0 ? "no response" : "server error" });

@Injectable()
export class SeoAuditService {
    private readonly logger = new Logger("SeoAudit");
    constructor(
        private readonly prisma: PrismaService,
        private readonly seo: SeoService,
        private readonly assets: AssetsService,
        private readonly sitePages: SitePagesService,
        private readonly cache: CacheService,
        private readonly entries: ContentEntriesService,
        private readonly similarity: SimilarityService,
        private readonly license: LicenseService,
    ) {}

    /** The issue set as text; `snapAtKey` holds when it was built, small enough to read on every request. */
    private snapKey(workspaceId: string) { return `seo:issues-snap:${workspaceId}`; }
    private snapAtKey(workspaceId: string) { return `seo:issues-at:${workspaceId}`; }
    private readonly memo = new Map<string, Snapshot>(); // the text kept per workspace, set straight from the build
    private staleKey(workspaceId: string) { return `seo:issues-stale:${workspaceId}`; }
    private altKey(workspaceId: string) { return `seo:audit-alt:${workspaceId}`; }
    private runKey(workspaceId: string) { return `seo:audit-run:${workspaceId}`; }

    /** The audit run in progress for this workspace, if any. */
    runState(workspaceId: string) {
        return this.cache.get<RunState>(this.runKey(workspaceId));
    }

    private ctlKey(workspaceId: string) { return `seo:audit-ctl:${workspaceId}`; }
    /** Ask the run in progress to pause, resume or stop. It obeys between pages. */
    async control(workspaceId: string, action: "pause" | "resume" | "cancel") {
        if (action === "resume") await this.cache.del(this.ctlKey(workspaceId));
        else await this.cache.set(this.ctlKey(workspaceId), action, 2 * 3600);
        const run = await this.runState(workspaceId);
        if (run) await this.cache.set(this.runKey(workspaceId), { ...run, paused: action === "pause" }, 2 * 3600);
        return { ok: true, run: await this.runState(workspaceId) };
    }
    /** Between pages: wait while paused; true when the run was cancelled. */
    private async stopRequested(workspaceId: string): Promise<boolean> {
        for (;;) {
            const ctl = await this.cache.get<string>(this.ctlKey(workspaceId));
            if (ctl !== "pause") return ctl === "cancel";
            await new Promise((r) => setTimeout(r, 2000));
        }
    }

    /** Rows written by the current rule set (or holding no verdict yet). Rows from
     *  an older version are never shown: they describe checks that no longer exist. */
    private readonly currentRows = { OR: [{ contentHash: { startsWith: `${RULES_VERSION}:` } }, { contentHash: "" }] };

    /** Asset-library alt text by image URL, for the workspace. */
    async altLookup(workspaceId: string): Promise<AltLookup> {
        return altLookupFrom(await this.altRows(workspaceId));
    }
    private altRows(workspaceId: string) {
        return this.prisma.media.findMany({ where: { workspaceId, alt: { not: null } }, select: { url: true, alt: true } });
    }
    /** A fingerprint of what the checks read besides the page: the site URL and every asset alt. */
    private altDigest(site: string | null, media: { url: string; alt: string | null }[]): string {
        let h = 2166136261;
        for (const ch of `${site ?? ""}\n${media.map((m) => `${m.url}\t${m.alt}`).sort().join("\n")}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
        return `${media.length}:${(h >>> 0).toString(16)}`;
    }

    /** What the entry inherits from the entries it references (a city page takes
     *  its service's description and fills {City} in its title template): their
     *  titles by field name, and whether any of them carries a description. */
    private async parentContext(workspaceId: string, data: Record<string, unknown>): Promise<Pick<ParseContext, "refTitles" | "parentHasDescription">> {
        const byField = new Map<string, string>();
        for (const [k, v] of Object.entries(data)) {
            const id = Array.isArray(v) ? v[0] : v;
            if (typeof id === "string" && /^c[a-z0-9]{20,}$/.test(id)) byField.set(k.toLowerCase(), id);
        }
        if (!byField.size) return {};
        const refs = await this.prisma.contentEntry.findMany({ where: { workspaceId, id: { in: [...new Set(byField.values())] } }, select: { id: true, title: true, data: true } });
        const byId = new Map(refs.map((r) => [r.id, r]));
        const refTitles: Record<string, string> = {};
        let parentHasDescription = false;
        for (const [field, id] of byField) {
            const r = byId.get(id);
            if (!r) continue;
            if (r.title) refTitles[field] = r.title;
            const d = (r.data ?? {}) as Record<string, unknown>;
            if (String(d.metaDescription ?? d.summary ?? "").trim()) parentHasDescription = true;
        }
        return { refTitles, parentHasDescription };
    }

    /** Build a rendered site-scope finding from a code (deterministic, no AI). */
    private siteFinding(
        code: string,
        opts: { values?: Finding["values"]; count?: number; pages?: IssuePage[]; ref?: string } = {},
    ): SiteFinding | null {
        const c = lookupCode(code);
        if (!c) return null;
        const rendered = renderFinding({ code, task: c.task, severity: c.severity, values: opts.values, ref: opts.ref });
        if (!rendered) return null;
        return { finding: rendered, count: opts.count, pages: opts.pages };
    }

    private utcDay(): string {
        return new Date().toISOString().slice(0, 10);
    }

    /** Run L1 deterministic detectors on one page, upserting the ledger. The page's
     *  URL is its real site path; when the workspace has a site URL, the title,
     *  description, canonical and JSON-LD are read from the live page (a conditional
     *  request: a 304 keeps the stored facts). `pre.live` supplies the page facts
     *  instead of fetching: the stored ones when nothing the page is built from
     *  changed, or ones inferred from a sample of its type. An entry that is not a
     *  published page of a page type is not audited (and leaves the ledger). */
    async auditEntry(workspaceId: string, entryId: string, pre?: { page?: SitePage; site?: string | null; altFor?: AltLookup; rate?: Rate; live?: LiveFacts | null; existing?: Ledger | null; at?: Date }) {
        const page = pre?.page ?? (await this.sitePages.pages(workspaceId, [entryId]))[0];
        if (!page) {
            const exists = await this.prisma.contentEntry.count({ where: { id: entryId, workspaceId } });
            if (!exists) throw new NotFoundException("Entry not found.");
            await this.prisma.pageAudit.deleteMany({ where: { workspaceId, target: entryId, task: PAGE } });
            return { skipped: true, notPage: true, findings: [] as Finding[] };
        }
        const site = pre ? (pre.site ?? null) : await this.sitePages.siteUrl(workspaceId);
        const altFor = pre?.altFor ?? (await this.altLookup(workspaceId));
        const where = { workspaceId_target_task: { workspaceId, target: entryId, task: PAGE } };
        // A run hands in the row it already loaded; a single re-audit reads it.
        const existing = (pre?.existing !== undefined ? pre.existing : await this.prisma.pageAudit.findUnique({ where })) as Ledger | null;
        const stored = (existing?.live ?? null) as (LiveFacts & Partial<NotChecked>) | null;

        let live: LiveFacts | null = pre?.live ?? null;
        let fetchedAt: Date | undefined;
        if (site && pre?.live === undefined) {
            const rate = pre?.rate ?? (await this.sitePages.crawlRate(workspaceId));
            const got = await this.seo.livePage(absoluteUrl(site, page.path), rate, stored?.status === 200 && !stored.inferred ? { etag: stored.etag, lastModified: stored.lastModified } : undefined);
            // The run's budget ended mid-redirect: nothing is known about the page, and nothing is written
            // ("no response" would be a claim about the site). It stays for the next run or the sweep.
            if (got.budgetSpent) return { skipped: false, budgetSpent: true as const, findings: [] as Finding[] };
            if (isTransient(got.status)) {
                // The site said "not now" (429, 5xx, no response). That is not a fact about
                // the page: record no finding. A page with an earlier verdict keeps it
                // (it still shows when it was last fetched); a page with none is marked
                // "not checked", so it is never counted as checked or clean.
                if (!existing || !stored || stored.notChecked) {
                    const mark = notCheckedOf(got.status) as unknown as Prisma.InputJsonValue;
                    await this.prisma.pageAudit.upsert({ where, create: { workspaceId, target: entryId, entryId, task: PAGE, url: page.path, contentHash: "", live: mark }, update: { contentHash: "", live: mark } });
                    if (!pre) await this.markStale(workspaceId);
                }
                return { skipped: false, notChecked: true as const, status: got.status, findings: [] as Finding[] };
            }
            // A page that used to load now 404s through the fetch prefix: before
            // believing it, make sure the prefix itself still works.
            if (rate.prefix && got.status === 404 && stored?.status === 200 && !(await this.seo.prefixAccepted(site, rate))) throw new PrefixRejected();
            // 304: unchanged since the stored copy, so its facts stand.
            live = got.status === 304 && stored?.status === 200 ? stored : got;
            fetchedAt = pre?.at ?? new Date();
        }
        // Entry fields only matter as a fallback, so only look up parents then.
        const o = await this.evaluate(workspaceId, page, { site, altFor, at: pre?.at }, existing, live, fetchedAt);
        if (o.same) {
            // Nothing changed: keep the findings, record that it was checked (and fetched) now.
            await this.prisma.pageAudit.update({ where: { id: existing!.id }, data: { lastCheckedAt: pre?.at ?? new Date(), live: o.liveJson, ...o.stamp } });
            return { skipped: true, fetched: !!fetchedAt, findings: (existing!.l1Findings ?? []) as unknown as Finding[] };
        }
        if (existing) await this.prisma.pageAudit.update({ where: { id: existing.id }, data: o.data });
        else await this.prisma.pageAudit.upsert({ where, create: { workspaceId, target: entryId, entryId, task: PAGE, ...o.data }, update: o.data });
        // A run rebuilds the issue set once at its end; a lone re-audit marks it stale.
        if (!pre) await this.markStale(workspaceId);
        return { skipped: false, fetched: !!fetchedAt, findings: o.findings, severity: o.data.severity, escalated: o.data.escalated };
    }

    /** What one page's checks say, and whether that matches its stored row. Pure but for
     *  the parent lookup; the caller does the writing (one row, or a batch). */
    private async evaluate(workspaceId: string, page: SitePage, c: { site: string | null; altFor: AltLookup; at?: Date }, existing: Ledger | null, live: LiveFacts | null, fetchedAt?: Date) {
        // Entry fields only matter as a fallback, so only look up parents then.
        const parents = live?.status === 200 ? {} : await this.parentContext(workspaceId, page.data);
        const input = entryToPageInput({ id: page.id, slug: page.slug, title: page.title, data: page.data }, { path: page.path, altFor: c.altFor, hasSite: !!c.site, siteHost: c.site, live, ...parents });
        const hash = withRules(contentHash(input));
        const liveJson = live ? (live as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
        // An inferred row has not been fetched, whatever was fetched before the template changed.
        const stamp: { fetchedAt?: Date | null } = fetchedAt ? { fetchedAt } : live?.inferred ? { fetchedAt: null } : {};
        if (existing && existing.contentHash === hash) return { same: true as const, liveJson, stamp };
        const findings = auditPage(input);
        const data = {
            contentHash: hash,
            url: page.path,
            live: liveJson,
            l1Findings: findings as unknown as Prisma.InputJsonValue,
            severity: findings.reduce((m, f) => Math.max(m, f.severity), 0),
            escalated: escalationTasks(findings).length > 0,
            lastCheckedAt: c.at ?? new Date(),
            ...stamp,
        };
        return { same: false as const, data, findings };
    }

    /** Re-check many pages from facts already in hand (no request), writing in batches:
     *  unchanged rows in one update, new rows in one insert, changed rows in transactions.
     *  `skip` rows are known unchanged and are not evaluated at all. Yields every
     *  YIELD_EVERY pages. `each` hears the outcome of every page. */
    private async auditMany(
        workspaceId: string,
        items: { page: SitePage; live: LiveFacts | null; row: Ledger | null; skip?: boolean }[],
        c: { site: string | null; altFor: AltLookup; at?: Date },
        each: (r: { skipped: boolean; escalated?: boolean } | null) => void,
    ) {
        const touch: string[] = []; // unchanged, nothing else to record
        const rewrite: { id: string; data: Prisma.PageAuditUpdateInput }[] = []; // unchanged, but the page facts moved
        const fresh: Prisma.PageAuditCreateManyInput[] = [];
        const changed: { id: string; data: Prisma.PageAuditUpdateInput }[] = [];
        let n = 0;
        for (const it of items) {
            if (++n % YIELD_EVERY === 0) await tick();
            try {
                if (it.skip && it.row) { touch.push(it.row.id); each({ skipped: true }); continue; }
                const o = await this.evaluate(workspaceId, it.page, c, it.row, it.live);
                if (o.same) {
                    if (!Object.keys(o.stamp).length && JSON.stringify(o.liveJson) === JSON.stringify(it.row!.live ?? Prisma.DbNull)) touch.push(it.row!.id);
                    else rewrite.push({ id: it.row!.id, data: { lastCheckedAt: c.at ?? new Date(), live: o.liveJson, ...o.stamp } });
                    each({ skipped: true });
                } else {
                    if (it.row) changed.push({ id: it.row.id, data: o.data });
                    else fresh.push({ workspaceId, target: it.page.id, entryId: it.page.id, task: PAGE, ...o.data } as Prisma.PageAuditCreateManyInput);
                    each({ skipped: false, escalated: o.data.escalated });
                }
            } catch {
                each(null);
            }
        }
        const now = c.at ?? new Date();
        for (let i = 0; i < touch.length; i += BULK_IDS) await this.prisma.pageAudit.updateMany({ where: { workspaceId, task: PAGE, id: { in: touch.slice(i, i + BULK_IDS) } }, data: { lastCheckedAt: now } });
        for (let i = 0; i < fresh.length; i += TX_ROWS) await this.prisma.pageAudit.createMany({ data: fresh.slice(i, i + TX_ROWS), skipDuplicates: true });
        for (const list of [rewrite, changed]) {
            for (let i = 0; i < list.length; i += TX_ROWS) {
                // updateMany, not update: a row deleted mid-run is skipped, not a P2025 that rolls the chunk back.
                await this.prisma.$transaction(list.slice(i, i + TX_ROWS).map((r) => this.prisma.pageAudit.updateMany({ where: { id: r.id }, data: r.data as Prisma.PageAuditUpdateManyMutationInput })));
                await tick();
            }
        }
    }

    /** What a run would do, without doing it: which pages it fetches, which it
     *  re-checks from stored facts, and which it fills in from a sample. */
    private async planFor(workspaceId: string, mode: RunMode) {
        // Rows are stamped with the moment the pages were read: an edit made during the run still reads as newer.
        const at = new Date();
        const [published, site, impressions] = await Promise.all([
            this.sitePages.pages(workspaceId),
            this.sitePages.siteUrl(workspaceId),
            this.seo.impressionsByPath(workspaceId).catch(() => new Map<string, number>()),
        ]);
        const pages = published.map(annotate);
        const total = published.total ?? published.length;
        // On a capped site only the selected pages' rows are read, never the whole ledger.
        const rows = await this.ledger(workspaceId, published.total ? published.map((p) => p.id) : undefined);
        const rowById = new Map<string, PlanRow & { live: (LiveFacts & Partial<NotChecked>) | null; row: Ledger }>(
            rows.map((r) => {
                const live = (r.live ?? null) as (LiveFacts & Partial<NotChecked>) | null;
                return [r.target, { fetchedAt: r.fetchedAt, lastCheckedAt: r.lastCheckedAt, noindex: !!live?.noindex, notChecked: !!live?.notChecked, inferred: !!live?.inferred, live, row: r as Ledger }];
            }),
        );
        // The site's own change signal. One or a few requests, only when there is something to compare with.
        const lastmod = site && mode === "changed" && rows.some((r) => r.fetchedAt) ? await this.seo.sitemapLastmod(site, await this.sitePages.crawlRate(workspaceId)).catch(() => new Map<string, Date>()) : undefined;
        const actions = planRun(pages, rowById, { mode, lastmod, hasSite: !!site, impressions });
        return { pages, total, site, rowById, actions, impressions, at };
    }

    private async ledger(workspaceId: string, targets?: string[]) {
        const read = (only?: string[]) => this.prisma.pageAudit.findMany({ where: { workspaceId, task: PAGE, ...(only ? { target: { in: only } } : {}) }, select: { id: true, target: true, fetchedAt: true, lastCheckedAt: true, contentHash: true, live: true } });
        if (!targets) return read();
        const out: Awaited<ReturnType<typeof read>> = [];
        for (let i = 0; i < targets.length; i += 2000) {
            out.push(...(await read(targets.slice(i, i + 2000))));
            await tick();
        }
        return out;
    }

    /** Drop the rows of entries that are no longer published pages. For a capped site, where the run's
     *  page list is not all of them, so "not in the list" would delete rows that still count. */
    private async pruneLedger(workspaceId: string) {
        const typeIds = (await this.sitePages.pageTypes(workspaceId)).map((t) => t.id);
        for (let after = ""; ; ) {
            const ids = (await this.prisma.pageAudit.findMany({ where: { workspaceId, task: PAGE, ...(after ? { target: { gt: after } } : {}) }, select: { target: true }, orderBy: { target: "asc" }, take: 2000 })).map((r) => r.target);
            if (!ids.length) return;
            const live = new Set((await this.prisma.contentEntry.findMany({ where: { workspaceId, id: { in: ids }, status: "PUBLISHED", contentTypeId: { in: typeIds } }, select: { id: true } })).map((e) => e.id));
            const gone = ids.filter((id) => !live.has(id));
            if (gone.length) await this.prisma.pageAudit.deleteMany({ where: { workspaceId, task: PAGE, target: { in: gone } } });
            if (ids.length < 2000) return;
            after = ids[ids.length - 1];
            await tick();
        }
    }

    /** Before a run: how many pages it will fetch and roughly how long that takes
     *  at the current rate (it speeds up if the site allows, slows if it objects). */
    plan(workspaceId: string, mode: RunMode = "changed") {
        return oneAtATime(() => this.estimate(workspaceId, mode));
    }

    private async estimate(workspaceId: string, mode: RunMode) {
        const { pages, total, site, actions } = await this.planFor(workspaceId, mode);
        const count = (a: Action) => [...actions.values()].filter((x) => x === a).length;
        const rate = await this.sitePages.crawlRate(workspaceId);
        const rps = site ? this.seo.currentRate(site, rate) : rate.start;
        const toFetch = Math.min(count("fetch"), mode === "sweep" ? Infinity : RUN_BUDGET);
        // A disagreeing sample fetches more (3 rounds of SAMPLE_SIZE per sampled type at most), never past the run budget.
        const sampledTypes = new Set(pages.filter((p) => actions.get(p.id) === "infer").map((p) => p.typeId)).size;
        const worstCase = Math.min(RUN_BUDGET, toFetch + sampledTypes * ESCALATE_ROUNDS * SAMPLE_SIZE);
        const every = pages.length;
        return {
            mode, total: pages.length, ...(total > pages.length ? { siteTotal: total } : {}), toFetch, reuse: count("reuse"), sampled: count("infer"), rps, maxRps: rate.max, live: !!site,
            estimatedSeconds: estimateSeconds(toFetch, rps),
            /** Most requests this run can make, and how long that takes, if samples disagree. */
            worstCaseRequests: worstCase, worstCaseSeconds: estimateSeconds(worstCase, rps), budget: RUN_BUDGET,
            /** "Re-check every page" also queues a background sweep of every URL at the same rate. */
            sweep: mode === "full" && site ? { requests: every, estimatedSeconds: estimateSeconds(every, rps) } : null,
        };
    }

    /**
     * Audit the workspace's pages (the "Run audit" job).
     *
     * `changed` (the default) fetches only pages whose inputs changed since their
     * last fetch: the entry, an entry it references, its content type or a
     * component it uses, or a newer sitemap lastmod. Every other page is re-checked
     * from its stored page facts with no request. `full` fetches every page.
     * `sample` (a site deploy) treats every page as changed.
     *
     * A page type with more than 200 pages to fetch is checked by a rotating sample
     * of 50. If the sample agrees on the template (JSON-LD types, canonical, robots),
     * the other pages are filled in from it and labelled as inferred; if it does
     * not, every page of that type is fetched.
     *
     * Pages are fetched in order of what can rank: indexable pages by search
     * impressions, then other indexable pages, then noindexed pages. Requests go
     * through the adaptive rate gate; pages the site refuses with 429/5xx get no
     * findings, are retried once the site allows, and any still refused are left
     * for the next run. The run can be paused or cancelled between pages.
     */
    async auditWorkspace(workspaceId: string, onProgress?: Progress, mode: RunMode = "changed") {
        // One run per workspace at a time: two would write each other's progress and stop flags.
        if (this.running.has(workspaceId)) throw new ConflictException("An audit is already running for this workspace.");
        this.running.add(workspaceId);
        try {
            return await this.auditLocked(workspaceId, onProgress, mode);
        } finally {
            this.running.delete(workspaceId);
        }
    }
    private readonly running = new Set<string>();

    private async auditLocked(workspaceId: string, onProgress: Progress | undefined, mode: RunMode) {
        const { pages, total: siteTotal, site, rowById, actions, impressions, at } = await this.planFor(workspaceId, mode);
        const [media, baseRate] = await Promise.all([this.altRows(workspaceId), this.sitePages.crawlRate(workspaceId)]);
        const altFor = altLookupFrom(media);
        // A wait at the rate gate (the site asked us to slow down) gives up within a
        // second when the run is cancelled. One keep-alive connection per host for the run.
        const session = new FetchSession();
        // `requests` counts every live request of the run, redirect hops and extra files included.
        const rate: Rate = { ...baseRate, session, requests: { n: 0, max: mode === "sweep" ? Infinity : RUN_BUDGET }, stop: async () => (await this.cache.get<string>(this.ctlKey(workspaceId))) === "cancel" };
        try {
            return await this.runAudit(workspaceId, mode, onProgress, { pages, total: siteTotal, site, rowById, actions, impressions, at, media, altFor, rate });
        } finally {
            session.close();
            // Whatever way the run ended, it leaves no "in progress" or pause/cancel flag behind.
            await this.cache.del(this.runKey(workspaceId)).catch(() => undefined);
            await this.cache.del(this.ctlKey(workspaceId)).catch(() => undefined);
        }
    }

    private async runAudit(
        workspaceId: string,
        mode: RunMode,
        onProgress: Progress | undefined,
        { pages, total: siteTotal, site, rowById, actions, impressions, at, media, altFor, rate }: Awaited<ReturnType<SeoAuditService["planFor"]>> & { media: { url: string; alt: string | null }[]; altFor: AltLookup; rate: Rate },
    ) {
        if (siteTotal > pages.length) await this.pruneLedger(workspaceId);
        else await this.prisma.pageAudit.deleteMany({ where: { workspaceId, task: PAGE, target: { notIn: pages.map((p) => p.id) } } });
        const of = (a: Action) => pages.filter((p) => actions.get(p.id) === a);
        let toFetch = fetchOrder(of("fetch"), rowById, impressions);
        const toInfer = of("infer");

        const startedAt = at.toISOString();
        let total = toFetch.length;
        let done = 0;
        let lastSaved = -1;
        const saveRun = async (force = false) => {
            // Visible to every request (and instance): "Audit in progress, N of M".
            if (!force && done - lastSaved < 5 && done !== total) return;
            lastSaved = done;
            const paused = (await this.cache.get<string>(this.ctlKey(workspaceId))) === "pause";
            const waitingUntil = site ? this.seo.pausedUntil(site, rate)?.toISOString() ?? null : null;
            await this.cache.set(this.runKey(workspaceId), { done, total, startedAt, mode, paused, waitingUntil } satisfies RunState, 2 * 3600);
        };
        await this.cache.del(this.ctlKey(workspaceId));
        // With a fetch prefix, make sure the site still accepts it before asking
        // for a thousand pages through it.
        if (site && rate.prefix && toFetch.length && !(await this.seo.prefixAccepted(site, rate))) throw new PrefixRejected();
        await saveRun(true);

        const c = { changed: 0, unchanged: 0, escalated: 0, failed: 0, fetched: 0, reused: 0, inferred: 0 };
        const tally = (r: { skipped?: boolean; escalated?: boolean } | null) => {
            if (!r) c.failed++;
            else if (r.skipped) c.unchanged++;
            else {
                c.changed++;
                if ("escalated" in r && r.escalated) c.escalated++;
            }
        };

        // What the checks read besides the page: the site URL and the asset library's alt
        // text. When neither moved since the last run, a page that did not change needs
        // no recompute at all.
        const altDigest = this.altDigest(site, media);
        const unchangedInputs = (await this.cache.get<string>(this.altKey(workspaceId))) === altDigest;
        const skippable = (page: SitePage) => {
            const row = rowById.get(page.id)?.row;
            return !!row && unchangedInputs && row.contentHash.startsWith(`${RULES_VERSION}:`) && !!row.lastCheckedAt && row.lastCheckedAt >= page.changedAt;
        };

        // 1. Pages with nothing new to fetch: re-run the checks on stored facts. No
        //    requests, so these are current within seconds.
        await this.auditMany(workspaceId, of("reuse").map((page) => ({ page, live: site ? rowById.get(page.id)?.live ?? null : null, row: rowById.get(page.id)?.row ?? null, skip: skippable(page) })), { site, altFor, at }, (r) => { tally(r); c.reused++; });

        // 2. Fetch, most important pages first, retrying what the site refused.
        let cancelled = false;
        let rejected = false;
        // The most live requests one run makes; only the sweep is unlimited.
        const budget = rate.requests!.max;
        const counter = rate.requests!;
        let budgetHit = false;
        const fetchAll = async (list: SitePage[]) => {
            let queue = list;
            for (let round = 0; queue.length && round <= RETRY_ROUNDS && !cancelled; round++) {
                const refused: SitePage[] = [];
                // The gate sets the pace; a few in flight lets a fast site be used.
                await mapLimit(queue, 2, async (page) => {
                    if (cancelled || (cancelled = await this.stopRequested(workspaceId))) return;
                    // The run budget: past it the page waits for the next run or the sweep.
                    if (counter.n >= budget) { budgetHit = true; return; }
                    counter.n++;
                    const r = await this.auditEntry(workspaceId, page.id, { page, site, altFor, rate, at, existing: rowById.get(page.id)?.row ?? null }).catch((e) => {
                        // Cancelled while waiting for the site, or the fetch prefix stopped
                        // working: stop the run. Neither says anything about this page.
                        if (e instanceof Stopped || e instanceof PrefixRejected) cancelled = true;
                        if (e instanceof PrefixRejected) rejected = true;
                        return e instanceof Stopped || e instanceof PrefixRejected ? undefined : null;
                    });
                    if (r === undefined) return;
                    if (r && "budgetSpent" in r) { budgetHit = true; return; }
                    if (r && "notChecked" in r && r.notChecked) {
                        // Refused by the site's rate limit: retried, never a failed page.
                        refused.push(page);
                        const until = site ? this.seo.pausedUntil(site, rate) : null;
                        await saveRun(true);
                        await onProgress?.({ done, total, notChecked: refused.length, failed: c.failed, waitingSeconds: until ? Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)) : undefined });
                        return;
                    }
                    tally(r);
                    if (r) c.fetched++;
                    done++;
                    await saveRun();
                    await onProgress?.({ done, total, notChecked: refused.length, failed: c.failed });
                });
                queue = refused;
            }
            return cancelled ? 0 : queue.length;
        };
        let notChecked = await fetchAll(toFetch);

        // 3. Sampled types: fill the rest in from the sample when it agrees. When it
        //    does not, split the type by what the CMS knows, fetch more in the parts that
        //    disagree (3 rounds at most, inside the run budget); what is still unresolved
        //    is "mixed" and its unverified pages wait for the sweep.
        const escalatedTypes: string[] = [];
        const mixedTypes: string[] = [];
        let unverified = 0;
        const typeName = new Map((await this.sitePages.pageTypes(workspaceId)).map((t) => [t.id, t.name]));
        const byType = new Map<string, (SitePage & Cand)[]>();
        for (const p of toInfer) pushTo(byType, p.typeId, p);
        const entryMeta = (p: SitePage) => ({ entryTitle: resolveTokens(str(p.data.metaTitle) || p.title, p.data), entryDescription: str(p.data.metaDescription) || str(p.data.summary) });
        for (const [typeId, rest] of byType) {
            if (cancelled) break;
            const sample = toFetch.filter((p) => p.typeId === typeId);
            const members: (SitePage & Cand)[] = [...sample, ...rest];
            const fetched = new Map<string, Sampled>();
            // What this run fetched of the given pages, as the type's evidence.
            const collect = async (list: (SitePage & Cand)[]) => {
                const byId = new Map(list.map((p) => [p.id, p]));
                const got = await this.prisma.pageAudit.findMany({ where: { workspaceId, task: PAGE, target: { in: [...byId.keys()] } }, select: { target: true, live: true, fetchedAt: true } });
                for (const r of got) if (r.fetchedAt && r.fetchedAt.toISOString() >= startedAt) fetched.set(r.target, { live: r.live as unknown as LiveFacts, ...entryMeta(byId.get(r.target)!) });
            };
            await collect(sample);
            let more = 0;
            const verdict = await verifyType({
                members, fetched, rows: rowById, impressions,
                fetchMore: async (list) => {
                    const before = counter.n;
                    total += list.length;
                    notChecked += await fetchAll(fetchOrder(list, rowById, impressions));
                    await collect(list);
                    more += counter.n - before;
                    return counter.n - before;
                },
            });
            if (more) escalatedTypes.push(typeId);
            for (const g of verdict.agreed) {
                const left = g.members.filter((p) => !fetched.has(p.id) && actions.get(p.id) === "infer");
                await this.auditMany(workspaceId, left.map((page) => ({ page, live: inferLive(g.template, { ...entryMeta(page), url: absoluteUrl(site!, page.path) }, { size: g.sample, total: g.members.length }), row: rowById.get(page.id)?.row ?? null })), { site, altFor, at }, (r) => { tally(r); c.inferred++; });
            }
            if (verdict.mixed.length) { mixedTypes.push(typeName.get(typeId) ?? "Pages"); unverified += verdict.mixed.length; }
        }

        await onProgress?.({ done, total, notChecked, failed: c.failed });
        // Only a run that looked at everything vouches for the inputs it skipped on.
        if (!cancelled && !budgetHit && notChecked === 0) await this.cache.set(this.altKey(workspaceId), altDigest, 30 * 24 * 3600);
        await this.cache.del(this.runKey(workspaceId));
        await this.cache.del(this.ctlKey(workspaceId));
        // One build of the issue set for the whole run, in the job and off the request path. A build
        // already running started before this run's writes, so it is not served as fresh.
        await this.rebuild(workspaceId);
        toFetch = [];
        if (rejected) throw new PrefixRejected();
        return { ...(siteTotal > pages.length ? { siteTotal } : {}), scanned: pages.length, checked: c.changed + c.unchanged, ...c, notChecked, cancelled, escalatedTypes, mixedTypes, unverified, requests: counter.n, budgetHit, mode, live: !!site, rps: site ? this.seo.currentRate(site, rate) : null };
    }

    /** The site says these URLs changed (or that it was deployed): mark the pages
     *  so the next run fetches them. Returns how many pages matched. */
    async markChanged(workspaceId: string, urls: string[]): Promise<number> {
        const paths = toPaths(urls);
        if (!paths.length) return 0;
        // An inferred row has no fetch time to clear, so its check time goes back to the epoch too.
        const r = await this.prisma.pageAudit.updateMany({ where: { workspaceId, task: PAGE, url: { in: [...paths, ...paths.map((p) => `${p}/`)] } }, data: { fetchedAt: null, lastCheckedAt: new Date(0) } });
        await this.markStale(workspaceId);
        return r.count;
    }

    /** A deploy arrived while a run could not start: every page counts as changed for the next run. */
    async markAllChanged(workspaceId: string): Promise<number> {
        const r = await this.prisma.pageAudit.updateMany({ where: { workspaceId, task: PAGE }, data: { fetchedAt: null, lastCheckedAt: new Date(0) } });
        await this.markStale(workspaceId);
        return r.count;
    }

    /** Rolling background check: re-fetch the stalest pages, a few per tick, so every
     *  page is re-verified within the workspace's window with no one pressing a
     *  button. Pages never fetched (inferred from a sample) go first. */
    async recheckStalest(workspaceId: string, budget: number): Promise<number> {
        const site = await this.sitePages.siteUrl(workspaceId);
        if (!site || (await this.runState(workspaceId))) return 0;
        const cutoff = new Date(Date.now() - (await this.sitePages.recheckDays(workspaceId)) * 86_400_000);
        const rows = await this.prisma.pageAudit.findMany({
            where: { workspaceId, task: PAGE, OR: [{ fetchedAt: null }, { fetchedAt: { lt: cutoff } }] },
            orderBy: { fetchedAt: { sort: "asc", nulls: "first" } },
            select: { target: true },
            take: budget,
        });
        if (!rows.length) return 0;
        const [pages, altFor, rate] = await Promise.all([this.sitePages.pages(workspaceId, rows.map((r) => r.target)), this.altLookup(workspaceId), this.sitePages.crawlRate(workspaceId)]);
        let n = 0;
        for (const page of pages) {
            const r = await this.auditEntry(workspaceId, page.id, { page, site, altFor, rate }).catch(() => null);
            if (r && !("notChecked" in r && r.notChecked)) n++;
        }
        if (n) await this.markStale(workspaceId);
        return n;
    }

    /** Rows written by an older rule set that already hold fetched page facts: run
     *  the current checks on those facts, no request. Keeps the Optimizer populated
     *  after an upgrade instead of empty until someone runs an audit. */
    async refreshOldRules(batch = 200): Promise<number> {
        const rows = await this.prisma.pageAudit.findMany({ where: { task: PAGE, fetchedAt: { not: null }, NOT: this.currentRows }, select: { workspaceId: true, target: true, live: true }, take: batch });
        const byWs = new Map<string, typeof rows>();
        for (const r of rows) byWs.set(r.workspaceId, [...(byWs.get(r.workspaceId) ?? []), r]);
        for (const [ws, list] of byWs) {
            const [pages, site, altFor] = await Promise.all([this.sitePages.pages(ws, list.map((r) => r.target)), this.sitePages.siteUrl(ws), this.altLookup(ws)]);
            const liveById = new Map(list.map((r) => [r.target, r.live as unknown as LiveFacts]));
            const found = new Set(pages.map((p) => p.id));
            for (const page of pages) await this.auditEntry(ws, page.id, { page, site, altFor, live: site ? liveById.get(page.id) ?? null : null }).catch(() => null);
            // Entries that are no longer pages have nothing to refresh.
            await this.prisma.pageAudit.deleteMany({ where: { workspaceId: ws, task: PAGE, target: { in: list.map((r) => r.target).filter((id) => !found.has(id)) } } });
            await this.markStale(ws);
        }
        return rows.length;
    }

    /** Rendered findings per page for the UI (codes -> readable): every audited
     *  page, in a stable order (worst first, then by id). Callers that show a list
     *  page through it; counts are always taken over the whole set. */
    /** `only`: just these pages' rows, for a capped site whose whole ledger does not fit in memory. */
    async list(workspaceId: string, page?: { limit: number; offset: number }, only?: string[]) {
        const read = (target?: string[]) =>
            this.prisma.pageAudit.findMany({
                where: { workspaceId, task: PAGE, ...this.currentRows, ...(target ? { target: { in: target } } : {}) },
                orderBy: [{ severity: "desc" }, { target: "asc" }],
                ...(page ? { take: page.limit, skip: page.offset } : {}),
            });
        let rows: Awaited<ReturnType<typeof read>> = [];
        if (!only) rows = await read();
        else {
            for (let i = 0; i < only.length; i += 2000) {
                rows.push(...(await read(only.slice(i, i + 2000))));
                await tick();
            }
            rows = rows.sort((a, b) => b.severity - a.severity || (a.target < b.target ? -1 : 1));
        }
        const titles = new Map<string, string>();
        const ids = rows.map((r) => r.entryId).filter((x): x is string => !!x);
        if (ids.length) {
            const entries = await this.prisma.contentEntry.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } });
            for (const e of entries) titles.set(e.id, e.title ?? "Untitled");
        }
        const out = [];
        for (const r of rows) {
            if (out.length % YIELD_EVERY === YIELD_EVERY - 1) await tick();
            const findings = (r.l1Findings as unknown as Finding[]) ?? [];
            const rendered = findings.map(renderFinding).filter((x): x is RenderedFinding => !!x);
            out.push({
                entryId: r.entryId,
                // The page's real site path, stored by the audit (entryPath).
                url: r.url,
                title: r.entryId ? (titles.get(r.entryId) ?? null) : r.url,
                severity: r.severity,
                escalated: r.escalated,
                lastCheckedAt: r.lastCheckedAt,
                live: (r.live ?? null) as LiveFacts | null,
                notChecked: !!(r.live as NotChecked | null)?.notChecked,
                // When the live page was last requested, and whether its facts were
                // filled in from a sample of its type instead.
                fetchedAt: r.fetchedAt,
                inferred: ((r.live ?? null) as LiveFacts | null)?.inferred ?? null,
                findings: rendered,
            });
        }
        return out;
    }

    /** The unified, grouped issue set the AI Optimizer (and Dashboard) render, read
     *  from a snapshot built once per audit run (and after a change) in the background:
     *  a request never builds it. Page-scope findings come from the L1 ledger; site-scope
     *  findings (AI readiness, FAQ/Org schema, cannibalization, internal links, Core Web
     *  Vitals, Search Console) are composed by the build from the deterministic services.
     *  With no snapshot yet it answers `building: true` and starts the one build; a stale
     *  snapshot is served as it is, flagged `stale`, while its replacement builds. The
     *  live run state is laid over it on every read. */
    async issues(workspaceId: string) {
        // For code that reads the groups (jobs, tests): the text is parsed here. The request path uses issuesText and never parses.
        const text = await this.issuesText(workspaceId);
        return JSON.parse(text) as Awaited<ReturnType<SeoAuditService["buildIssueSet"]>> & { building?: boolean; stale?: boolean; run?: RunState | null };
    }

    /** What `GET /seo/scan/issues` answers, as JSON text: the snapshot's text as it is, with the live run state,
     *  `stale` and `building` laid in front. The snapshot is held in memory per workspace (set by the build) and
     *  only read as text from the cache after a restart, so a request parses and stringifies nothing big. */
    async issuesText(workspaceId: string): Promise<string> {
        const run = await this.runState(workspaceId);
        const snap = await this.snapshot(workspaceId);
        if (!snap) {
            void this.ensureBuild(workspaceId);
            return JSON.stringify({ run, building: true, ...buildIssues([], [], null) });
        }
        // Older than SNAPSHOT_MAX_AGE counts as stale too: connecting GA4, PageSpeed results and the like show up within minutes.
        const stale = ((await this.cache.get<number>(this.staleKey(workspaceId))) ?? 0) >= snap.builtAt || Date.now() - snap.builtAt > SNAPSHOT_MAX_AGE_MS;
        if (stale) void this.ensureBuild(workspaceId);
        // The stored text is one object; the overlay goes in front of its keys.
        return `{"run":${JSON.stringify(run)}${stale ? ',"stale":true' : ""},${snap.json.slice(1)}`;
    }

    /** The snapshot: from memory when it is the one the cache says is current, else its text from the cache. */
    private async snapshot(workspaceId: string): Promise<Snapshot | null> {
        const at = await this.cache.get<number>(this.snapAtKey(workspaceId));
        if (at == null) return null;
        const held = this.memo.get(workspaceId);
        if (held?.builtAt === at) return held;
        const json = await this.cache.getRaw(this.snapKey(workspaceId));
        if (json == null) return null;
        return this.hold(workspaceId, { builtAt: at, json });
    }
    private hold(workspaceId: string, snap: Snapshot): Snapshot {
        this.memo.delete(workspaceId);
        this.memo.set(workspaceId, snap);
        // The 13 MB of a big site is kept for a few workspaces only.
        if (this.memo.size > 4) this.memo.delete(this.memo.keys().next().value!);
        return snap;
    }

    /** Like issues(), but waits for a snapshot to exist (jobs that act on the issue set). */
    async issuesReady(workspaceId: string) {
        for (let i = 0; i < 3; i++) {
            const r = await this.issues(workspaceId);
            if (!r.building) return r;
            await (this.builds.get(workspaceId) ?? tick());
        }
        throw new Error("The issue set could not be built.");
    }

    /** Mark stale, let a build already in flight finish, then build once more. */
    async rebuild(workspaceId: string) {
        await this.markStale(workspaceId);
        await this.builds.get(workspaceId);
        await this.ensureBuild(workspaceId);
    }

    /** A change that invalidates the issue set (an ignore, an applied fix, a re-audited page). */
    async markStale(workspaceId: string) {
        await this.cache.set(this.staleKey(workspaceId), Date.now(), SNAPSHOT_TTL);
    }

    private readonly builds = new Map<string, Promise<void>>();
    /** Build and store the snapshot, once: while a build for the workspace is running every
     *  caller gets that same promise. Within this process; ponytail: one API instance, a
     *  Redis lock would make it cross-instance. */
    ensureBuild(workspaceId: string): Promise<void> {
        const running = this.builds.get(workspaceId);
        if (running) return running;
        const p = (async () => {
            await tick();
            // A change while it builds leaves it stale. Never at or before a mark already made, so a mark in the
            // same millisecond as this start cannot read as newer than the build that already covers it.
            const builtAt = Math.max(Date.now(), ((await this.cache.get<number>(this.staleKey(workspaceId))) ?? 0) + 1);
            const result = await this.buildIssueSet(workspaceId);
            // Stringified in slices: at 20,000 pages the snapshot is 13 MB, a 100 ms block for JSON.stringify.
            const json = await stringifyChunked(result);
            await this.cache.setRaw(this.snapKey(workspaceId), json, SNAPSHOT_TTL);
            await this.cache.set(this.snapAtKey(workspaceId), builtAt, SNAPSHOT_TTL);
            this.hold(workspaceId, { builtAt, json });
        })()
            .catch((e: unknown) => this.logger.warn(`Issue set build failed for ${workspaceId}: ${e instanceof Error ? e.message : String(e)}`))
            .finally(() => this.builds.delete(workspaceId));
        this.builds.set(workspaceId, p);
        return p;
    }

    private async buildIssueSet(workspaceId: string) {
        const heavy = openHeavy();
        try {
            return await this.composeIssueSet(workspaceId, heavy);
        } finally {
            heavy.close();
        }
    }

    private async composeIssueSet(workspaceId: string, heavy: Heavy) {
        // Gathered before taking a turn: the link finder in it takes its own.
        const inputs = await this.issueInputs(workspaceId);
        return oneAtATime(() => this.issueSetFrom(workspaceId, heavy, inputs));
    }

    private async issueInputs(workspaceId: string) {
        const [score, crawl, vitals, cannib, links, summary, ws] = await Promise.all([
            this.seo.score(workspaceId).catch(() => ({ score: null as number | null })),
            this.seo.crawl(workspaceId).catch(() => ({ hasData: false }) as Awaited<ReturnType<SeoService["crawl"]>>),
            this.seo.vitals(workspaceId).catch(() => ({ hasData: false }) as Awaited<ReturnType<SeoService["vitals"]>>),
            this.seo.cannibalization(workspaceId).catch(() => ({ hasData: false }) as Awaited<ReturnType<SeoService["cannibalization"]>>),
            this.license.has("link_assist").then((on) => this.seo.internalLinks(workspaceId, on)).catch(() => ({ opportunities: [], orphans: [], unchecked: 0, pages: 0, total: 0, hidden: [], siteUrl: null, scannedAt: "" }) as Awaited<ReturnType<SeoService["internalLinks"]>>),
            this.seo.summary(workspaceId).catch(() => ({ hasData: false }) as Awaited<ReturnType<SeoService["summary"]>>),
            this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { jsonLdOrg: true, ignoredFindings: true } }),
        ]);
        return { score, crawl, vitals, cannib, links, summary, ws };
    }

    private async issueSetFrom(workspaceId: string, heavy: Heavy, { score, crawl, vitals, cannib, links, summary, ws }: Awaited<ReturnType<SeoAuditService["issueInputs"]>>) {
        const slice = slicer();
        // --- published pages, at their real paths, and what marks a page as one that
        // should be found in search (sitemap, navigation, search impressions) ---
        const published = await this.sitePages.pages(workspaceId);
        // The rows come after the pages: a capped site reads only those pages' rows.
        const rows = await this.list(workspaceId, undefined, published.total ? published.map((p) => p.id) : undefined);
        const pageById = new Map(published.map((p) => [p.id, p]));
        const siteUrl = await this.sitePages.siteUrl(workspaceId);
        const impressions = await this.seo.impressionsByPath(workspaceId).catch(() => new Map<string, number>());
        const signals = { sitemap: new Set<string>(crawl.sitemapPaths ?? []), nav: new Set<string>(crawl.navPaths ?? []), impressions };

        // The snapshot covers every row; the run state in progress is laid over it on read.
        const fresh = rows;

        // Findings the user permanently dismissed: "CODE" (whole issue) or "CODE:entryId" (one page).
        const ignored = new Set(ws?.ignoredFindings ?? []);
        // Pages the site tells search engines to skip. A noindexed page cannot rank,
        // so it is left out of the ranking checks (title, description, readability,
        // schema, cannibalization, duplicates) and counted separately. Its noindex is
        // only raised when the site contradicts it and the type does not intend it.
        const noindexed = new Set<string>();
        const pageRows: PageRow[] = [];
        for (const r of fresh) {
            await slice();
            let findings = r.notChecked ? [] : r.findings;
            if (r.entryId && findings.some((f) => f.code === "TECH_NOINDEX")) {
                noindexed.add(r.entryId);
                const intended = pageById.get(r.entryId)?.noindexIntended;
                findings = noindexFindings(findings, intended ? null : rankSignal(r.url, signals));
            }
            pageRows.push({
                entryId: r.entryId,
                url: r.url,
                title: r.title,
                notChecked: r.notChecked,
                inferred: !!r.inferred,
                fetchedAt: r.fetchedAt,
                // Internal linking is opportunity-driven and computed below. Drop ignored findings.
                // "No structured data" stays: it means the page has no JSON-LD at all.
                findings: findings.filter((f) => !ignored.has(f.code) && !ignored.has(`${f.code}:${r.entryId}`)),
            });
        }
        const indexable = published.filter((p) => !noindexed.has(p.id));
        const noindexedPaths = new Set(published.filter((p) => noindexed.has(p.id)).map((p) => p.path));

        const site: SiteFinding[] = [];
        const push = (s: SiteFinding | null) => {
            if (!s) return;
            if (ignored.has(s.finding.code)) return; // whole issue dismissed
            if (s.pages?.length) {
                s.pages = s.pages.filter((p) => !ignored.has(`${s.finding.code}:${p.id}`));
                if (s.pages.length === 0) return; // every affected page dismissed
                s.count = s.pages.length;
            }
            site.push(s);
        };

        // --- AI readiness (crawler files) ---
        if (crawl.hasData && crawl.files) {
            const f = crawl.files;
            if (!f.llmsTxt?.present) push(this.siteFinding("AIREADY_LLMS_MISSING"));
            if (!f.robots?.present) push(this.siteFinding("AIREADY_ROBOTS_MISSING"));
            else {
                if (f.robots.blocksAiBots) push(this.siteFinding("AIREADY_ROBOTS_BLOCKS_AI"));
                if (!f.robots.hasSitemapRef) push(this.siteFinding("AIREADY_SITEMAP_NOT_IN_ROBOTS"));
            }
            if (!f.sitemap?.present) push(this.siteFinding("AIREADY_SITEMAP_MISSING"));
        }

        // --- indexable pages (schema, cannibalization, duplicate detection): all of
        // them; not a 300-entry sample of every type ---
        const liveById = new Map(rows.map((r) => [r.entryId, r.live]));
        const entryMeta: { id: string; title: string; focusKeyword: string; url: string; text: string; metaTitle: string; metaDescription: string }[] = [];
        for (const e of indexable) {
            await slice();
            const d = e.data;
            const title = e.title;
            const fk = typeof d.focusKeyword === "string" ? d.focusKeyword.trim().toLowerCase() : "";
            const input = entryToPageInput({ id: e.id, slug: e.slug, data: d });
            const live = liveById.get(e.id);
            const ok = live?.status === 200;
            entryMeta.push({ id: e.id, title, focusKeyword: fk, url: e.path, text: input.bodyText ?? "", metaTitle: decodeEntities(ok ? live.title : input.metaTitle ?? ""), metaDescription: decodeEntities(ok ? live.description : input.metaDescription ?? "") });
        }

        // --- similarity clusters (the workspace's rules over these pages): location
        // variants by design. Their pages get one cluster finding below, and are never
        // a cannibalization pair of each other ---
        const clusters: AuditCluster[] = await this.similarity.forAudit(workspaceId, indexable, { score: (pages, bands) => heavy.call("score", { pages, bands }) }).catch((e: unknown) => {
            // Degrade to per-page duplicate checks, but leave a trace of why.
            this.logger.warn(`Similarity clusters unavailable for ${workspaceId}: ${e instanceof Error ? e.message : String(e)}`);
            return [];
        });
        const hubOf = (c: AuditCluster) => (c.hubId ? pageById.get(c.hubId) : undefined);
        const groupsOf = new Map<string, string[]>();
        const maskOf = new Map<string, string[]>();
        const inCluster = new Set<string>();
        const join = (id: string, g: string) => pushTo(groupsOf, id, g);
        for (const c of clusters) {
            for (const p of c.pages) { join(p.id, c.id); maskOf.set(p.id, p.maskTerms); inCluster.add(p.id); }
            const hub = hubOf(c);
            if (hub) join(hub.id, c.id);
        }
        const sameCluster = (ids: (string | null)[]) => ids.every((id) => id && groupsOf.has(id)) && groupsOf.get(ids[0]!)!.some((g) => ids.every((id) => groupsOf.get(id!)!.includes(g)));

        // --- schema opportunities by type (Article / FAQ / Organization / Service) ---
        // Per page, recommend the schema types it should have but is missing. Article
        // is expected only on article pages (the content type says so), and a page
        // with no JSON-LD at all is already reported as "No structured data".
        const orgEntity = ws?.jsonLdOrg;
        const hasGlobalOrg = !!orgEntity && typeof orgEntity === "object" && Object.keys(orgEntity as object).length > 0;
        const schemaTypesOf = (d: Record<string, unknown>): Set<string> => {
            const s = new Set<string>();
            if (typeof d.jsonLdType === "string") s.add(d.jsonLdType.toLowerCase());
            const raw = typeof d.jsonLd === "string" ? d.jsonLd : "";
            if (raw) {
                try {
                    const parsed = JSON.parse(raw) as unknown;
                    for (const b of Array.isArray(parsed) ? parsed : [parsed]) {
                        const bt = (b as { ["@type"]?: unknown })?.["@type"];
                        if (typeof bt === "string") s.add(bt.toLowerCase());
                        else if (Array.isArray(bt)) for (const x of bt) if (typeof x === "string") s.add(x.toLowerCase());
                    }
                } catch { /* ignore malformed JSON-LD */ }
            }
            return s;
        };
        // Only the number of question marks is read from a page body here, so count them once, not a lowercased copy of every body.
        const questionsById = new Map(entryMeta.map((e) => { let n = 0; for (let i = e.text.indexOf("?"); i >= 0 && n < 3; i = e.text.indexOf("?", i + 1)) n++; return [e.id, n] as const; }));
        const schemaPages: Record<"article" | "faq" | "org" | "service", IssuePage[]> = { article: [], faq: [], org: [], service: [] };
        for (const e of indexable) {
            await slice();
            const d = e.data;
            const slug = (e.slug ?? "").toLowerCase();
            const url = e.path;
            const title = e.title;
            // The frontend renders the JSON-LD on a headless site, so the live page
            // says which types exist. With a site URL but no readable page, don't guess.
            const live = liveById.get(e.id);
            if (siteUrl && live?.status !== 200) continue;
            const have = live?.status === 200 ? new Set(live.ldTypes.map((t) => t.toLowerCase())) : schemaTypesOf(d);
            const hay = `${slug} ${title.toLowerCase()}`;
            const isHome = url === "/" || slug === "home";
            const isOrgPage = isHome || /^(about|contact|team|company|careers)/.test(slug);
            const isArticle = expectsArticle({ pageType: e.pageType, jsonLd: e.typeJsonLd }) || hasArticle(have);
            const isService = !isArticle && /(service|pricing|solution|capabilit|what-we-do|offering|package)/.test(hay);
            const looksFaq = /\bfaq\b|frequently asked/.test(hay) || (questionsById.get(e.id) ?? 0) >= 3;
            if (isArticle && missingArticle(have))
                schemaPages.article.push({ id: e.id, url, title, schemaType: "Article", priority: /\/blog\//.test(url) ? "high" : "med" });
            if (looksFaq && !have.has("faqpage"))
                schemaPages.faq.push({ id: e.id, url, title, schemaType: "FAQ", priority: "med" });
            if (isOrgPage && !hasGlobalOrg && !have.has("organization"))
                schemaPages.org.push({ id: e.id, url, title, schemaType: "Organization", priority: isHome ? "high" : "med" });
            if (isService && !have.has("service"))
                schemaPages.service.push({ id: e.id, url, title, schemaType: "Service", priority: "med" });
        }
        if (schemaPages.article.length) push(this.siteFinding("SCHEMA_ARTICLE_MISSING", { count: schemaPages.article.length, pages: schemaPages.article }));
        if (schemaPages.faq.length) push(this.siteFinding("SCHEMA_FAQ_MISSING", { count: schemaPages.faq.length, pages: schemaPages.faq }));
        if (schemaPages.org.length) push(this.siteFinding("SCHEMA_ORG_MISSING", { count: schemaPages.org.length, pages: schemaPages.org }));
        if (schemaPages.service.length) push(this.siteFinding("SCHEMA_SERVICE_MISSING", { count: schemaPages.service.length, pages: schemaPages.service }));

        // --- the two heavy pure pieces (title clusters, duplicate bodies) run in a worker
        // thread while this thread carries on; the duplicate check compares the most-seen
        // pages (Search Console impressions), else the newest ---
        const by: Coverage["by"] = impressions.size ? "impressions" : "recency";
        const metaById0 = new Map(entryMeta.map((e) => [e.id, e]));
        const dupSet = rankPages(indexable, impressions).slice(0, DUPLICATES_CAP).map((p) => metaById0.get(p.id)!);
        // Sent in parts, so no one message is a long copy (20,000 titles and 400 page bodies are tens of ms at once).
        for (let i = 0; i < entryMeta.length; i += 2000) await heavy.call("heavyPart", { titles: entryMeta.slice(i, i + 2000).map((e) => ({ id: e.id, title: e.title, url: e.url ?? undefined, mask: maskOf.get(e.id), groups: groupsOf.get(e.id) })) });
        for (let i = 0; i < dupSet.length; i += 25) await heavy.call("heavyPart", { dups: dupSet.slice(i, i + 25).map((e) => ({ id: e.id, title: e.title, url: e.url ?? undefined, text: e.text })) });
        await heavy.call("heavyPart", { inCluster: [...inCluster] });
        const heavied = await heavy.call("titlesAndDups", { titles: [], dups: [], inCluster: [] });

        // --- cannibalization: GSC query conflicts AND content (2+ pages, same topic) ---
        // Emit one IssuePage per COMPETING PAGE, tagged with `group` = the keyword,
        // so the fix modal can group conflicts and act on each page.
        const cannPages: IssuePage[] = [];
        const cannConflicts = new Set<string>();
        const addConflict = (keyword: string, pages: { id: string | null; url: string | null; title: string }[]) => {
            cannConflicts.add(keyword);
            const rec = `These ${pages.length} pages compete for "${keyword}", so Google splits ranking signals between them and may show the wrong one. Keep the strongest as the primary, then either merge the others into it, 301-redirect them, point their canonical at the primary, or re-target each to a distinct keyword.`;
            pages.forEach((p, i) => cannPages.push({ id: p.id, url: p.url, title: p.title, group: keyword, detail: i === 0 ? `Suggested primary · ${rec}` : "Competing page" }));
        };
        const idByPath = new Map(published.map((p) => [p.path.replace(/(.)\/+$/, "$1"), p.id]));
        if (cannib.hasData && cannib.groups?.length) {
            for (const g of cannib.groups) {
                // Pages that cannot rank cannot compete for a query.
                const ranking = g.pages.filter((p) => !noindexedPaths.has(p.path.replace(/(.)\/+$/, "$1")));
                // Location variants of one cluster are not competing.
                if (ranking.length >= 2 && !sameCluster(ranking.map((p) => idByPath.get(p.path.replace(/(.)\/+$/, "$1")) ?? null))) addConflict(g.keyword, ranking.map((p) => ({ id: null, url: p.path, title: p.path })));
            }
        }
        const seenKw = new Set<string>();
        const byKw = new Map<string, typeof entryMeta>();
        // Keywords compare without template tokens and place names.
        for (const e of entryMeta) { await slice(); const kw = unmasked(e.focusKeyword, maskOf.get(e.id)).join(" "); if (!kw) continue; const a = byKw.get(kw) ?? []; a.push(e); byKw.set(kw, a); }
        for (const [kw, grp] of byKw) {
            if (grp.length < 2 || sameCluster(grp.map((g) => g.id))) continue;
            seenKw.add(kw);
            addConflict(kw, grp.map((g) => ({ id: g.id, url: g.url, title: g.title })));
        }
        // Fall back to title-overlap when no focus keyword is set.
        for (const c of heavied.clusters) {
            if (seenKw.has(c.keyword)) continue;
            addConflict(c.keyword, c.ids.map((id) => { const e = metaById0.get(id)!; return { id, url: e.url ?? null, title: e.title }; }));
        }
        if (cannPages.length) push(this.siteFinding("CANNIBALIZATION", { values: { kw: `${cannConflicts.size} conflict${cannConflicts.size === 1 ? "" : "s"}` }, count: cannConflicts.size, pages: cannPages }));

        // --- internal link opportunities (grouped by the page that would RECEIVE the links) ---
        // The actionable unit is a real opportunity (anchor on page A → page B). We group them
        // by the receiving page so each row has a non-zero suggested count + the source pages.
        // Only pages with real opportunities surface (no dummy "0 suggested links" rows).
        if (links.opportunities?.length) {
            const slugToId = new Map(published.map((e) => [e.path, e.id]));
            const byTarget = new Map<string, { title: string; count: number; sources: Set<string> }>();
            for (const o of links.opportunities) {
                if (!o.targetUrl) continue;
                const m = byTarget.get(o.targetUrl) ?? { title: o.targetTitle || o.targetUrl, count: 0, sources: new Set<string>() };
                m.count++;
                if (o.sourceTitle) m.sources.add(o.sourceTitle);
                byTarget.set(o.targetUrl, m);
            }
            const linkPages: IssuePage[] = [...byTarget.entries()].map(([url, m]) => ({
                id: slugToId.get(url) ?? null,
                url,
                title: m.title,
                suggested: m.count,
                sources: [...m.sources].slice(0, 5),
                priority: m.count >= 4 ? "high" : m.count >= 2 ? "med" : "low",
                reason: m.count >= 3 ? "Several pages name or should link to this page, and do not." : "A page names or should link to this page, and does not.",
            }));
            if (linkPages.length) push(this.siteFinding("INTERNAL_LINK_OPP", { count: linkPages.length, pages: linkPages }));
        }

        // --- Core Web Vitals (PageSpeed) ---
        if (vitals.hasData && vitals.vitals?.length) {
            for (const v of vitals.vitals as { metric: string; status: string; value: string }[]) {
                const code =
                    v.metric === "LCP" ? (v.status === "poor" ? "CWV_LCP_POOR" : v.status === "warning" ? "CWV_LCP_WARN" : null)
                    : v.metric === "CLS" && v.status === "poor" ? "CWV_CLS_POOR"
                    : v.metric === "INP" && v.status === "poor" ? "CWV_INP_POOR"
                    : null;
                if (code) push(this.siteFinding(code, { values: { value: v.value } }));
            }
        } else if (vitals.reason !== "no-site" && vitals.reason !== "pending") {
            // No made-up numbers: say PageSpeed is unavailable, and why.
            push(this.siteFinding("PSI_UNAVAILABLE", { values: { reason: psiReason(vitals.reason, vitals.needsKey) } }));
        }

        // --- PageSpeed opportunities (render-blocking, image opt, unminified, etc.) ---
        const opps = (vitals as { opportunities?: { code: string; title: string; savingsMs: number }[] }).opportunities ?? [];
        for (const o of opps) {
            push(this.siteFinding(o.code, { values: o.savingsMs > 0 ? { ms: o.savingsMs } : undefined }));
        }

        // --- Search Console: striking distance ---
        if (summary.hasData && summary.strikingDistance && summary.strikingDistance > 0) {
            push(this.siteFinding("GSC_STRIKING_DISTANCE", { values: { pos: "11-20" }, count: summary.strikingDistance }));
        }

        // --- GA4 + Search Console health (connected? returning data?) ---
        const [ga4, gsc, ga4Rows, gscRows] = await Promise.all([
            this.prisma.integration.findFirst({ where: { workspaceId, type: "ANALYTICS", provider: "ga4" }, select: { status: true } }),
            this.prisma.integration.findFirst({ where: { workspaceId, type: "SEARCH_CONSOLE", provider: "gsc" }, select: { status: true } }),
            this.prisma.metricSnapshot.count({ where: { workspaceId, source: "ga4" } }),
            this.prisma.metricSnapshot.count({ where: { workspaceId, source: "gsc" } }),
        ]);
        if (!ga4 || ga4.status !== "CONNECTED") push(this.siteFinding("GA4_NOT_CONNECTED"));
        else if (ga4Rows === 0) push(this.siteFinding("GA4_NO_DATA"));
        if (!gsc || gsc.status !== "CONNECTED") push(this.siteFinding("GSC_NOT_CONNECTED"));
        else if (gscRows === 0) push(this.siteFinding("GSC_NO_DATA"));

        // --- duplicate content / self-plagiarism (cross-page shingle over published bodies) ---
        // ponytail: pairwise comparison, so capped; a shingle index would lift that if
        // large sites need it. The pages compared are the most-seen ones (Search
        // Console impressions), else the newest, and the result carries how many of
        // the total were covered so a partial check never reads as "no duplicates".
        // A capped site read its newest pages only, so the totals are the whole site's.
        const all = published.total ?? indexable.length;
        const how: Coverage["by"] = published.total ? "recency" : by;
        const coverage = {
            duplicates: { checked: dupSet.length, total: all, capped: dupSet.length < all, by: how },
            links: { checked: links.pages ?? 0, total: (links as { total?: number }).total ?? links.pages ?? 0, capped: (links.pages ?? 0) < ((links as { total?: number }).total ?? 0), by: how },
            ...(published.total ? { pages: { checked: published.length, total: published.total, capped: true, by: how } } : {}),
        };
        // Clustered pages get one finding per cluster (green clusters none); the rest
        // keep the per-page check, against every page compared.
        const clusterPages: IssuePage[] = clusters.filter((c) => c.band !== "green").sort((x, y) => y.meanPairwise - x.meanPairwise).map((c) => {
            const hub = hubOf(c);
            return {
                id: hub?.id ?? c.pages[0].id, url: hub?.path ?? c.pages[0].path ?? null, title: c.label, group: c.id,
                detail: `${Math.round(c.meanPairwise * 100)}% shared on average, about ${Math.round(c.uniqueWords)} unique words per page (${c.band}). Open SEO > Similarity.`,
                priority: c.band === "red" ? "high" : "med",
            };
        });
        if (clusterPages.length) push(this.siteFinding("SIMILARITY_CLUSTER", { values: { kw: `Pages in ${clusterPages.length} cluster${clusterPages.length === 1 ? "" : "s"}` }, count: clusterPages.length, pages: clusterPages }));
        const dups = heavied.dups;
        if (dups.length) {
            const pages: IssuePage[] = dups.map((d) => ({
                id: d.id, url: d.url ?? null, title: d.title,
                detail: `${d.similarity}% overlaps "${d.otherTitle}"`,
                overlap: d.similarity, matchTitle: d.otherTitle, priority: d.similarity >= 80 ? "high" : "med",
            }));
            push(this.siteFinding("DUPLICATE_CONTENT", { count: dups.length, pages }));
        }

        const result = buildIssues(pageRows, site, score.score ?? null);
        result.coverage = coverage;
        // A site that renders its own JSON-LD does not print the entry's `jsonLd` field, so the AI schema/FAQ fix
        // (which writes only that field) would do nothing or contradict the real markup. That holds per page: only a
        // page whose crawled JSON-LD already has the type becomes instructions; every other page keeps the AI fix.
        if (siteUrl) {
            const norm = (u: string) => (u.replace(/[?#].*$/, "").replace(/(.)\/+$/, "$1") || "/").toLowerCase();
            const crawledTypes = new Map<string, Set<string>>();
            for (const r of (crawl.jsonLdRows ?? []) as { path?: string; type?: string }[]) {
                if (r.path && r.type && r.type !== "—") crawledTypes.set(norm(r.path), new Set(r.type.split(" + ").map((t) => t.trim().toLowerCase())));
            }
            for (const g of result.groups) {
                if (g.fix !== "schema" && g.fix !== "faq") continue;
                for (const p of g.pages) {
                    const have = p.url ? crawledTypes.get(norm(p.url)) : undefined;
                    if (!have) continue;
                    const want = g.fix === "faq" ? "faqpage" : (p.schemaType ?? "").toLowerCase();
                    // A schema type we cannot name falls back to "the page already builds some structured data".
                    if (want ? have.has(want) || (want === "faq" && have.has("faqpage")) : true) p.instructionsOnly = true;
                }
                if (g.pages.length && g.pages.every((p) => p.instructionsOnly)) {
                    g.fix = "instructions";
                    g.ai = "none";
                    g.fixHint = "Your site builds this; edit the page's FAQ fields";
                    g.explanation = `${g.explanation} Your site builds its own structured data, so a JSON-LD block saved here would not be rendered. Edit the page's own fields instead.`;
                } else if (g.pages.some((p) => p.instructionsOnly)) {
                    g.explanation = `${g.explanation} Pages marked "edit by hand" already build this markup on your site; the AI fix applies to the rest.`;
                }
            }
        }
        for (const g of result.groups) {
            const c = g.key === "DUPLICATE_CONTENT" ? coverage.duplicates : g.key === "INTERNAL_LINK_OPP" ? coverage.links : null;
            if (c) { g.checked = c.checked; g.total = c.total; }
        }
        result.nonPageTypes = await this.sitePages.nonPageTypes(workspaceId);
        // Informational, outside the issue total and the score.
        result.counts.noindexed = noindexed.size;
        // How fresh the picture is: the oldest live check, pages never fetched, and
        // how each sampled type was verified.
        const typeName = new Map((await this.sitePages.pageTypes(workspaceId)).map((t) => [t.id, t.name]));
        const perType = new Map<string, { verified: number; total: number }>();
        for (const r of fresh) {
            const typeId = r.entryId ? pageById.get(r.entryId)?.typeId : undefined;
            if (!typeId) continue;
            const t = perType.get(typeId) ?? { verified: 0, total: 0 };
            t.total++;
            if (r.fetchedAt) t.verified++;
            perType.set(typeId, t);
        }
        const fetchedTimes = fresh.map((r) => r.fetchedAt?.getTime()).filter((t): t is number => !!t);
        result.freshness = {
            live: !!siteUrl,
            oldestFetchedAt: fetchedTimes.length ? new Date(Math.min(...fetchedTimes)).toISOString() : null,
            neverFetched: siteUrl ? fresh.filter((r) => !r.fetchedAt && !r.notChecked).length : 0,
            recheckDays: await this.sitePages.recheckDays(workspaceId),
            sampledTypes: [...perType.entries()].filter(([, t]) => siteUrl && t.verified < t.total).map(([id, t]) => ({ name: typeName.get(id) ?? "Pages", ...t })),
        };
        // "No structured data": suggest the type the page's content type calls for.
        for (const g of result.groups) if (g.key === "SCHEMA_MISSING") for (const pg of g.pages) pg.schemaType = (pg.id ? pageById.get(pg.id)?.typeJsonLd : null) ?? "WebPage";

        // Metadata current/recommended is derived from LIVE entry data at render time
        // (the L1 finding ledger is cached by contentHash, so values added to the meta
        // detector wouldn't appear for already-scanned pages). Deterministic trim only.
        const metaById = new Map(entryMeta.map((e) => [e.id, e]));
        for (const g of result.groups) {
            if (g.category !== "metadata") continue;
            const isDesc = g.key === "META_DESC_MISSING" || g.key === "META_DESC_LONG";
            const max = isDesc ? 160 : 60;
            for (const p of g.pages) {
                const e = p.id ? metaById.get(p.id) : undefined;
                if (!e) continue;
                const cur = isDesc ? e.metaDescription : e.metaTitle;
                if (!cur) continue;
                p.current = cur;
                p.currentLen = cur.length;
                if (g.key === "META_DESC_LONG" || g.key === "META_TITLE_LONG") {
                    p.recommended = trimMeta(cur, max);
                    p.recommendedLen = p.recommended.length;
                }
            }
        }

        return result;
    }

    /** Permanently dismiss (or restore) a finding so `issues()` stops surfacing it.
     *  Key = "CODE" (whole issue) or "CODE:entryId" (a single page). */
    async setIgnored(workspaceId: string, code: string, entryId: string | null, ignore: boolean) {
        const key = entryId ? `${code}:${entryId}` : code;
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { ignoredFindings: true } });
        const set = new Set(ws?.ignoredFindings ?? []);
        if (ignore) set.add(key); else set.delete(key);
        await this.prisma.workspace.update({ where: { id: workspaceId }, data: { ignoredFindings: [...set] } });
        await this.markStale(workspaceId);
        void this.ensureBuild(workspaceId);
        return { ignored: [...set] };
    }

    /** Generate AI alt text for the page images that are missing it: the same image
     *  set the audit flags (rich text, sections and components, top-level image
     *  fields), not only <img> tags in `data.body`. Reuses the vision alt-gen per
     *  asset, which also saves the alt on the asset; review-first for the page. */
    async generatePageAlt(workspaceId: string, userId: string, entryId: string) {
        const uniq = (await this.missingAlt(workspaceId, entryId)).slice(0, 8);
        if (!uniq.length) return { suggestions: [], skipped: [], provider: undefined, model: undefined };

        const medias = await this.prisma.media.findMany({ where: { workspaceId }, select: { id: true, url: true } });
        const baseName = (u: string) => (u.split(/[?#]/)[0].split("/").pop() ?? u).toLowerCase();
        const byKey = new Map(medias.map((x) => [baseName(x.url), x.id]));

        const suggestions: { src: string; alt: string }[] = [];
        const skipped: { src: string; reason: string }[] = [];
        let provider: string | undefined;
        let model: string | undefined;
        for (const src of uniq) {
            const mediaId = byKey.get(baseName(src));
            if (!mediaId) { skipped.push({ src, reason: "not a managed image" }); continue; }
            try {
                const r = await this.assets.generateAlt(workspaceId, userId, mediaId);
                suggestions.push({ src, alt: (r as { alt?: string }).alt ?? "" });
                provider = (r as { provider?: string }).provider;
                model = (r as { model?: string }).model;
            } catch (e) {
                skipped.push({ src, reason: e instanceof Error ? e.message.slice(0, 140) : "failed" });
            }
        }
        return { suggestions, skipped, provider, model };
    }

    /** The page images with no alt text anywhere (own field, paired field, asset). */
    async missingAlt(workspaceId: string, entryId: string): Promise<string[]> {
        const entry = await this.prisma.contentEntry.findFirst({ where: { id: entryId, workspaceId } });
        if (!entry) throw new NotFoundException("Entry not found.");
        const data = ((entry.status === "PUBLISHED" ? entry.draftData ?? entry.data : entry.data) ?? {}) as Record<string, unknown>;
        const images = entryToCanonicalContent({ data }, { altFor: await this.altLookup(workspaceId) }).images;
        return [...new Set(images.filter((i) => i.src && !i.alt?.trim()).map((i) => i.src))];
    }

    /** The entry values to change so the given alts land where the page keeps them:
     *  the paired alt field next to an image field, and <img> tags in rich text and
     *  the body. Empty when the page has no place to store them (the alt then lives
     *  on the asset, which the audit and the delivery API both read). */
    async altPatch(workspaceId: string, entryId: string, alts: { src: string; alt: string }[]) {
        const entry = await this.prisma.contentEntry.findFirst({ where: { id: entryId, workspaceId }, include: { contentType: { select: { schema: true } } } });
        if (!entry) throw new NotFoundException("Entry not found.");
        const data = ((entry.status === "PUBLISHED" ? entry.draftData ?? entry.data : entry.data) ?? {}) as Record<string, unknown>;
        const altFor = altLookupFrom(alts.filter((a) => a.alt?.trim()).map((a) => ({ url: a.src, alt: a.alt })));
        return altBackfillPatch(fieldsOf(entry.contentType.schema), data, await this.entries.componentMap(workspaceId), altFor);
    }

    // --- free-quota helpers (the chooser's quotaAvailable gate; used in Phase 4) ---

    /** Best-effort availability map for free-quota models today. */
    async quotaMap(workspaceId: string): Promise<Partial<Record<ModelId, boolean>>> {
        const date = this.utcDay();
        const rows = await this.prisma.aiQuotaDaily.findMany({ where: { workspaceId, date } });
        const byModel = new Map(rows.map((r) => [r.model, r]));
        const out: Partial<Record<ModelId, boolean>> = {};
        for (const m of Object.values(MODEL_REGISTRY)) {
            if (!m.freeQuota) continue;
            const row = byModel.get(m.id);
            out[m.id] = !row?.exhausted && (row?.count ?? 0) < m.freeQuota.perDay;
        }
        return out;
    }

    /** Increment today's free-quota counter for a model (after a free call). */
    async recordModelUse(workspaceId: string, model: string) {
        const date = this.utcDay();
        await this.prisma.aiQuotaDaily.upsert({
            where: { workspaceId_model_date: { workspaceId, model, date } },
            create: { workspaceId, model, date, count: 1 },
            update: { count: { increment: 1 } },
        });
    }

    /** Mark a model's free tier exhausted for today (on a real provider 429). */
    async markExhausted(workspaceId: string, model: string) {
        const date = this.utcDay();
        await this.prisma.aiQuotaDaily.upsert({
            where: { workspaceId_model_date: { workspaceId, model, date } },
            create: { workspaceId, model, date, exhausted: true },
            update: { exhausted: true },
        });
    }
}
