import { BadRequestException, ConflictException, Injectable, Logger } from "@nestjs/common";
import { IntegrationType } from "@flowcms/db";
import { decryptSecret, encryptSecret } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AiService } from "../ai/ai.service";
import { KnowledgeService, SEO_LEARN_START, SEO_LEARN_END } from "../knowledge/knowledge.service";
import { FetchSession, safeFetch } from "../common/ssrf";
import { CacheService } from "../cache/cache.service";
import { ContentEntriesService, NOT_PUBLISHED_MESSAGE } from "../content/content-entries.service";
import { buildOverview, inWindow, lastDay, type Snap } from "../analytics/analytics-math";
import { oneAtATime } from "../common/heavy-gate";
import { SitePagesService, absoluteUrl, type SitePages } from "./site-pages.service";
import { sitemapLastmods, crawlSeeds, mapLimit, parsePsi, pctChange, psiReason, psiUrl, singleFlight, sitemapLocs, speedScore, type PsiResult } from "./seo-math";
import type { LiveFacts } from "./audit/audit-engine";
import { linkedPaths, norm } from "./link-opportunities";
import { findLinksInWorker, openHeavy } from "./audit/audit-heavy";
import { entitySignals, isListingPath, ldNodes, readiness, spreadByType, type LdNode } from "./readiness";
import { linkMany, linkSpec, linkableHtml, type LinkRequest } from "./link-edit";
import { fieldsOf } from "../content/entry-validation";
import type { RoleRules } from "../content/rbac.port";
import { buildLinkTargets, type Indexing, type LinkTarget } from "./link-targets";
import { dismissKey, neverOf, parseLinkSettings, withDismissed, type LinkSettings } from "./link-settings";
import { HostGate, DEFAULT_RATE, Stopped, fetchTarget, politeRequest, rateLimitOf, realUrl, retryAfterMs, type Rate, type RateLimit } from "./polite";
import { navHrefs, rankSignal, toPaths } from "./audit/indexing";

/** The crawler identifies itself with this user agent. Sites with bot or geo rules
 *  need to allow it (documented in docs/SEO-CRAWLER.md). */
export const CRAWLER_UA = "FlowCMS-SEO-Auditor/1.0 (+https://flowcms.co)";

/** Splits the packed "querypage" dimensionValue. */
/** How long the finder result is reused per workspace. */
const LINKS_TTL_SEC = 300;

const PAIR_SEP = String.fromCharCode(1);


type ConnectorProvider = "pagespeed" | "keyword_data" | "aeo_analytics" | "backlinks";

type Metrics = { clicks: number; impressions: number; ctr: number; position: number };
const emptyMetrics = (): Metrics => ({ clicks: 0, impressions: 0, ctr: 0, position: 0 });

const round = (n: number, d = 1) => {
    const f = 10 ** d;
    return Math.round(n * f) / f;
};

/** The heterogeneous, JSON-serializable result of a crawl()/vitals() read. An
 *  object type (not bare `any`) so callers' Promise.all tuples stay intact, while
 *  member access stays permissive (matching the pre-cache-refactor behaviour). */
type SeoCacheResult = Record<string, any>;
/** Largest sitemap file read whole, and how many child sitemaps of an index. */
const SITEMAP_MAX_BYTES = 50_000_000;
const SITEMAP_CHILDREN = 20;
type FetchedHtml = { url: string; ok: boolean; status: number; html: string; retryAfter?: number; rateLimit?: RateLimit; etag?: string; lastModified?: string; xRobots?: string; /** The run budget ran out before a redirect could be followed. */ budgetSpent?: boolean };

@Injectable()
export class SeoService {
    private readonly logger = new Logger("SeoService");
    // Expensive crawler-backed reads are cached through CacheService (Redis when
    // available, else in-process) so the crawler tabs share one crawl AND the cache
    // is shared across instances in a multi-instance deploy. TTLs in seconds.
    // A crawl older than CRAWL_TTL_S is still served, and refreshed in the background;
    // it is kept for CRAWL_KEEP_S so a page load never waits on a crawl it has seen.
    private readonly CRAWL_TTL_S = 10 * 60;
    private readonly CRAWL_KEEP_S = 7 * 24 * 3600;
    private readonly CRAWL_MAX = 40; // URLs per crawl
    private readonly PSI_TTL_MS = 24 * 3600 * 1000; // stored PageSpeed runs refresh daily
    private readonly PSI_TIMEOUT_MS = 90_000; // mobile runs often take longer than 20s
    private readonly PSI_MAX_URLS = 5;
    private crawlKey(workspaceId: string) { return `seo:crawl:${workspaceId}`; }
    // One crawl / PageSpeed run per workspace at a time, however many endpoints ask.
    // ponytail: per-process; use a Redis lease if several API instances share a site.
    private readonly flight = singleFlight();
    // Every request to a customer's site (audit, crawl, drip) goes through this gate:
    // one per second per host by default, held back when the host answers 429/503.
    // ponytail: per-process, like the flight above.
    private readonly gate = new HostGate();
    private readonly psiRunning = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly ai: AiService,
        private readonly knowledge: KnowledgeService,
        private readonly entries: ContentEntriesService,
        private readonly cache: CacheService,
        private readonly sitePages: SitePagesService,
    ) {}

    /** Search Console impressions by site path, for choosing which pages a capped
     *  check covers. Empty when Search Console has no page data. */
    async impressionsByPath(workspaceId: string): Promise<Map<string, number>> {
        const out = new Map<string, number>();
        for (const [url, m] of await this.gscDimension(workspaceId, "page")) {
            try {
                const path = new URL(url).pathname.replace(/(.)\/+$/, "$1") || "/";
                out.set(path, (out.get(path) ?? 0) + m.impressions);
            } catch { /* not a URL */ }
        }
        return out;
    }

    /** Pages the stored crawl saw as noindex get `indexable: false`, so no link points at them even when their type does not say so. */
    private withCrawl<T extends { path: string }>(pages: T[], crawl: SeoCacheResult | null): (T & Indexing)[] {
        const seen = new Map<string, boolean>();
        for (const c of (crawl?.pages ?? []) as { path?: string; indexable?: boolean }[]) if (c.path && typeof c.indexable === "boolean") seen.set(norm(c.path), c.indexable);
        return pages.map((p) => (seen.get(norm(p.path)) === false ? { ...p, indexable: false } : p));
    }

    /** The Link Assist target index: published, indexable pages at their routed paths, with link phrases. */
    async linkTargets(workspaceId: string): Promise<{ enabled: boolean; maxLinks: number; targets: LinkTarget[] }> {
        const cfg = await this.linkSettings(workspaceId);
        if (!cfg.enabled) return { enabled: false, maxLinks: cfg.maxLinks, targets: [] };
        // Every editor asks for this: concurrent requests share one read of the pages.
        return this.flight(`seo:linktargets:${workspaceId}`, () => oneAtATime(() => this.buildTargets(workspaceId, cfg)));
    }

    private async buildTargets(workspaceId: string, cfg: LinkSettings) {
        const [pages, impressions, crawl] = await Promise.all([this.sitePages.pages(workspaceId), this.impressionsByPath(workspaceId), this.cache.get<SeoCacheResult>(this.crawlKey(workspaceId)).catch(() => null)]);
        return { enabled: true, maxLinks: cfg.maxLinks, targets: buildLinkTargets(this.withCrawl(pages, crawl), impressions, neverOf(cfg)), ...(pages.total ? { checked: pages.length, total: pages.total } : {}) };
    }

    /** The stored Link Assist settings (defaults when none are stored). The caller decides whether they apply (Enterprise). */
    async linkSettings(workspaceId: string): Promise<LinkSettings> {
        const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId }, select: { linkAssistConfig: true } });
        return parseLinkSettings(ws?.linkAssistConfig);
    }

    async saveLinkSettings(workspaceId: string, raw: unknown): Promise<LinkSettings> {
        const cfg = parseLinkSettings(raw);
        // The form does not carry the dismissed pairs or the digest time: keep what is stored.
        const weeklyEmail = (raw as { weeklyEmail?: unknown })?.weeklyEmail;
        const next = await this.patchLinkSettings(workspaceId, (old) => ({ ...cfg, dismissed: old.dismissed, lastSentAt: old.lastSentAt, weeklyEmail: weeklyEmail === undefined ? old.weeklyEmail : cfg.weeklyEmail }));
        await this.invalidateLinks(workspaceId);
        return next;
    }

    /** Read-modify-write of the settings JSON under a row lock, so two writers (two reviewers, the digest) never drop each other's change. */
    private patchLinkSettings(workspaceId: string, patch: (c: LinkSettings) => Partial<LinkSettings>) {
        return this.prisma.$transaction(async (tx) => {
            const rows = await tx.$queryRaw<{ linkAssistConfig: unknown }[]>`SELECT "linkAssistConfig" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
            const next = { ...parseLinkSettings(rows[0]?.linkAssistConfig), ...patch(parseLinkSettings(rows[0]?.linkAssistConfig)) };
            await tx.workspace.update({ where: { id: workspaceId }, data: { linkAssistConfig: next } });
            return next;
        });
    }

    /** Never offer this source-to-target link again (page, finder and weekly email). */
    async dismissLink(workspaceId: string, sourceId: string, targetId: string) {
        const n = await this.patchLinkSettings(workspaceId, (c) => ({ dismissed: withDismissed(c.dismissed, dismissKey(sourceId, targetId)) }));
        await this.invalidateLinks(workspaceId);
        return { ok: true, dismissed: n.dismissed.length };
    }

    async restoreLink(workspaceId: string, sourceId: string, targetId: string) {
        const key = dismissKey(sourceId, targetId);
        await this.patchLinkSettings(workspaceId, (c) => ({ dismissed: c.dismissed.filter((k) => k !== key) }));
        await this.invalidateLinks(workspaceId);
        return { ok: true };
    }

    /** The weekly digest ran for this workspace (sent, or nothing to send). */
    markDigestRun(workspaceId: string, iso: string) {
        return this.patchLinkSettings(workspaceId, () => ({ lastSentAt: iso }));
    }

    private linksKey = (workspaceId: string, useSettings: boolean, cachedCrawl: boolean) => `seo:links:${workspaceId}:${useSettings ? "s" : "d"}${cachedCrawl ? "c" : ""}`;
    /** Drop the cached finder result (after an apply, a dismiss, a restore or a settings save). */
    invalidateLinks(workspaceId: string) {
        return this.cache.delByPrefix(`seo:links:${workspaceId}:`);
    }

    /** Site-wide link opportunities (v2): every page, ranked candidates, hub and sibling links, orphans. Cached 5 minutes per workspace. */
    internalLinks(workspaceId: string, useSettings = false, cachedCrawl = false) {
        return this.cache.wrap(this.linksKey(workspaceId, useSettings, cachedCrawl), LINKS_TTL_SEC, () =>
            // One scan per key at a time: concurrent cold reads share it instead of each copying every page into its own worker.
            this.flight(this.linksKey(workspaceId, useSettings, cachedCrawl), () => this.scanLinks(workspaceId, useSettings, cachedCrawl)));
    }

    /** Just the counts, from the cached result, for the Overview card. */
    async internalLinksCount(workspaceId: string, useSettings = false) {
        const r = await this.internalLinks(workspaceId, useSettings);
        return { opportunities: r.opportunities.length, withPhrase: r.opportunities.filter((o) => o.anchor).length, orphans: r.orphans.length };
    }

    /** `cachedCrawl`: read the stored crawl only, never start one (the weekly digest). */
    private async scanLinks(workspaceId: string, useSettings: boolean, cachedCrawl: boolean) {
        // Before taking a turn: this can start a crawl, which takes its own.
        const crawl = await (cachedCrawl ? this.cache.get<SeoCacheResult>(this.crawlKey(workspaceId)) : this.crawl(workspaceId)).catch(() => null);
        return oneAtATime(() => this.findLinks(workspaceId, useSettings, crawl));
    }

    private async findLinks(workspaceId: string, useSettings: boolean, crawl: SeoCacheResult | null) {
        const [pages, impressions, siteUrl] = await Promise.all([
            // The working copy (draft over live), so a link just applied is not offered again.
            this.sitePages.pages(workspaceId, undefined, true),
            this.impressionsByPath(workspaceId),
            this.sitePages.siteUrl(workspaceId),
        ]);
        // The never-link list and density are Enterprise settings; Community gets the defaults.
        const cfg = useSettings ? await this.linkSettings(workspaceId) : null;
        let siteHost: string | null = null;
        try { siteHost = siteUrl ? new URL(siteUrl).host : null; } catch { /* no site URL */ }
        // The navigation the crawl saw links from every page, so those pages are not orphans.
        const layoutPaths = (crawl as { navPaths?: string[] } | null)?.navPaths ?? [];
        const byPath = (crawl as { linksByPath?: Record<string, string[]> } | null)?.linksByPath ?? {};
        const renderedLinks = new Map(Object.entries(byPath).map(([k, v]) => [k, new Set(v)]));
        // On a worker thread: the scan is seconds of CPU at thousands of pages, which must not hold the API.
        const heavy = openHeavy();
        let found;
        try {
            found = await findLinksInWorker(heavy, this.withCrawl(pages, crawl as SeoCacheResult | null), { impressions, layoutPaths, siteHost, headless: !!siteUrl, renderedLinks, ...(cfg ? { never: neverOf(cfg), maxLinks: cfg.maxLinks, dismissed: new Set(cfg.dismissed) } : {}) });
        } finally {
            heavy.close();
        }
        // A capped scan cannot tell an orphan from a page linked by one it did not read, so it names none.
        const capped = pages.total ? { total: pages.total, orphans: [], unchecked: pages.total } : {};
        return { ...found, ...capped, siteUrl, scannedAt: new Date().toISOString() };
    }

    /**
     * Link many phrases on one page with ONE save: the editor's working copy (draft over live) gets all of them,
     * so a page gets one draft version, not one per link. Only the changed top-level fields are written, and a
     * published page's live `data` is never touched (the update lands in `draftData`).
     * A link whose phrase is gone is reported in `failed` and the rest still apply; none found is an error.
     * A save made to the page between this read and the write answers 409. `publishedOnly` (API tokens)
     * also answers 409 for any other status, since update() would edit such a page in place.
     */
    async applyInternalLinks(
        workspaceId: string,
        userId: string | undefined,
        dto: { sourceId: string; links: { targetId: string; anchor: string }[] },
        actor?: { role?: RoleRules; permissions?: string[] },
        opts?: { publishedOnly?: boolean },
    ) {
        const ids = [...new Set(dto.links.map((l) => l.targetId))];
        const [src, targets, siteUrl] = await Promise.all([
            this.prisma.contentEntry.findFirst({ where: { id: dto.sourceId, workspaceId }, select: { data: true, draftData: true, status: true, updatedAt: true, contentType: { select: { schema: true } } } }),
            this.sitePages.pages(workspaceId, ids),
            this.sitePages.siteUrl(workspaceId),
        ]);
        if (!src) throw new BadRequestException("Source page not found.");
        // Here too: with every link already in place nothing is saved, so update() would not get to check.
        if (opts?.publishedOnly && src.status !== "PUBLISHED") throw new ConflictException(NOT_PUBLISHED_MESSAGE);
        const working = ((src.draftData ?? src.data) ?? {}) as Record<string, unknown>;
        let host: string | null = null;
        try { host = siteUrl ? new URL(siteUrl).host : null; } catch { /* no site URL */ }
        // A target the working copy already links to is not an error: it is reported as already linked.
        const linked = linkedPaths(linkableHtml(working), host);
        const pathOf = new Map(targets.map((t) => [t.id, t.path]));
        const reqs: (LinkRequest & { targetId: string })[] = [];
        const failed: { targetId: string; anchor: string }[] = [];
        const already = new Set<string>();
        for (const l of dto.links) {
            const url = pathOf.get(l.targetId);
            // Only published targets at their routed path; an unknown target is never linked.
            if (!url || l.targetId === dto.sourceId) failed.push(l);
            else if (linked.has(norm(url))) already.add(l.targetId);
            else reqs.push({ ...l, url });
        }
        const alreadyLinked = [...already];
        if (!reqs.length && !alreadyLinked.length && dto.links.length === 1) throw new BadRequestException("Target page not found.");
        const schema = src.contentType?.schema;
        const spec = fieldsOf(schema).length ? linkSpec(schema, await this.entries.componentMap(workspaceId)) : undefined;
        const r = linkMany(working, reqs, spec);
        // A target one phrase linked is done, whatever its other phrases did.
        const done = new Set(r.applied.map((a) => a.url));
        if (!r.applied.length && !alreadyLinked.length) throw new BadRequestException("Couldn't find that phrase to link (the content may have changed).");
        if (r.applied.length) {
            // update() shallow-merges top-level keys, so each whole changed field goes in, in one save.
            await this.entries.update(workspaceId, dto.sourceId, { data: r.changes }, userId, actor?.role, actor?.permissions, { updatedAt: src.updatedAt, publishedOnly: opts?.publishedOnly });
            await this.invalidateLinks(workspaceId);
        }
        return {
            ok: true,
            applied: r.applied.length,
            alreadyLinked,
            failed: [...failed, ...r.failed.filter((f) => !done.has(f.url)).map((f) => ({ targetId: (f as LinkRequest & { targetId: string }).targetId, anchor: f.anchor }))],
            urls: r.applied.map((a) => a.url),
        };
    }

    async applyInternalLink(workspaceId: string, userId: string | undefined, dto: { sourceId: string; targetId: string; anchor: string }, actor?: { role?: RoleRules; permissions?: string[] }, opts?: { publishedOnly?: boolean }) {
        const r = await this.applyInternalLinks(workspaceId, userId, { sourceId: dto.sourceId, links: [dto] }, actor, opts);
        return { ok: true, url: r.urls[0], alreadyLinked: r.alreadyLinked.length > 0 };
    }

    // ─── SEO learning memory ────────────────────────────────────────────────

    /** Replace the auto-managed block inside the memory file, preserving user notes. */
    private writeManagedBlock(content: string, inner: string): string {
        const block = `${SEO_LEARN_START}\n${inner}\n${SEO_LEARN_END}`;
        const re = new RegExp(`${SEO_LEARN_START}[\\s\\S]*?${SEO_LEARN_END}`);
        if (re.test(content)) return content.replace(re, block);
        return `${content.trim()}\n\n${block}\n`;
    }

    private readManagedBlock(content: string): string {
        const m = content.match(new RegExp(`${SEO_LEARN_START}([\\s\\S]*?)${SEO_LEARN_END}`));
        return m ? m[1].trim() : "";
    }

    /** Record an accepted fix as a deterministic learned preference (no AI call). */
    async recordLearning(
        workspaceId: string,
        input: { kind: "meta" | "schema"; path: string; after: { title?: string; description?: string; type?: string } },
    ) {
        const mem = await this.knowledge.getOrCreateSeoMemory(workspaceId);
        const inner = this.readManagedBlock(mem.content);

        // Parse existing bullets into a map keyed by "[kind] path" (newest wins, capped).
        const lines = inner.split("\n").filter((l) => l.trim().startsWith("- ["));
        const byKey = new Map<string, string>();
        for (const l of lines) {
            const k = l.match(/^- (\[\w+\]\s+`[^`]+`)/)?.[1];
            if (k) byKey.set(k, l.trim());
        }

        let bullet: string;
        if (input.kind === "meta") {
            const t = (input.after.title ?? "").trim();
            const d = (input.after.description ?? "").trim();
            bullet = `- [meta] \`${input.path}\` → title "${t}" (${t.length} chars); description (${d.length} chars)`;
        } else {
            bullet = `- [schema] \`${input.path}\` → ${input.after.type || "structured data"}`;
        }
        const key = bullet.match(/^- (\[\w+\]\s+`[^`]+`)/)?.[1] ?? bullet;
        byKey.set(key, bullet);

        const bullets = [...byKey.values()].slice(-50);

        // Deterministic aggregate patterns from the meta bullets.
        const titleLens = bullets
            .map((b) => b.match(/title ".*?" \((\d+) chars\)/)?.[1])
            .filter(Boolean)
            .map(Number);
        const descLens = bullets
            .map((b) => b.match(/description \((\d+) chars\)/)?.[1])
            .filter(Boolean)
            .map(Number);
        const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
        const patterns: string[] = [];
        if (titleLens.length) patterns.push(`- Preferred title length ≈ ${avg(titleLens)} chars (lead with the primary keyword).`);
        if (descLens.length) patterns.push(`- Preferred meta-description length ≈ ${avg(descLens)} chars.`);
        const schemaTypes = [...new Set(bullets.filter((b) => b.startsWith("- [schema]")).map((b) => b.split("→ ")[1]).filter(Boolean))];
        if (schemaTypes.length) patterns.push(`- Schema types in use: ${schemaTypes.join(", ")}.`);

        const newInner = [
            "## Learned preferences",
            "_(auto-maintained — content inside this block may be rewritten)_",
            "",
            ...(patterns.length ? ["### Patterns", ...patterns, ""] : []),
            "### Accepted fixes",
            ...bullets,
        ].join("\n");

        const content = this.writeManagedBlock(mem.content, newInner);
        await this.prisma.knowledgeFile.update({ where: { id: mem.id }, data: { content } });
        return { ok: true, count: bullets.length };
    }

    /** One AI pass that rewrites the learned block into clean guidelines. */
    async refineMemory(workspaceId: string, userId: string) {
        const mem = await this.knowledge.getOrCreateSeoMemory(workspaceId);
        const inner = this.readManagedBlock(mem.content);
        if (!inner || !inner.includes("- [")) return { ok: false, reason: "nothing-to-refine" };
        const res = await this.ai.generate(workspaceId, userId, {
            feature: "seo.memory_refine",
            system: "You distill SEO editing decisions into a concise, reusable house-style guide. Output Markdown: a short intro line, then 4–8 bullet guidelines. No preamble.",
            prompt: `Here are accepted SEO fixes for this site. Distill them into clear, reusable SEO title/description/schema guidelines:\n\n${inner}`,
            temperature: 0.3,
            maxTokens: 600,
        });
        const refined = `## Learned guidelines (AI-refined)\n${res.text.trim()}`;
        const content = this.writeManagedBlock(mem.content, refined);
        await this.prisma.knowledgeFile.update({ where: { id: mem.id }, data: { content } });
        return { ok: true, provider: res.provider, model: res.model };
    }

    /** Pull the first JSON object out of an LLM reply (handles ```json fences / prose). */
    private extractJson(text: string): any {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        const candidate = fenced ? fenced[1] : text;
        const start = candidate.indexOf("{");
        const end = candidate.lastIndexOf("}");
        if (start === -1 || end === -1) throw new Error("No JSON in AI response.");
        return JSON.parse(candidate.slice(start, end + 1));
    }

    /** AI-rewrite a page's title + meta description within SEO length limits. */
    async suggestMeta(
        workspaceId: string,
        userId: string,
        input: { path: string; title: string; description: string },
    ) {
        const prompt = [
            `Page path: ${input.path}`,
            `Current title (${input.title.length} chars): ${input.title || "(none)"}`,
            `Current meta description (${input.description.length} chars): ${input.description || "(none)"}`,
            "",
            "Rewrite the SEO title (aim 50–60 chars, lead with the primary keyword, compelling, no clickbait) and the meta description (aim 140–160 chars, specific, action-oriented, includes the keyword).",
            'Return ONLY JSON: {"title":"...","description":"..."}',
        ].join("\n");
        const res = await this.ai.generate(workspaceId, userId, {
            feature: "seo.meta_fix",
            system: "You are an expert SEO copywriter. Reply with valid JSON only — no prose, no code fences.",
            prompt,
            temperature: 0.4,
            maxTokens: 400,
        });
        const json = this.extractJson(res.text);
        return {
            title: String(json.title ?? "").trim(),
            description: String(json.description ?? "").trim(),
            provider: res.provider,
            model: res.model,
        };
    }

    /** AI-generate a JSON-LD structured-data block appropriate for a page.
     *  `kind: "faq"` forces a FAQPage built from the page's likely questions. */
    async suggestSchema(
        workspaceId: string,
        userId: string,
        input: { path: string; title: string; description?: string; body?: string; kind?: "auto" | "faq" },
    ) {
        const faq = input.kind === "faq";
        const instruction = faq
            ? "Generate a schema.org FAQPage JSON-LD block for this page. Produce 3–6 realistic question/answer pairs derived from the page's topic and content (mainEntity = array of Question with acceptedAnswer). Use the page's real wording where possible; keep answers concise. Output a single valid JSON-LD object with @context https://schema.org and @type FAQPage."
            : "Generate one appropriate schema.org JSON-LD block for this page. Pick the best @type from the page's purpose (e.g. LocalBusiness, Service, FAQPage, BlogPosting, Organization, BreadcrumbList). Use realistic placeholder values the user can edit. Output a single valid JSON-LD object with @context set to https://schema.org.";
        const prompt = [
            `Page path: ${input.path}`,
            `Title: ${input.title || "(none)"}`,
            input.description ? `Description: ${input.description}` : "",
            input.body ? `Content excerpt: ${input.body.slice(0, 800)}` : "",
            "",
            instruction,
            "Return ONLY the JSON object.",
        ].filter(Boolean).join("\n");
        const res = await this.ai.generate(workspaceId, userId, {
            feature: "seo.schema_fix",
            system: "You are an SEO structured-data expert. Reply with a single valid JSON-LD object only — no prose, no code fences.",
            prompt,
            temperature: 0.3,
            maxTokens: 700,
        });
        const json = this.extractJson(res.text);
        return { jsonld: JSON.stringify(json, null, 2), type: json["@type"] ?? null, provider: res.provider, model: res.model };
    }

    // ─── GSC-derived (read MetricSnapshot) ──────────────────────────────────

    /** Group a GSC dimension's rows back into {clicks, impressions, ctr, position} per value. */
    private async gscDimension(workspaceId: string, dimension: string) {
        const rows = await this.prisma.metricSnapshot.findMany({
            where: { workspaceId, source: "gsc", dimension },
        });
        const map = new Map<string, Metrics>();
        for (const r of rows) {
            const key = r.dimensionValue ?? "";
            const cur = map.get(key) ?? emptyMetrics();
            if (r.metric === "clicks" || r.metric === "impressions" || r.metric === "ctr" || r.metric === "position") {
                cur[r.metric] = r.value;
            }
            map.set(key, cur);
        }
        return map;
    }

    private async dailyTotals(workspaceId: string, source: string, metric: string) {
        const rows = await this.prisma.metricSnapshot.findMany({
            where: { workspaceId, source, metric, dimension: null },
            orderBy: { date: "asc" },
        });
        return rows.map((r) => ({ date: r.date, value: r.value }));
    }

    /** Keyword table + ranking-position distribution (live GSC query data). */
    async keywords(workspaceId: string) {
        const map = await this.gscDimension(workspaceId, "query");
        if (map.size === 0) return { hasData: false, keywords: [], buckets: [], total: 0 };

        const keywords = [...map.entries()]
            .map(([term, m], i) => ({
                id: `kw_${i}`,
                term,
                clicks: Math.round(m.clicks),
                impressions: Math.round(m.impressions),
                ctr: round(m.ctr, 1),
                position: round(m.position, 1),
            }))
            .sort((a, b) => b.impressions - a.impressions);

        const buckets = [
            { label: "1–3", range: [1, 3] },
            { label: "4–10", range: [4, 10] },
            { label: "11–20", range: [11, 20] },
            { label: "21–50", range: [21, 50] },
            { label: "51+", range: [51, Infinity] },
        ].map((b) => ({
            label: b.label,
            count: keywords.filter((k) => k.position >= b.range[0] && k.position <= b.range[1]).length,
        }));

        return { hasData: true, total: keywords.length, keywords: keywords.slice(0, 100), buckets };
    }

    /** Top pages by clicks, with full GSC metrics (clicks/impressions/ctr/position). */
    async topPages(workspaceId: string, limit = 50) {
        const map = await this.gscDimension(workspaceId, "page");
        if (map.size === 0) return { hasData: false, total: 0, pages: [] };
        const path = (u: string) => {
            try {
                return new URL(u).pathname || "/";
            } catch {
                return u;
            }
        };
        const pages = [...map.entries()]
            .map(([url, m]) => ({
                url,
                path: path(url),
                clicks: Math.round(m.clicks),
                impressions: Math.round(m.impressions),
                ctr: round(m.ctr, 1),
                position: round(m.position, 1),
            }))
            .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
        return { hasData: true, total: pages.length, pages: pages.slice(0, limit) };
    }

    /** External referring domains by GA4 referral traffic (the Backlinks default). */
    private async referralDomains(workspaceId: string) {
        const rows = await this.prisma.metricSnapshot.findMany({
            where: { workspaceId, source: "ga4", dimension: "referral_domain" },
        });
        return rows
            .map((r) => ({ domain: r.dimensionValue ?? "Unknown", sessions: Math.round(r.value) }))
            .filter((r) => r.sessions > 0)
            .sort((a, b) => b.sessions - a.sessions);
    }

    /**
     * Backlinks view. Default source is GA4 referral traffic (referring domains by
     * sessions). When a BYO backlinks provider (DataForSEO etc.) is connected, real
     * backlink counts come from it, merged with the GA4 referral list. Never throws.
     */
    async backlinks(workspaceId: string) {
        const referral = await this.referralDomains(workspaceId);
        const fromProvider = await this.fetchBacklinksProvider(workspaceId, referral);
        if (fromProvider?.hasData) return fromProvider;
        if (referral.length === 0) return { hasData: false, source: "ga4", reason: "no-referral-data", referringDomains: 0, referralSessions: 0, topReferring: [] };
        return {
            hasData: true,
            source: "ga4",
            metric: "sessions", // GA4 gives referral traffic, not backlink counts
            label: "Referral traffic",
            referringDomains: referral.length,
            referralSessions: referral.reduce((s, r) => s + r.sessions, 0),
            newDomains: null,
            totalBacklinks: null,
            topReferring: referral.slice(0, 8),
        };
    }

    /** Pull aggregate backlink counts from a connected provider; returns null if none. */
    private async fetchBacklinksProvider(workspaceId: string, referral: { domain: string; sessions: number }[]) {
        const integ = await this.connectorIntegration(workspaceId, "backlinks");
        if (!integ) return null;
        const key = integ.encryptedSecret ? decryptSecret(integ.encryptedSecret) : "";
        const cfg = (integ.config ?? {}) as { preset?: string; baseUrl?: string };
        const site = await this.siteUrlFor(workspaceId);
        let host = "";
        try {
            host = site ? new URL(site).hostname.replace(/^www\./, "") : "";
        } catch {
            host = "";
        }
        if (!host) return { hasData: false, source: "provider", provider: integ.label, reason: "no-site" };
        try {
            if (cfg.preset === "dataforseo") {
                const res = await safeFetch(
                    "https://api.dataforseo.com/v3/backlinks/summary/live",
                    {
                        method: "POST",
                        headers: { Authorization: `Basic ${key}`, "Content-Type": "application/json" },
                        body: JSON.stringify([{ target: host, internal_list_limit: 10, backlinks_status_type: "live" }]),
                    },
                    { timeoutMs: 15_000 },
                );
                const data = (await res.json().catch(() => null)) as any;
                const result = data?.tasks?.[0]?.result?.[0];
                if (!res.ok || !result) return { hasData: false, source: "provider", provider: integ.label, reason: `dataforseo-${res.status}` };
                return {
                    hasData: true,
                    source: "provider",
                    provider: integ.label,
                    metric: "backlinks",
                    referringDomains: result.referring_domains ?? 0,
                    newDomains: result.referring_domains_new ?? null,
                    totalBacklinks: result.backlinks ?? 0,
                    referralSessions: referral.reduce((s, r) => s + r.sessions, 0),
                    topReferring: referral.slice(0, 8), // GA4 referral list, merged alongside the BYO totals
                };
            }
            if (cfg.baseUrl) {
                const url = `${cfg.baseUrl.replace(/\/+$/, "")}?domain=${encodeURIComponent(host)}`;
                const res = await safeFetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {} }, { timeoutMs: 12_000 });
                const data = (await res.json().catch(() => null)) as any;
                if (!res.ok || !data) return { hasData: false, source: "provider", provider: integ.label, reason: `provider-${res.status}` };
                return {
                    hasData: true,
                    source: "provider",
                    provider: integ.label,
                    metric: "backlinks",
                    referringDomains: data.referringDomains ?? 0,
                    newDomains: data.newDomains ?? null,
                    totalBacklinks: data.totalBacklinks ?? 0,
                    referralSessions: referral.reduce((s, r) => s + r.sessions, 0),
                    topReferring: data.topReferring ?? referral.slice(0, 8),
                };
            }
            return { hasData: false, source: "provider", provider: integ.label, reason: "no-config" };
        } catch {
            return { hasData: false, source: "provider", provider: integ.label, reason: "provider-error" };
        }
    }

    /** Queries where 2+ of the site's own URLs compete (keyword cannibalization). */
    async cannibalization(workspaceId: string) {
        const rows = await this.prisma.metricSnapshot.findMany({
            where: { workspaceId, source: "gsc", dimension: "query_page" },
        });
        if (rows.length === 0) return { hasData: false, groups: [] };

        const pairs = new Map<string, Metrics & { query: string; page: string }>();
        for (const r of rows) {
            const dv = r.dimensionValue ?? "";
            const i = dv.indexOf(PAIR_SEP);
            if (i < 0) continue;
            const cur = pairs.get(dv) ?? { ...emptyMetrics(), query: dv.slice(0, i), page: dv.slice(i + 1) };
            if (r.metric === "clicks" || r.metric === "impressions" || r.metric === "ctr" || r.metric === "position") {
                (cur as any)[r.metric] = r.value;
            }
            pairs.set(dv, cur);
        }

        const byQuery = new Map<string, (Metrics & { page: string })[]>();
        for (const p of pairs.values()) {
            const arr = byQuery.get(p.query) ?? [];
            arr.push({ page: p.page, clicks: p.clicks, impressions: p.impressions, ctr: p.ctr, position: p.position });
            byQuery.set(p.query, arr);
        }

        const path = (u: string) => {
            try {
                return new URL(u).pathname || "/";
            } catch {
                return u;
            }
        };

        const groups = [...byQuery.entries()]
            .filter(([, pgs]) => pgs.filter((p) => p.impressions > 0).length >= 2)
            .map(([keyword, pgs], idx) => {
                const ranked = pgs.filter((p) => p.impressions > 0).sort((a, b) => a.position - b.position).slice(0, 5);
                const spread = ranked[ranked.length - 1].position - ranked[0].position;
                const severity: "high" | "medium" = ranked.length >= 3 || spread > 8 ? "high" : "medium";
                return {
                    id: `cb_${idx}`,
                    keyword,
                    severity,
                    impressions: Math.round(ranked.reduce((a, b) => a + b.impressions, 0)),
                    pages: ranked.map((p) => ({ path: path(p.page), position: round(p.position, 1), clicks: Math.round(p.clicks) })),
                    recommendation: `${ranked.length} of your URLs compete for "${keyword}". Keep the strongest page, fold the others' content into it, and 301-redirect the weaker URLs.`,
                };
            })
            .sort((a, b) => b.impressions - a.impressions)
            .slice(0, 25);

        return { hasData: true, groups };
    }

    /** Topical clusters derived from shared head-terms across GSC queries. */
    async clusters(workspaceId: string) {
        const map = await this.gscDimension(workspaceId, "query");
        if (map.size === 0) return { hasData: false, clusters: [] };

        const STOP = new Set([
            "the", "a", "an", "and", "or", "for", "to", "of", "in", "on", "is", "are", "with", "how",
            "what", "best", "near", "me", "my", "your", "vs", "from", "by", "at", "do", "does", "can",
        ]);
        const tokenize = (q: string) =>
            q.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 2 && !STOP.has(t));

        // Global token frequency → each query's "head" is its most common token across the set.
        const freq = new Map<string, number>();
        for (const q of map.keys()) for (const t of new Set(tokenize(q))) freq.set(t, (freq.get(t) ?? 0) + 1);

        const groups = new Map<string, { query: string; m: Metrics }[]>();
        for (const [query, m] of map.entries()) {
            const toks = tokenize(query);
            if (!toks.length) continue;
            const head = toks.sort((a, b) => (freq.get(b) ?? 0) - (freq.get(a) ?? 0))[0];
            const arr = groups.get(head) ?? [];
            arr.push({ query, m });
            groups.set(head, arr);
        }

        const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
        const clusters = [...groups.entries()]
            .filter(([, items]) => items.length >= 2)
            .map(([head, items], idx) => {
                const clicks = Math.round(items.reduce((a, b) => a + b.m.clicks, 0));
                const ranked = items.filter((it) => it.m.position > 0 && it.m.position <= 10).length;
                const coverage = Math.round((ranked / items.length) * 100);
                const supporting = items
                    .sort((a, b) => b.m.impressions - a.m.impressions)
                    .slice(0, 6)
                    .map((it) => ({
                        title: it.query,
                        status: it.m.clicks > 0 ? "live" : it.m.impressions > 0 ? "gap" : "draft",
                    }));
                return { id: `cl_${idx}`, pillar: title(head), pages: items.length, coverage, clicks, supporting };
            })
            .sort((a, b) => b.clicks - a.clicks || b.pages - a.pages)
            .slice(0, 8);

        return { hasData: clusters.length > 0, clusters };
    }

    /** KPI strip + health score + dashboard counters (GSC/GA4, no crawl). */
    async summary(workspaceId: string, days = 30) {
        const all = await Promise.all([
            this.dailyTotals(workspaceId, "gsc", "clicks"),
            this.dailyTotals(workspaceId, "gsc", "impressions"),
            this.dailyTotals(workspaceId, "gsc", "ctr"),
            this.dailyTotals(workspaceId, "gsc", "position"),
            this.dailyTotals(workspaceId, "ga4", "sessions"),
            this.dailyTotals(workspaceId, "ga4", "bounceRate"),
        ]);
        const hasData = all[0].length > 0 || all[4].length > 0;
        if (!hasData) return { hasData: false };

        // The same windows and totals as the Overview (analytics-math): each source's window ends on its own latest synced day.
        const METRICS = ["clicks", "impressions", "ctr", "position", "sessions", "bounceRate"] as const;
        const snaps: Snap[] = all.flatMap((rows, i) => rows.map((r) => ({ source: i < 4 ? "gsc" : "ga4", metric: METRICS[i], dimension: null, dimensionValue: null, value: r.value, date: r.date })));
        const ov = buildOverview(snaps, days)!;
        const gscEnd = lastDay(all[0]);
        const ga4End = lastDay(all[4]);
        const [clicks, impressions, position, sessions, bounce] = [all[0], all[1], all[3], all[4], all[5]].map((rows, i) => inWindow(rows, days, i < 3 ? gscEnd : ga4End));

        const sum = (a: { value: number }[]) => a.reduce((x, y) => x + y.value, 0);
        const avg = (a: { value: number }[]) => (a.length ? sum(a) / a.length : 0);
        const prevBounce = inWindow(all[5], days, ga4End, 1);
        const { totals, previous } = ov;
        const change = (cur: number, prev: number | undefined) => (previous && prev !== undefined ? pctChange(cur, prev) : null);
        // Without impressions in the earlier window there is no real position or CTR to compare against.
        const compareRates = !!previous && previous.impressions > 0;
        const avgPos = totals.position;
        const avgCtr = totals.ctr;
        // Composite health: position-weighted, blended with CTR. Honest heuristic, GSC-only.
        // Gentle curve + floor so an indexed-but-low-ranking site lands in the teens, not 0.
        const positionScore = avgPos > 0 ? Math.max(8, Math.min(100, 100 - (avgPos - 1) * 1.6)) : 0;
        const ctrScore = Math.max(0, Math.min(100, avgCtr * 8));
        const health = clicks.length || avgPos > 0 ? Math.round(positionScore * 0.65 + ctrScore * 0.35) : null;

        const queryMap = await this.gscDimension(workspaceId, "query");
        const queryArr = [...queryMap.values()];
        const strikingDistance = queryArr.filter((m) => m.position >= 11 && m.position <= 20).length;
        const cannibal = await this.cannibalization(workspaceId);

        // Live traffic-source breakdown from GA4 acquisition channels.
        const CHANNEL_COLORS: Record<string, string> = {
            "Organic Search": "#6C5CE7",
            Direct: "#3B82F6",
            "Organic Social": "#00B894",
            Referral: "#F5A623",
            "Paid Search": "#E91E63",
            Email: "#14B8A6",
            "Organic Video": "#8B5CF6",
            Display: "#EF4444",
            "Cross-network": "#0EA5E9",
            "Paid Social": "#EC4899",
            Unassigned: "#94A3B8",
        };
        const fallback = ["#6C5CE7", "#3B82F6", "#00B894", "#F5A623", "#E91E63", "#14B8A6", "#8B5CF6", "#EF4444", "#0EA5E9"];
        const channelRows = await this.prisma.metricSnapshot.findMany({
            where: { workspaceId, source: "ga4", dimension: "channel" },
        });
        const usedColors = new Set<string>();
        const traffic = channelRows
            .filter((r) => r.value > 0)
            .sort((a, b) => b.value - a.value)
            .map((r) => {
                const label = r.dimensionValue ?? "Unknown";
                let color = CHANNEL_COLORS[label];
                if (!color || usedColors.has(color)) color = fallback.find((c) => !usedColors.has(c)) ?? "#9999B0";
                usedColors.add(color);
                return { label, value: Math.round(r.value), color };
            });

        // Daily values inside the window, for the KPI sparklines.
        const spark = (a: { value: number }[]) => a.map((r) => round(r.value, 2));
        return {
            hasData: true,
            days,
            health,
            strikingDistance,
            conflicts: cannibal.groups.length,
            traffic,
            kpis: {
                clicks: { value: Math.round(totals.clicks), delta: change(totals.clicks, previous?.clicks), goodWhenUp: true, spark: spark(clicks) },
                impressions: { value: Math.round(totals.impressions), delta: change(totals.impressions, previous?.impressions), goodWhenUp: true, spark: spark(impressions) },
                ctr: { value: round(avgCtr, 1), delta: compareRates ? pctChange(avgCtr, previous!.ctr) : null, goodWhenUp: true, spark: [] as number[] },
                position: { value: round(avgPos, 1), delta: compareRates ? pctChange(avgPos, previous!.position) : null, goodWhenUp: false, spark: spark(position) },
                sessions: { value: Math.round(totals.sessions), delta: change(totals.sessions, previous?.sessions), goodWhenUp: true, spark: spark(sessions) },
                bounce: { value: round(avg(bounce) * 100, 1), delta: prevBounce.length ? pctChange(avg(bounce), avg(prevBounce)) : null, goodWhenUp: false, spark: [] as number[] },
            },
        };
    }

    /**
     * THE canonical FlowCMS SEO Score (0-100): one number for the whole product.
     * Weighted blend of the pillars we can measure — Visibility (Search Console),
     * Technical (built-in crawler), Speed (Core Web Vitals). When a source isn't
     * connected, its weight redistributes across the live pillars, so the score is
     * always meaningful (the offline crawler guarantees at least the Technical pillar).
     */
    async score(workspaceId: string) {
        const [summary, audit, vitals] = (await Promise.all([
            this.summary(workspaceId).catch(() => ({ hasData: false })),
            this.crawl(workspaceId).catch(() => ({ hasData: false })),
            this.vitals(workspaceId).catch(() => ({ hasData: false })),
        ])) as [any, any, any];

        // What each pillar's number is made of (or why there is none), so the UI can
        // explain it instead of showing a bare score or a zero.
        const speedDetail = vitals?.hasData
            ? { url: vitals.tested?.url, strategy: vitals.tested?.strategy, performance: vitals.performance ?? null, metrics: vitals.vitals }
            : null;
        const pillars = [
            { key: "visibility", label: "Visibility", source: "Search Console", weight: 40, score: summary?.hasData ? summary.health ?? null : null, note: "No Search Console data" },
            { key: "technical", label: "Technical", source: "Site crawl", weight: 35, score: audit?.hasData ? audit.overall ?? null : null, note: audit?.reason === "no-site" ? "Set the site URL in Settings" : audit?.reason === "blocked" ? "The site blocked the crawler" : audit?.reason === "pending" ? "First crawl in progress" : "No crawl yet" },
            { key: "speed", label: "Speed", source: "Core Web Vitals", weight: 25, score: vitals?.hasData ? speedScore(vitals.vitals) : null, note: psiReason(vitals?.reason, vitals?.needsKey), detail: speedDetail },
        ].map((p) => ({ ...p, live: p.score != null, note: p.score != null ? undefined : p.note }));

        const live = pillars.filter((p) => p.score != null);
        const totalWeight = live.reduce((s, p) => s + p.weight, 0);
        const score = totalWeight > 0 ? Math.round(live.reduce((s, p) => s + (p.score as number) * p.weight, 0) / totalWeight) : null;

        return { hasData: score != null, score, pillars };
    }

    // ─── Server-side crawler (audit / meta / JSON-LD) ───────────────────────

    /** The workspace's public site origin (workspace setting, else the Search Console
     *  property, else the preview URL's origin). */
    siteUrlFor(workspaceId: string): Promise<string | null> {
        return this.sitePages.siteUrl(workspaceId);
    }

    /** Read one live page for the entry audit: HTTP status plus the tags the
     *  frontend renders (title, description, canonical, robots, JSON-LD types). */
    async livePage(url: string, rate: Rate = DEFAULT_RATE, validators?: { etag?: string; lastModified?: string }): Promise<LiveFacts> {
        const f = await this.fetchHtml(url, rate, validators);
        const blank = { title: "", description: "", canonical: "", noindex: false, ldTypes: [] };
        // 304: the page has not changed since the stored copy; the caller keeps its facts.
        if (f.budgetSpent) return { status: 0, ...blank, budgetSpent: true };
        if (f.status === 304) return { status: 304, ...blank };
        if (!f.ok || !f.html) return { status: f.ok ? 204 : f.status, ...blank };
        const p = this.parsePage(url, f.html, f.xRobots);
        return { status: 200, title: p.title, description: p.description, canonical: p.canonicalHref, noindex: !p.indexable, ldTypes: p.ldTypes, etag: f.etag, lastModified: f.lastModified };
    }

    /** The rate currently used for a site's host (it adapts as the site responds). */
    currentRate(site: string, rate: Rate): number {
        try { return this.gate.rateOf(new URL(site).host, rate); } catch { return rate.start; }
    }

    /** <lastmod> by site path from the sitemap (and its child sitemaps): the site's own
     *  signal that a page changed. Empty when it publishes none. Whole files, one at a
     *  time, through the same gate as page requests. */
    async sitemapLastmod(site: string, rate: Rate = DEFAULT_RATE): Promise<Map<string, Date>> {
        const xmls = await this.sitemapTexts(`${site.replace(/\/+$/, "")}/sitemap.xml`, rate);
        const out = new Map<string, Date>();
        for (const { loc, lastmod } of xmls.flatMap(sitemapLastmods)) for (const path of toPaths([loc])) out.set(path, lastmod);
        return out;
    }

    private fetchHtml(url: string, rate: Rate = DEFAULT_RATE, validators?: { etag?: string; lastModified?: string }): Promise<FetchedHtml> {
        let host = url;
        try { host = new URL(url).host; } catch { /* fetched and reported as unreachable below */ }
        return politeRequest(this.gate, host, rate, () => this.fetchHtmlNow(url, validators, rate.prefix, rate.session, rate));
    }

    /** When requests to a site resume, while it is held after the site refused. */
    pausedUntil(site: string, rate: Rate): Date | null {
        try {
            const until = this.gate.pausedUntil(new URL(site).host, rate);
            return until ? new Date(until) : null;
        } catch {
            return null;
        }
    }

    /** The ceiling learned for a site's host from its refusals, if any. */
    learnedCeiling(site: string, rate: Rate): number | null {
        try { return this.gate.ceilingOf(new URL(site).host, rate) ?? null; } catch { return null; }
    }

    /** Whether the site still serves pages through the audit fetch prefix: the
     *  homepage is requested through it. Remembered for half a minute. */
    async prefixAccepted(site: string, rate: Rate): Promise<boolean> {
        if (!rate.prefix) return true;
        const key = `${site}|${rate.epoch}`;
        const hit = this.prefixChecks.get(key);
        if (hit && Date.now() - hit.at < 30_000) return hit.ok;
        const home = await this.fetchHtml(`${site.replace(/\/+$/, "")}/`, rate);
        // A refusal says nothing either way; only a clear "not here" rejects it.
        const ok = home.status !== 404 && home.status !== 403 && home.status !== 401;
        this.prefixChecks.set(key, { at: Date.now(), ok });
        return ok;
    }
    private readonly prefixChecks = new Map<string, { at: number; ok: boolean }>();

    /** The "Test" button beside the audit fetch prefix: the homepage fetched
     *  directly and through the prefix, with both status codes and whether the
     *  titles match. The prefix itself is never part of the result. */
    async testFetchPrefix(workspaceId: string, candidate?: string) {
        const site = await this.siteUrlFor(workspaceId);
        if (!site) return { ok: false, message: "Set the site URL first." };
        const stored = await this.sitePages.crawlRate(workspaceId);
        const prefix = candidate ?? stored.prefix;
        if (!prefix) return { ok: false, message: "Enter an audit fetch prefix to test." };
        const home = `${site.replace(/\/+$/, "")}/`;
        const title = (f: FetchedHtml) => (f.html ? this.parsePage(home, f.html).title : "");
        // Both through the host gate like any other request to the site (the in-flight cap and the pace apply).
        const [direct, through] = [await this.fetchHtml(home, { ...stored, prefix: undefined }), await this.fetchHtml(home, { ...stored, prefix })];
        const titlesMatch = direct.status === 200 && through.status === 200 && title(direct) === title(through);
        const message =
            through.status === 404 ? "The site answered 404 through the prefix: the key is wrong, or the prefix is not set up on the site."
            : through.status === 403 || through.status === 401 ? `The site blocked the request through the prefix (HTTP ${through.status}).`
            : through.status !== 200 ? `The site answered HTTP ${through.status || "no response"} through the prefix.`
            : direct.status === 200 && !titlesMatch ? "Both requests worked, but the page titles differ: the prefix is not serving the same page."
            : "The prefix works: the homepage is served through it.";
        return { ok: through.status === 200 && (direct.status !== 200 || titlesMatch), direct: { status: direct.status }, prefixed: { status: through.status }, titlesMatch, message };
    }

    /** Fetch one page. `url` is the page's real URL and stays its identity; with an
     *  audit fetch prefix the request goes to `origin + prefix + path` instead.
     *  Redirects are followed by hand so a Location that carries the prefix is
     *  understood as the real URL it stands for (and requested through the prefix
     *  again), while a redirect that leaves the prefix is followed as it is. The
     *  prefix never reaches the returned HTML, the result, or a log line. */
    private async fetchHtmlNow(url: string, validators?: { etag?: string; lastModified?: string }, prefix?: string, session?: FetchSession, rate?: Rate): Promise<FetchedHtml> {
        try {
            // Conditional request: a 304 costs the site almost nothing and us no parsing.
            const conditional: Record<string, string> = {};
            if (validators?.etag) conditional["If-None-Match"] = validators.etag;
            if (validators?.lastModified) conditional["If-Modified-Since"] = validators.lastModified;
            const origin = new URL(url).origin;
            let real = url;
            for (let hop = 0; ; hop++) {
                // SSRF-guarded: each hop is validated against private ranges. 8s timeout.
                // The prefix only ever applies on the site's own origin.
                const target = new URL(real).origin === origin ? fetchTarget(real, prefix) : real;
                // A hop is a request like any other: it waits for the gate and counts against the run's budget.
                if (hop > 0 && rate && !(await this.hop(target, rate))) return { url, ok: false, status: 0, html: "", budgetSpent: true };
                const res = await safeFetch(target, { headers: { "User-Agent": CRAWLER_UA, ...conditional } }, { timeoutMs: 8000, maxRedirects: 0, session });
                const location = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get("location") : null;
                if (location && hop < 3) {
                    real = realUrl(new URL(location, target).toString(), prefix);
                    continue;
                }
                const ct = res.headers.get("content-type") ?? "";
                let html = ct.includes("html") ? (await res.text()).slice(0, 600_000) : "";
                // Should the site echo the keyed path in a link or canonical, read it as the real one.
                if (prefix && html.includes(prefix)) html = html.split(prefix).join("");
                return {
                    // Only a 200 is a page: a 403/404/5xx body is an error page, not content.
                    url, ok: res.status === 200, status: res.status, html,
                    retryAfter: retryAfterMs(res.headers.get("retry-after"), Date.now()),
                    rateLimit: rateLimitOf((n) => res.headers.get(n), Date.now()),
                    etag: res.headers.get("etag") ?? undefined,
                    lastModified: res.headers.get("last-modified") ?? undefined,
                    xRobots: res.headers.get("x-robots-tag") ?? undefined,
                };
            }
        } catch (e) {
            if (e instanceof Stopped) throw e; // a cancelled run, not a page that did not answer
            return { url, ok: false, status: 0, html: "" };
        }
    }

    /** Before a redirect hop or an extra file: wait for the host's gate and count the request.
     *  False when the run's request budget is spent. */
    private async hop(url: string, rate: Rate): Promise<boolean> {
        if (rate.requests) {
            if (rate.requests.n >= rate.requests.max) return false;
            rate.requests.n++;
        }
        let host = url;
        try { host = new URL(url).host; } catch { /* the fetch reports it */ }
        await this.gate.take(host, rate);
        return true;
    }

    /** GET with redirects followed by hand (up to 3), each hop through the gate and the budget. */
    private async getFollowing(url: string, rate: Rate, o: { timeoutMs: number; maxBytes?: number }): Promise<Response> {
        let target = url;
        for (let hop = 0; ; hop++) {
            const res = await safeFetch(target, { headers: { "User-Agent": CRAWLER_UA } }, { ...o, maxRedirects: 0, session: rate.session });
            const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
            if (!location || hop >= 3) return res;
            target = new URL(location, target).toString();
            if (!(await this.hop(target, rate))) throw new Error("request budget spent");
        }
    }

    /** Fetch a small text file (robots/llms) through the host gate; counts against the run's budget. */
    private async fetchText(url: string, rate: Rate): Promise<{ ok: boolean; status: number; text: string }> {
        if (rate.requests) {
            if (rate.requests.n >= rate.requests.max) return { ok: false, status: 0, text: "" };
            rate.requests.n++;
        }
        let host = url;
        try { host = new URL(url).host; } catch { /* reported as unreachable below */ }
        return politeRequest(this.gate, host, rate, async () => {
            try {
                const res = await this.getFollowing(url, rate, { timeoutMs: 8000 });
                return {
                    ok: res.ok, status: res.status, text: res.ok ? (await res.text()).slice(0, 200_000) : "",
                    retryAfter: retryAfterMs(res.headers.get("retry-after"), Date.now()),
                    rateLimit: rateLimitOf((n) => res.headers.get(n), Date.now()),
                };
            } catch {
                return { ok: false, status: 0, text: "" };
            }
        });
    }

    /** One sitemap file, read whole (up to `maxBytes`) through the host gate; counts against the budget. */
    private fetchSitemap(url: string, rate: Rate, maxBytes = SITEMAP_MAX_BYTES): Promise<{ ok: boolean; status: number; text: string; retryAfter?: number; rateLimit?: RateLimit }> {
        if (rate.requests) {
            if (rate.requests.n >= rate.requests.max) return Promise.resolve({ ok: false, status: 0, text: "" });
            rate.requests.n++;
        }
        let host = url;
        try { host = new URL(url).host; } catch { /* fetched and reported as unreachable below */ }
        return politeRequest(this.gate, host, rate, async () => {
            try {
                const res = await this.getFollowing(url, rate, { timeoutMs: 20_000, maxBytes });
                return {
                    ok: res.ok, status: res.status, text: res.ok ? await res.text() : "",
                    retryAfter: retryAfterMs(res.headers.get("retry-after"), Date.now()),
                    rateLimit: rateLimitOf((n) => res.headers.get(n), Date.now()),
                };
            } catch {
                return { ok: false, status: 0, text: "" };
            }
        });
    }

    /** The sitemap's text, or for an index the text of each child file, fetched one at a time. */
    private async sitemapTexts(url: string, rate: Rate): Promise<string[]> {
        // 50 MB in all across the index and its files, not per file.
        let left = SITEMAP_MAX_BYTES;
        const root = await this.fetchSitemap(url, rate, left);
        left -= Buffer.byteLength(root.text);
        if (!/<sitemapindex/i.test(root.text)) return [root.text];
        const out: string[] = [];
        for (const u of sitemapLocs(root.text).slice(0, SITEMAP_CHILDREN)) {
            if (left <= 0) break;
            const t = (await this.fetchSitemap(u, rate, left)).text;
            left -= Buffer.byteLength(t);
            out.push(t);
        }
        return out;
    }

    /** Check the site-root SEO/AEO files: robots.txt, sitemap.xml, llms.txt. */
    private async rootFiles(site: string, rate: Rate = DEFAULT_RATE) {
        const root = site.endsWith("/") ? site : `${site}/`;
        const [robots, llms] = await Promise.all([this.fetchText(`${root}robots.txt`, rate), this.fetchText(`${root}llms.txt`, rate)]);
        const sitemapFiles = await this.sitemapTexts(`${root}sitemap.xml`, rate);
        const sitemap = { ok: sitemapFiles.some((t) => t), text: sitemapFiles.join("\n") };
        const aiBots = ["gptbot", "perplexitybot", "claudebot", "google-extended", "ccbot", "oai-searchbot"];
        // "blocked" = an AI bot is explicitly disallowed everywhere.
        const blocksAiBots = aiBots.some((b) => new RegExp(`user-agent:\\s*${b}[\\s\\S]*?disallow:\\s*/\\s`, "i").test(robots.text + "\n"));
        const locs = sitemapFiles.flatMap(sitemapLocs);
        return {
            robots: { present: robots.ok, hasSitemapRef: /sitemap:\s*http/i.test(robots.text), blocksAiBots },
            sitemap: { present: sitemap.ok, urls: locs.length },
            llmsTxt: { present: llms.ok },
            locs,
        };
    }

    private parsePage(url: string, html: string, xRobots = "") {
        const meta = (name: string) => {
            const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, "i");
            const tag = html.match(re)?.[0] ?? "";
            return tag.match(/content=["']([^"']*)["']/i)?.[1] ?? "";
        };
        const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim();
        const description = meta("description").trim();
        const canonical = (html.match(/<link[^>]+rel=["']canonical["'][^>]*>/i)?.[0]?.match(/href=["']([^"']*)["']/i)?.[1] ?? "").trim();
        const robots = meta("robots").toLowerCase();
        const viewport = !!meta("viewport");
        const h1 = (html.match(/<h1[\s>]/gi) ?? []).length;
        const ogTitle = !!meta("og:title");
        const ogImage = !!meta("og:image");
        const imgs = html.match(/<img\b[^>]*>/gi) ?? [];
        const imgsNoAlt = imgs.filter((t) => !/\balt=["'][^"']+["']/i.test(t)).length;
        const internalLinks = (html.match(/<a\b[^>]*href=["'](\/[^"']*|[^"':]+:\/\/[^"']*)["']/gi) ?? []).length;
        const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
        const words = (text.match(/\b\w+\b/g) ?? []).length;

        // JSON-LD blocks
        const ldTypes: string[] = [];
        const allNodes: LdNode[] = [];
        let ldValid = true;
        let ldCount = 0;
        const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let m: RegExpExecArray | null;
        while ((m = ldRe.exec(html))) {
            ldCount++;
            try {
                const json = JSON.parse(m[1].trim());
                // Nested nodes count too (FAQPage under mainEntity or hasPart, and so on).
                for (const n of ldNodes(json)) {
                    allNodes.push(n);
                    ([] as unknown[]).concat(n["@type"] as unknown).forEach((t) => ldTypes.push(String(t)));
                }
            } catch {
                ldValid = false;
            }
        }

        const indexable = !robots.includes("noindex") && !xRobots.toLowerCase().includes("noindex");
        return {
            url,
            path: (() => { try { return new URL(url).pathname || "/"; } catch { return url; } })(),
            title, titleLen: title.length,
            description, descLen: description.length,
            canonical: !!canonical,
            canonicalHref: canonical,
            // Self-canonical: resolved against the page's real URL (never the URL it
            // was fetched through), ignoring a trailing slash.
            canonicalSelf: !!canonical && (() => { try { const n = (u: string) => u.replace(/\/+$/, ""); return n(new URL(canonical, url).toString()) === n(url); } catch { return false; } })(),
            indexable, viewport, h1, ogTitle, ogImage,
            imgs: imgs.length, imgsNoAlt, internalLinks, words,
            ldTypes: [...new Set(ldTypes)], ldValid: ldCount === 0 ? true : ldValid, ldCount, entity: entitySignals(allNodes),
        };
    }

    /** The stored crawl. A stale one is served as-is and refreshed in the background;
     *  a first-ever crawl also runs in the background (at one request per second it
     *  takes most of a minute), and only a forced one is awaited. Concurrent callers
     *  share one run. */
    async crawl(workspaceId: string, force = false): Promise<SeoCacheResult> {
        const run = () => this.flight(`crawl:${workspaceId}`, () => this.runCrawl(workspaceId));
        if (force) return run();
        const cached = await this.cache.get<SeoCacheResult>(this.crawlKey(workspaceId));
        if (!cached) {
            void run().catch((e) => this.logger.warn(`first crawl failed: ${e instanceof Error ? e.message : e}`));
            return { hasData: false, reason: (await this.siteUrlFor(workspaceId)) ? "pending" : "no-site" };
        }
        const age = Date.now() - Date.parse(cached.crawledAt ?? "");
        if (!(age < this.CRAWL_TTL_S * 1000)) void run().catch((e) => this.logger.warn(`background crawl failed: ${e instanceof Error ? e.message : e}`));
        return cached;
    }

    /** Crawl the homepage plus pages from Search Console, the sitemap and the CMS's
     *  own mapped page URLs; parse on-page SEO from the 200 responses only. */
    private async runCrawl(workspaceId: string): Promise<SeoCacheResult> {
        const site = await this.siteUrlFor(workspaceId);
        if (!site) return { hasData: false, reason: "no-site" };

        const [{ locs, ...files }, pageMap, mapped] = await Promise.all([
            this.rootFiles(site, await this.sitePages.crawlRate(workspaceId)),
            this.gscDimension(workspaceId, "page"),
            this.sitePages.pages(workspaceId, undefined, false, true).catch(() => [] as SitePages),
        ]);
        // On a capped site a noindexed URL may belong to a page not in `mapped`: its type's URL prefix says it is meant.
        // A pattern that starts with a placeholder has no prefix, so then no unread page is called unexpected.
        const hidden = mapped.total ? (await this.sitePages.pageTypes(workspaceId)).map((t) => (t.schema ?? {}) as { noindexIntended?: unknown; routePattern?: unknown }).filter((s) => s.noindexIntended === true).map((s) => String(s.routePattern ?? "").split("{")[0]) : [];
        const read = new Set(mapped.map((p) => p.path.replace(/(.)\/+$/, "$1")));
        const meant = (path: string) => hidden.some((h) => (h.length > 1 ? path.startsWith(h) : !read.has(path.replace(/(.)\/+$/, "$1"))));
        const gscTop = [...pageMap.entries()].sort((a, b) => b[1].impressions - a[1].impressions).map(([u]) => u).slice(0, 10);
        const seenType = new Set<string>();
        const perType = mapped.filter((p) => !seenType.has(p.typeId) && !!seenType.add(p.typeId)).map((p) => absoluteUrl(site, p.path));
        // Same cap, same agent, same pace. Pages already known to be noindex (marked so by their type) and listing pages are not worth a request;
        // CMS pages are taken across page types, not in id order.
        // Only the types' own noindex marker skips a page: a previous crawl's noindex would hide it from the
        // next one, and the finding would flap every other crawl.
        const known = new Set<string>();
        for (const p of mapped) if (p.noindexIntended) known.add(p.path.replace(/(.)\/+$/, "$1"));
        const worth = (u: string) => { try { const path = new URL(u).pathname.replace(/(.)\/+$/, "$1"); return !known.has(path) && !isListingPath(path); } catch { return false; } };
        const urls = crawlSeeds(site, [gscTop, perType, locs, spreadByType(mapped).map((p) => absoluteUrl(site, p.path))].map((l) => l.filter(worth)), this.CRAWL_MAX);

        // Two in flight at most; the gate spaces them to the workspace's crawl rate.
        const rate = await this.sitePages.crawlRate(workspaceId);
        const fetched = await mapLimit(urls, 2, (u) => this.fetchHtml(u, rate));
        // Non-200 responses are reported, never audited: a 403 or 404 page would
        // otherwise show up as "missing canonical, missing H1".
        // Where the site itself says a page should be found: its sitemap, its
        // navigation (links in the homepage's <nav>/<header>) and search impressions.
        // A noindex only counts against the score when one of these contradicts it
        // and the page's content type does not mark noindex as intended.
        const sitemapPaths = toPaths(locs).slice(0, 20_000);
        const navPaths = [...new Set(toPaths(navHrefs(fetched[0]?.html ?? "")))];
        const signals = { sitemap: new Set(sitemapPaths), nav: new Set(navPaths), impressions: await this.impressionsByPath(workspaceId) };
        const intended = new Set(mapped.filter((p) => p.noindexIntended).map((p) => p.path));
        const pages = fetched
            .filter((f) => f.ok && f.html)
            .map((f) => this.parsePage(f.url, f.html, f.xRobots))
            .map((p) => ({ ...p, noindexUnexpected: !p.indexable && !intended.has(p.path.replace(/(.)\/+$/, "$1")) && !meant(p.path) && !!rankSignal(p.path, signals) }));
        const blocked = fetched.filter((f) => !f.ok).map((f) => ({ url: f.url, status: f.status }));
        const crawledAt = new Date().toISOString();

        if (pages.length === 0) {
            const denied = blocked.some((b) => b.status === 401 || b.status === 403 || b.status === 429);
            const data = { hasData: false, reason: denied ? "blocked" : "unreachable", site, crawledAt, crawled: urls.length, reachable: 0, blocked, userAgent: CRAWLER_UA };
            await this.cache.set(this.crawlKey(workspaceId), data, this.CRAWL_KEEP_S);
            return data;
        }

        // Per-check failure aggregation → AuditIssue list.
        type Check = { id: string; title: string; severity: "critical" | "warning" | "notice"; fixable: boolean; fails: (p: any) => boolean; cat: string };
        const checks: Check[] = [
            { id: "noindex", title: "Noindex on pages that look like they should rank", severity: "critical", fixable: false, cat: "crawl", fails: (p) => p.noindexUnexpected },
            { id: "canonical", title: "Missing canonical tag", severity: "warning", fixable: true, cat: "crawl", fails: (p) => !p.canonical },
            { id: "title-missing", title: "Missing page title", severity: "critical", fixable: true, cat: "onpage", fails: (p) => p.titleLen === 0 },
            { id: "title-len", title: "Title length outside 30–60 chars", severity: "warning", fixable: true, cat: "onpage", fails: (p) => p.titleLen > 0 && (p.titleLen < 30 || p.titleLen > 60) },
            { id: "desc-missing", title: "Missing meta description", severity: "warning", fixable: true, cat: "onpage", fails: (p) => p.descLen === 0 },
            { id: "desc-len", title: "Meta description outside 70–160 chars", severity: "notice", fixable: true, cat: "onpage", fails: (p) => p.descLen > 0 && (p.descLen < 70 || p.descLen > 160) },
            { id: "h1", title: "Page should have exactly one H1", severity: "warning", fixable: true, cat: "onpage", fails: (p) => p.h1 !== 1 },
            { id: "thin", title: "Thin content (under 300 words)", severity: "notice", fixable: false, cat: "onpage", fails: (p) => p.words < 300 },
            { id: "alt", title: "Images missing alt text", severity: "warning", fixable: true, cat: "links", fails: (p) => p.imgsNoAlt > 0 },
            { id: "schema", title: "No structured data (JSON-LD)", severity: "notice", fixable: true, cat: "links", fails: (p) => p.ldTypes.length === 0 },
            { id: "og", title: "Missing Open Graph tags", severity: "notice", fixable: true, cat: "links", fails: (p) => !p.ogTitle || !p.ogImage },
            { id: "viewport", title: "Missing mobile viewport", severity: "critical", fixable: true, cat: "crawl", fails: (p) => !p.viewport },
        ];

        const issuesFor = (cat: string) =>
            checks
                .filter((c) => c.cat === cat)
                .map((c) => ({ id: c.id, title: c.title, severity: c.severity, pages: pages.filter(c.fails).length, fixable: c.fixable }))
                .filter((i) => i.pages > 0);

        const catScore = (cat: string) => {
            const cs = checks.filter((c) => c.cat === cat);
            if (!cs.length) return 100;
            const passRate = cs.reduce((acc, c) => acc + pages.filter((p) => !c.fails(p)).length / pages.length, 0) / cs.length;
            return Math.round(passRate * 100);
        };

        const categories = [
            { id: "crawl", name: "Crawlability & Indexing", icon: "search", score: catScore("crawl"), issues: issuesFor("crawl") },
            { id: "onpage", name: "On-page & Content", icon: "document", score: catScore("onpage"), issues: issuesFor("onpage") },
            { id: "links", name: "Structure & Markup", icon: "link", score: catScore("links"), issues: issuesFor("links") },
        ];
        const overall = Math.round(categories.reduce((a, c) => a + c.score, 0) / categories.length);
        const quickFixes = checks.filter((c) => c.fixable).reduce((acc, c) => acc + pages.filter(c.fails).length, 0);

        const metaRows = pages.map((p, i) => ({
            id: `mt_${i}`,
            path: p.path,
            title: p.title || "(none)",
            titleLen: p.titleLen,
            descLen: p.descLen,
            schema: p.ldTypes.length ? p.ldTypes.join(" + ") : "—",
            issues: [
                p.titleLen === 0 ? "No title" : p.titleLen < 30 ? "Title too short" : p.titleLen > 60 ? "Title too long" : null,
                p.descLen === 0 ? "No description" : p.descLen < 70 ? "Description too short" : p.descLen > 160 ? "Description too long" : null,
                p.h1 !== 1 ? `${p.h1} H1 tags` : null,
            ].filter(Boolean),
        }));

        const RICH = ["BlogPosting", "Article", "FAQPage", "Product", "Recipe", "HowTo", "Event", "Review", "BreadcrumbList"];
        const jsonLdRows = pages.map((p, i) => ({
            id: `ld_${i}`,
            path: p.path,
            type: p.ldTypes.length ? p.ldTypes.join(" + ") : "—",
            valid: p.ldValid,
            richResult: p.ldTypes.some((t) => RICH.includes(t)),
        }));

        const indexablePages = pages.filter((p) => p.indexable).length;
        const noindexUnexpected = pages.filter((p) => p.noindexUnexpected).length;
        const hiddenOnPurpose = pages.length - indexablePages - noindexUnexpected;
        const withSchema = pages.filter((p) => p.ldTypes.length > 0).length;
        const mobileOk = pages.filter((p) => p.viewport).length;
        const schemaTypes = [...new Set(pages.flatMap((p) => p.ldTypes))];
        const siteChecks = [
            { id: "indexing", label: "Indexing", icon: "search", value: `${indexablePages} of ${pages.length} pages${hiddenOnPurpose ? `, ${hiddenOnPurpose} hidden on purpose` : ""}`, score: Math.round(((pages.length - noindexUnexpected) / pages.length) * 100) },
            { id: "mobile", label: "Mobile usability", icon: "chart", value: mobileOk === pages.length ? "No issues found" : `${pages.length - mobileOk} pages affected`, score: Math.round((mobileOk / pages.length) * 100) },
            { id: "schema", label: "Structured data", icon: "document", value: `${schemaTypes.length} types deployed`, score: Math.round((withSchema / pages.length) * 100) },
        ];

        // Real coverage tiles (replaces the old sample "Search Console coverage" card).
        const withCanonical = pages.filter((p) => p.canonical).length;
        const withSocial = pages.filter((p) => p.ogTitle && p.ogImage).length;
        const thin = pages.filter((p) => p.words < 300).length;
        const tone = (ok: boolean) => (ok ? "good" : "warning");
        const coverage = [
            { id: "indexable", count: indexablePages, type: "Indexable pages", status: noindexUnexpected === 0 ? "good" : "error" },
            { id: "canonical", count: withCanonical, type: "With canonical tag", status: tone(withCanonical === pages.length) },
            { id: "schema", count: withSchema, type: "With structured data", status: tone(withSchema > 0) },
            { id: "noschema", count: pages.length - withSchema, type: "Missing schema", status: tone(pages.length - withSchema === 0) },
            { id: "social", count: withSocial, type: "With social tags", status: tone(withSocial === pages.length) },
            { id: "thin", count: thin, type: "Thin content pages", status: tone(thin === 0) },
        ];

        const linksByPath: Record<string, string[]> = Object.fromEntries(fetched.filter((f) => f.ok && f.html).map((f) => [new URL(f.url).pathname.replace(/(.)\/+$/, "$1") || "/", [...linkedPaths([f.html], new URL(site).host)]]));
        const data = {
            hasData: true,
            site,
            crawledAt,
            readiness: readiness(pages, linksByPath, files.sitemap.present ? files.sitemap.urls : null, new URL(site).host),
            crawled: pages.length,
            attempted: urls.length,
            blocked, // URLs that did not return 200, with their status ("blocked: 403")
            sitemapPaths,
            navPaths,
            // Internal links each crawled page really renders, so layout links count (headless sites).
            linksByPath,
            userAgent: CRAWLER_UA,
            overall,
            quickFixes,
            categories,
            metaRows,
            jsonLdRows,
            siteChecks,
            coverage,
            files, // robots.txt / sitemap.xml / llms.txt presence + signals
        };
        await this.cache.set(this.crawlKey(workspaceId), data, this.CRAWL_KEEP_S);
        return data;
    }

    /** One PageSpeed Insights run. Never throws: a failure is a result with `error`. */
    private async runPsi(url: string, strategy: "mobile" | "desktop", key: string): Promise<PsiResult> {
        const failed = (error: string, needsKey = false): PsiResult => ({ url, strategy, fetchedAt: new Date().toISOString(), performance: null, vitals: [], opportunities: [], error, needsKey });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.PSI_TIMEOUT_MS);
        try {
            const res = await fetch(psiUrl(url, strategy, key), { signal: controller.signal });
            if (!res.ok) return failed(`psi-${res.status}`, res.status === 429 && !key);
            return parsePsi(url, strategy, await res.json());
        } catch (e) {
            this.logger.warn(`PSI ${strategy} ${url} failed: ${e instanceof Error ? e.message : e}`);
            return failed(controller.signal.aborted ? "psi-timeout" : "psi-error");
        } finally {
            clearTimeout(timer);
        }
    }

    /** Run PageSpeed for the homepage and one page per page type, mobile and
     *  desktop, and store each result (failures too, so the reason is shown and a
     *  failing run is not retried on every page load). */
    async refreshVitals(workspaceId: string): Promise<void> {
        const site = await this.siteUrlFor(workspaceId);
        if (!site) return;
        this.psiRunning.add(workspaceId);
        try {
            const key = await this.connectorKey(workspaceId, "pagespeed");
            const mapped = await this.sitePages.pages(workspaceId, undefined, false, true).catch(() => []);
            const seenType = new Set<string>();
            const perType = mapped.filter((p) => !seenType.has(p.typeId) && !!seenType.add(p.typeId)).map((p) => absoluteUrl(site, p.path));
            const urls = crawlSeeds(site, [perType], this.PSI_MAX_URLS);
            const runs = urls.flatMap((url) => (["mobile", "desktop"] as const).map((strategy) => ({ url, strategy })));
            const results = await mapLimit(runs, 2, (r) => this.runPsi(r.url, r.strategy, key));
            const targets = results.map((r) => `${r.strategy}:${r.url}`);
            for (const [i, r] of results.entries()) {
                const data = { url: r.url, contentHash: "", live: r as unknown as object, score: r.performance, lastCheckedAt: new Date() };
                await this.prisma.pageAudit.upsert({
                    where: { workspaceId_target_task: { workspaceId, target: targets[i], task: "psi" } },
                    create: { workspaceId, target: targets[i], task: "psi", ...data },
                    update: data,
                });
            }
            await this.prisma.pageAudit.deleteMany({ where: { workspaceId, task: "psi", target: { notIn: targets } } });
        } finally {
            this.psiRunning.delete(workspaceId);
        }
    }

    /** Core Web Vitals from the stored PageSpeed runs (per URL, mobile and desktop).
     *  Never calls PageSpeed on the request path: a missing, day-old or forced read
     *  starts a background run and returns what is stored. The headline metrics are
     *  the homepage on mobile. */
    async vitals(workspaceId: string, force = false): Promise<SeoCacheResult> {
        const site = await this.siteUrlFor(workspaceId);
        if (!site) return { hasData: false, reason: "no-site" };

        const rows = await this.prisma.pageAudit.findMany({ where: { workspaceId, task: "psi" }, orderBy: { target: "asc" } });
        const newest = Math.max(0, ...rows.map((r) => r.lastCheckedAt.getTime()));
        if (force || Date.now() - newest > this.PSI_TTL_MS) {
            this.psiRunning.add(workspaceId);
            void this.flight(`psi:${workspaceId}`, () => this.refreshVitals(workspaceId)).catch((e) => {
                this.psiRunning.delete(workspaceId);
                this.logger.warn(`PageSpeed refresh failed: ${e instanceof Error ? e.message : e}`);
            });
        }
        const refreshing = this.psiRunning.has(workspaceId);
        const results = rows.map((r) => r.live as unknown as PsiResult).filter(Boolean);
        const path = (u: string) => { try { return new URL(u).pathname || "/"; } catch { return u; } };
        const pages = results.map((r) => ({ url: r.url, path: path(r.url), strategy: r.strategy, performance: r.performance, vitals: r.vitals, fetchedAt: r.fetchedAt, error: r.error ? psiReason(r.error, r.needsKey) : undefined }));
        const ok = results.filter((r) => !r.error);
        const home = ok.find((r) => path(r.url) === "/" && r.strategy === "mobile") ?? ok[0];
        if (!home) {
            const err = results.find((r) => r.error);
            const needsKey = results.some((r) => r.needsKey);
            const reason = err?.error ?? "pending";
            return { hasData: false, reason, message: psiReason(reason, needsKey), needsKey, refreshing, pages };
        }
        return {
            hasData: true,
            source: home.vitals.some((v) => v.source === "field" && v.status !== "none") ? "field" : "lab",
            tested: { url: home.url, strategy: home.strategy },
            fetchedAt: home.fetchedAt,
            performance: home.performance,
            vitals: home.vitals,
            opportunities: home.opportunities,
            pages,
            refreshing,
        };
    }

    // ─── BYO-key SEO connectors (PageSpeed, keyword data) ───────────────────

    private async connectorIntegration(workspaceId: string, provider: ConnectorProvider) {
        return this.prisma.integration.findFirst({ where: { workspaceId, type: IntegrationType.SEO_TOOL, provider } });
    }
    private async connectorKey(workspaceId: string, provider: ConnectorProvider) {
        const i = await this.connectorIntegration(workspaceId, provider);
        return i?.encryptedSecret ? decryptSecret(i.encryptedSecret) : "";
    }

    /** Status of the optional SEO data connectors (for the settings UI). */
    async connectors(workspaceId: string) {
        const rows = await this.prisma.integration.findMany({ where: { workspaceId, type: IntegrationType.SEO_TOOL } });
        const find = (p: string) => rows.find((r) => r.provider === p);
        const ps = find("pagespeed");
        const kw = find("keyword_data");
        const aeo = find("aeo_analytics");
        const bl = find("backlinks");
        // PageSpeed works without a key until Google's shared quota runs out; say so
        // when a stored run was refused for that reason.
        const psi = await this.prisma.pageAudit.findMany({ where: { workspaceId, task: "psi" }, select: { live: true, lastCheckedAt: true } });
        const needsKey = !ps && psi.some((r) => (r.live as { needsKey?: boolean } | null)?.needsKey);
        const lastRun = psi.length ? new Date(Math.max(...psi.map((r) => r.lastCheckedAt.getTime()))).toISOString() : null;
        return {
            // The public site the crawler and PageSpeed run against (null = not set).
            site: await this.siteUrlFor(workspaceId),
            pagespeed: { connected: !!ps, needsKey, lastRun },
            keyword: { connected: !!kw, config: (kw?.config ?? null) as any },
            aeo: { connected: !!aeo, config: (aeo?.config ?? null) as any },
            backlinks: { connected: !!bl, config: (bl?.config ?? null) as any },
        };
    }

    /** Connect / re-connect a BYO-key SEO data provider. */
    async connectConnector(
        workspaceId: string,
        userId: string,
        provider: ConnectorProvider,
        input: { key?: string; login?: string; password?: string; baseUrl?: string; preset?: string; fieldMap?: any },
    ) {
        let secret = input.key ?? "";
        if ((provider === "keyword_data" || provider === "backlinks") && (input.preset === "dataforseo" || (input.login && input.password))) {
            // DataForSEO uses HTTP Basic login:password.
            secret = Buffer.from(`${input.login ?? ""}:${input.password ?? ""}`).toString("base64");
        }
        if (!secret) throw new BadRequestException("A key (or login + password) is required.");
        const usesBaseUrl = provider === "keyword_data" || provider === "aeo_analytics" || provider === "backlinks";
        const config = usesBaseUrl
            ? { preset: input.preset ?? "custom", baseUrl: input.baseUrl ?? "", fieldMap: input.fieldMap ?? null }
            : {};
        const label =
            provider === "pagespeed"
                ? "PageSpeed Insights"
                : provider === "keyword_data"
                  ? "Keyword data"
                  : provider === "backlinks"
                    ? "Backlinks data"
                    : "AEO analytics";
        const existing = await this.connectorIntegration(workspaceId, provider);
        const data = {
            type: IntegrationType.SEO_TOOL,
            provider,
            label,
            config,
            encryptedSecret: encryptSecret(secret),
            status: "CONNECTED" as const,
            lastCheckedAt: new Date(),
            createdById: userId,
        };
        const saved = existing
            ? await this.prisma.integration.update({ where: { id: existing.id }, data })
            : await this.prisma.integration.create({ data: { workspaceId, ...data } });
        // A new PageSpeed key: re-run now rather than waiting for the daily refresh.
        if (provider === "pagespeed") void this.vitals(workspaceId, true).catch(() => undefined);
        return { ok: true, id: saved.id };
    }

    async disconnectConnector(workspaceId: string, provider: ConnectorProvider) {
        const i = await this.connectorIntegration(workspaceId, provider);
        if (i) await this.prisma.integration.delete({ where: { id: i.id } });
        return { ok: true };
    }

    /**
     * Keyword volume/difficulty via the connected provider. Generic by design:
     * a DataForSEO preset, plus a "custom" mode (base URL + JSON field map).
     */
    async keywordResearch(workspaceId: string, terms: string[]) {
        const integ = await this.connectorIntegration(workspaceId, "keyword_data");
        if (!integ) return { hasData: false, reason: "not-connected", keywords: [] };
        const secret = integ.encryptedSecret ? decryptSecret(integ.encryptedSecret) : "";
        const cfg = (integ.config ?? {}) as { preset?: string; baseUrl?: string; fieldMap?: any };
        const clean = [...new Set(terms.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
        if (!clean.length) return { hasData: true, keywords: [] };

        try {
            if (cfg.preset === "dataforseo") {
                const res = await fetch("https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live", {
                    method: "POST",
                    headers: { Authorization: `Basic ${secret}`, "Content-Type": "application/json" },
                    body: JSON.stringify([{ keywords: clean, location_code: 2840, language_code: "en" }]),
                });
                const data = (await res.json().catch(() => null)) as any;
                if (!res.ok) throw new Error(data?.status_message ?? `DataForSEO HTTP ${res.status}`);
                const items = data?.tasks?.[0]?.result ?? [];
                const keywords = items.map((r: any) => ({
                    keyword: r.keyword,
                    volume: r.search_volume ?? 0,
                    difficulty: r.competition_index ?? null,
                    cpc: r.cpc ?? null,
                }));
                return { hasData: true, keywords };
            }
            if (cfg.preset === "serper") {
                // Serper is a SERP API → keyword IDEAS (related + people-also-ask), not volume.
                const ideas = new Set<string>();
                const perTerm = await Promise.all(
                    clean.slice(0, 10).map(async (q) => {
                        const res = await fetch("https://google.serper.dev/search", {
                            method: "POST",
                            headers: { "X-API-KEY": secret, "Content-Type": "application/json" },
                            body: JSON.stringify({ q }),
                        });
                        if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
                        return (await res.json().catch(() => null)) as any;
                    }),
                );
                for (const d of perTerm) {
                    (d?.relatedSearches ?? []).forEach((r: any) => r?.query && ideas.add(String(r.query)));
                    (d?.peopleAlsoAsk ?? []).forEach((r: any) => r?.question && ideas.add(String(r.question)));
                }
                // Serper gives no volume/difficulty; return keyword ideas (volume null).
                const keywords = [...ideas].slice(0, 50).map((k) => ({ keyword: k, volume: null, difficulty: null, cpc: null }));
                return { hasData: true, kind: "ideas", keywords };
            }
            // Custom provider: GET baseUrl?keywords=... ; map fields via cfg.fieldMap.
            const url = `${(cfg.baseUrl ?? "").replace(/\/+$/, "")}?keywords=${encodeURIComponent(clean.join(","))}`;
            const res = await safeFetch(url, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} }, { timeoutMs: 10_000 });
            const data = (await res.json().catch(() => null)) as any;
            if (!res.ok) throw new Error(`Keyword API HTTP ${res.status}`);
            const map = cfg.fieldMap ?? { list: "results", keyword: "keyword", volume: "volume", difficulty: "difficulty" };
            const list: any[] = (map.list ? data?.[map.list] : data) ?? [];
            const keywords = list.map((r) => ({
                keyword: r[map.keyword],
                volume: Number(r[map.volume] ?? 0),
                difficulty: r[map.difficulty] ?? null,
                cpc: r[map.cpc] ?? null,
            }));
            return { hasData: true, keywords };
        } catch (e) {
            return { hasData: false, reason: e instanceof Error ? e.message : "lookup-failed", keywords: [] };
        }
    }

    // ─── AEO: AI-answer visibility probe (uses connected AI providers) ───────

    private readonly AEO_SEP = String.fromCharCode(1);

    /** Brand label from the homepage <title> (brand is usually the last segment) / domain. */
    private async aeoBrand(workspaceId: string) {
        const site = await this.siteUrlFor(workspaceId);
        let host = "";
        try {
            host = site ? new URL(site).hostname.replace(/^www\./, "") : "";
        } catch {
            host = "";
        }
        const crawl = await this.crawl(workspaceId).catch(() => null);
        const home = (crawl?.metaRows ?? []).find((m: any) => m.path === "/");
        const segs = (home?.title ?? "").split(/[|–•·»\-]/).map((s: string) => s.trim()).filter(Boolean);
        const brand = (segs.length ? segs[segs.length - 1] : "") || host.split(".")[0];
        return { host, brand };
    }

    /** Live AI-referral traffic per platform, from the GA4 source sync. */
    private async aeoReferral(workspaceId: string) {
        const rows = await this.prisma.metricSnapshot.findMany({ where: { workspaceId, source: "ga4", dimension: "ai_referral" } });
        return rows
            .map((r) => ({ platform: r.dimensionValue ?? "Unknown", sessions: Math.round(r.value) }))
            .filter((r) => r.sessions > 0)
            .sort((a, b) => b.sessions - a.sessions);
    }

    /** Landing pages of sessions that came from AI assistants (GA4 sync). */
    private async aeoLanding(workspaceId: string) {
        const rows = await this.prisma.metricSnapshot.findMany({ where: { workspaceId, source: "ga4", dimension: "ai_landing" } });
        return rows
            .map((r) => ({ path: r.dimensionValue ?? "", sessions: Math.round(r.value) }))
            .filter((r) => r.path && r.sessions > 0)
            .sort((a, b) => b.sessions - a.sessions);
    }

    /**
     * Fetch AEO data from a connected dedicated provider (Profound/Peec/custom).
     * Expects a canonical JSON shape: { engines:[{name,share,citedQueries,totalQueries}],
     * matrix:[{query,cells:[{engine,timesCited,runs}]}], referral:[{platform,sessions}] }.
     * Returns null on any failure so we fall back to the probe.
     */
    private async fetchAeoProvider(workspaceId: string) {
        const integ = await this.connectorIntegration(workspaceId, "aeo_analytics");
        if (!integ) return null;
        const key = integ.encryptedSecret ? decryptSecret(integ.encryptedSecret) : "";
        const cfg = (integ.config ?? {}) as { baseUrl?: string };
        const site = await this.siteUrlFor(workspaceId);
        let host = "";
        try {
            host = site ? new URL(site).hostname.replace(/^www\./, "") : "";
        } catch {
            host = "";
        }
        if (!cfg.baseUrl) return { hasData: false, source: "provider", provider: integ.label, reason: "no-base-url" };
        try {
            const url = `${cfg.baseUrl.replace(/\/+$/, "")}?domain=${encodeURIComponent(host)}`;
            const res = await safeFetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {} }, { timeoutMs: 10_000 });
            const data = (await res.json().catch(() => null)) as any;
            if (!res.ok || !data) return { hasData: false, source: "provider", provider: integ.label, reason: `provider-${res.status}` };
            return {
                hasData: true,
                source: "provider",
                provider: integ.label,
                brand: data.brand ?? host,
                engines: data.engines ?? [],
                matrix: data.matrix ?? [],
                referral: data.referral ?? (await this.aeoReferral(workspaceId)),
                landing: await this.aeoLanding(workspaceId),
                score: data.score ?? 0,
            };
        } catch {
            return { hasData: false, source: "provider", provider: integ.label, reason: "provider-error" };
        }
    }

    /** Assemble the AEO view. Prefers a connected AEO analytics provider; else uses
     *  the persisted multi-engine probe history + GA4 referral. */
    async aeoGet(workspaceId: string) {
        // A dedicated AEO analytics provider, if connected, replaces the probe.
        const fromProvider = await this.fetchAeoProvider(workspaceId);
        if (fromProvider?.hasData) return fromProvider;

        const rows = await this.prisma.metricSnapshot.findMany({ where: { workspaceId, source: "aeo", dimension: "query_engine" } });
        const referral = await this.aeoReferral(workspaceId);
        const landing = await this.aeoLanding(workspaceId);
        if (rows.length === 0) {
            return { hasData: false, reason: fromProvider ? "provider-error" : "not-run", providerConnected: !!fromProvider, referral, landing };
        }

        const pair = new Map<string, { query: string; engine: string; runs: number; timesCited: number }>();
        for (const r of rows) {
            const dv = r.dimensionValue ?? "";
            const i = dv.indexOf(this.AEO_SEP);
            if (i < 0) continue;
            const cur = pair.get(dv) ?? { query: dv.slice(0, i), engine: dv.slice(i + 1), runs: 0, timesCited: 0 };
            cur.runs += 1;
            cur.timesCited += r.value >= 1 ? 1 : 0;
            pair.set(dv, cur);
        }
        const queries = [...new Set([...pair.values()].map((p) => p.query))];
        const engines = [...new Set([...pair.values()].map((p) => p.engine))];
        const matrix = queries.map((query) => ({
            query,
            cells: engines.map((engine) => {
                const p = pair.get(`${query}${this.AEO_SEP}${engine}`);
                return { engine, runs: p?.runs ?? 0, timesCited: p?.timesCited ?? 0 };
            }),
        }));
        // Friendly platform names for the engines a connected provider represents.
        const PLATFORM: Record<string, string> = {
            openai: "ChatGPT",
            anthropic: "Claude",
            google: "Gemini",
            gemini: "Gemini",
            perplexity: "Perplexity",
            groq: "Groq",
            mistral: "Mistral",
            xai: "Grok",
            deepseek: "DeepSeek",
            cohere: "Cohere",
            openrouter: "OpenRouter",
        };
        const engineStats = engines.map((engine) => {
            const cells = [...pair.values()].filter((p) => p.engine === engine);
            const citedQueries = cells.filter((c) => c.timesCited > 0).length;
            const runs = Math.max(0, ...cells.map((c) => c.runs));
            return { id: engine, name: PLATFORM[engine] ?? engine, citedQueries, totalQueries: queries.length, runs, share: queries.length ? Math.round((citedQueries / queries.length) * 100) : 0 };
        });
        const score = engineStats.length ? Math.max(...engineStats.map((e) => e.share)) : 0;
        const { brand } = await this.aeoBrand(workspaceId);
        return { hasData: true, brand, engines: engineStats, matrix, referral, landing, score };
    }

    /** Probe EVERY connected AI provider with the site's top queries; persist per
     *  (query, engine) so we accumulate "cited N of M runs" over time. */
    async aeoProbe(workspaceId: string, userId: string) {
        const { host, brand } = await this.aeoBrand(workspaceId);
        const queryMap = await this.gscDimension(workspaceId, "query");
        const prompts = [...queryMap.entries()].sort((a, b) => b[1].impressions - a[1].impressions).slice(0, 6).map(([q]) => q);
        if (!prompts.length || (!host && !brand)) return { hasData: false, reason: "no-data" };

        const providers = await this.prisma.integration.findMany({ where: { workspaceId, type: IntegrationType.AI_PROVIDER, status: "CONNECTED" } });
        if (!providers.length) return { hasData: false, reason: "no-provider" };

        const detect = (text: string) => {
            const t = text.toLowerCase();
            return (host && t.includes(host)) || (brand.length > 2 && t.includes(brand.toLowerCase()));
        };

        const now = new Date();
        const snapshots: any[] = [];
        for (const provider of providers) {
            for (const prompt of prompts) {
                let cited = false;
                try {
                    const res = await this.ai.generate(workspaceId, userId, {
                        feature: "seo.aeo_probe",
                        provider: provider.provider,
                        system: "You are a helpful assistant. Recommend specific businesses/brands and their websites for the user's query. Be concise.",
                        prompt: `Someone searches: "${prompt}". Which businesses or websites would you recommend, and why?`,
                        temperature: 0.5,
                        maxTokens: 400,
                    });
                    cited = detect(res.text);
                } catch {
                    cited = false;
                }
                snapshots.push({
                    workspaceId,
                    source: "aeo",
                    metric: "cited",
                    dimension: "query_engine",
                    dimensionValue: `${prompt}${this.AEO_SEP}${provider.provider}`,
                    value: cited ? 1 : 0,
                    date: now,
                });
            }
        }
        if (snapshots.length) await this.prisma.metricSnapshot.createMany({ data: snapshots });
        return this.aeoGet(workspaceId);
    }

    // ─── Generate site-root files (llms.txt / robots.txt / sitemap.xml) ─────

    /** Generate a recommended root file for review/copy/upload. sitemap+robots are
     *  deterministic; llms.txt is AI-written from the crawled pages. */
    async generateFile(workspaceId: string, userId: string, kind: "llms" | "robots" | "sitemap") {
        const site = await this.siteUrlFor(workspaceId);
        if (!site) return { ok: false, reason: "no-site" };
        const root = site.endsWith("/") ? site : `${site}/`;
        const crawl = await this.crawl(workspaceId).catch(() => null);
        const pages: { path: string; title: string }[] = (crawl?.metaRows ?? []).map((m: any) => ({ path: m.path, title: m.title }));
        const urls = [...new Set([root, ...pages.map((p) => `${root.replace(/\/$/, "")}${p.path}`)])];

        if (kind === "sitemap") {
            const body = urls.map((u) => `  <url>\n    <loc>${u}</loc>\n  </url>`).join("\n");
            const content = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
            return { ok: true, kind, filename: "sitemap.xml", content };
        }
        if (kind === "robots") {
            const content = `# robots.txt for ${root}\nUser-agent: *\nAllow: /\n\n# AI crawlers (allow citation in AI answers)\nUser-agent: GPTBot\nAllow: /\nUser-agent: PerplexityBot\nAllow: /\nUser-agent: Google-Extended\nAllow: /\n\nSitemap: ${root}sitemap.xml\n`;
            return { ok: true, kind, filename: "robots.txt", content };
        }
        // llms.txt — AI-written per the emerging spec (title, summary, key links).
        const list = pages.slice(0, 25).map((p) => `- ${p.path} — ${p.title}`).join("\n");
        const res = await this.ai.generate(workspaceId, userId, {
            feature: "seo.llms_txt",
            system: "You write llms.txt files (the emerging standard that tells AI assistants what a site is about). Output Markdown only: an H1 site name, a one-line '>' summary, then a '## Key pages' list of the most useful links as Markdown links with a short description each. No preamble, no code fences.",
            prompt: `Site root: ${root}\nPages (path — title):\n${list || "(homepage only)"}\n\nWrite the llms.txt for this site.`,
            temperature: 0.4,
            maxTokens: 700,
        });
        return { ok: true, kind, filename: "llms.txt", content: res.text.trim(), provider: res.provider, model: res.model };
    }
}
