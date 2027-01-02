import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { Request } from "express";
import { ContentStatus, Prisma } from "@flowcms/db";
import { PERMISSIONS, tidyEntryData } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { CacheService } from "../cache/cache.service";
import { JobsService, type JobHelpers, type JobRow } from "../jobs/jobs.service";
import { WebhooksService, type WebhookEvent } from "../webhooks/webhooks.service";
import { AuditService } from "../audit/audit.service";
import { PluginsService } from "../plugins/plugins.service";
import { assertWritable } from "../prisma/rollback-guard";
import { lockedWrites } from "../common/db-gate";
import { oneAtATime } from "../common/heavy-gate";
import { storedTokenName } from "../common/actor";
import { requestContext } from "../common/request-context";
import { stripNul } from "../common/strip-nul";
import { utc } from "../common/utc";
import { ContentEntriesService } from "./content-entries.service";
import { PublicQueryService } from "./public-query.service";
import { APPROVAL_PORT, type ApprovalPort } from "./approval.port";
import { fieldsOf, validateEntryData } from "./entry-validation";
import { keepStoredShape } from "./component-shape";
import { refIds } from "./relation-sync.service";
import { assertLocale, assertValidSlug } from "./slug-rules";
import { draftDiff } from "./draft-diff";
import { placeholdersIn, resolvePlaceholders, slugFromPattern } from "./slug-pattern";
import { tokenScopeAllows } from "./agent-scope";

export type BulkToken = { id: string; name: string; workspaceId: string; scopes?: unknown; createdById?: string | null };
export type BulkAction = "upsert" | "publish";
type BulkJob = { id: string; workspaceId: string; tokenId: string; contentTypeId: string; action: string; approve: boolean; locale: string };

const JOB = "content.agentBulk";
/** Entries worked on in one transaction. Each takes at most two advisory locks, and
 *  Postgres has room for a few thousand at once. */
const BATCH = 250;
const ANALYZE_FIRST = 1_000;
const ANALYZE_EVERY = 20_000;
/** ...and this much stored or sent JSON (as text, its size once read), because a batch is
 *  held several times over: rows, versions, activity and the statements that write them. */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Batches worked at once (each on its own connection), and their data all together. */
const PARALLEL = Math.max(1, Number(process.env.BULK_PARALLEL) || 2);
const WINDOW_BYTES = 8 * 1024 * 1024;
const STAGE_ROWS = 1_000;
const MAX_LINE = 10 * 1024 * 1024; // the limit of a single-entry request
const MAX_REQUEST = 4 * 1024 * 1024 * 1024; // unpacked
const MAX_ITEMS = 5_000_000;
/** Slugs and ids listed in the one webhook; the rest are read from the job's items. */
const WEBHOOK_LIST = 5_000;
const KEEP_DAYS = 14;
const VERSION_RETENTION = 50;

/** `mine` is set by `fromJob` only: publish it only if no one else's unpublished work is on the entry. */
type Line = { id?: string; slug?: string; title?: string; data?: Record<string, unknown>; ifHash?: string; mine?: boolean };
type Item = { seq: bigint; ref: string; payload: Line };
type Row = { id: string; slug: string | null; status: ContentStatus; data: Record<string, unknown>; draftData: Record<string, unknown> | null; hash: string; vnum: number; others: boolean };
type Done = {
    seq: string;
    outcome: "created" | "updated" | "published" | "unchanged" | "skipped" | "failed";
    error?: string;
    entryId?: string;
    slug?: string | null;
    prevStatus?: string;
    versionBefore?: number | null;
    versionAfter?: number | null;
};

/** Key order must not make the same content look changed (Postgres reorders jsonb keys). */
export const canonical = (v: unknown): string =>
    Array.isArray(v)
        ? `[${v.map(canonical).join(",")}]`
        : v && typeof v === "object"
          ? `{${Object.keys(v as object)
                .sort()
                .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
                .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
                .join(",")}}`
          : (JSON.stringify(v) ?? "null");

const newId = () => `c${randomUUID().replace(/-/g, "")}`;
const json = (v: unknown) => JSON.stringify(v);
const titleOf = (data: Record<string, unknown>) => (typeof data.title === "string" ? data.title : "Untitled");

const patternOf = (schema: unknown) => {
    const p = (schema as { slugPattern?: unknown } | null)?.slugPattern;
    return typeof p === "string" ? p.trim() : "";
};

/** One line of an upload, checked. Returns the key that names its entry. On a type that builds
 *  its slugs (`patterned`), a line to create needs neither: the slug comes from its data. */
export function parseLine(text: string, action: BulkAction, patterned = false): { ref: string; line: Line } {
    let line: Line;
    try {
        line = stripNul(JSON.parse(text)) as Line;
    } catch {
        throw new Error("not valid JSON");
    }
    if (!line || typeof line !== "object" || Array.isArray(line)) throw new Error("not a JSON object");
    const allowed = action === "upsert" ? ["id", "slug", "title", "data", "ifHash"] : ["id", "slug", "ifHash"];
    const extra = Object.keys(line).find((k) => !allowed.includes(k));
    if (extra) throw new Error(`unknown key "${extra}"`);
    for (const k of ["id", "slug", "title", "ifHash"] as const) if (line[k] !== undefined && typeof line[k] !== "string") throw new Error(`"${k}" must be text`);
    if (line.data !== undefined && (typeof line.data !== "object" || line.data === null || Array.isArray(line.data))) throw new Error(`"data" must be an object`);
    if (!line.id && !line.slug) {
        if (action !== "upsert" || !patterned) throw new Error(`each line needs a "slug" or an "id"`);
        return { ref: `h:${createHash("sha256").update(canonical(line)).digest("hex")}`, line };
    }
    return { ref: line.id ? `i:${line.id}` : `s:${line.slug}`, line };
}

/** The lines of an NDJSON stream, read no faster than they are used. */
async function* lines(source: Readable): AsyncGenerator<string> {
    let rest: Buffer[] = [];
    let held = 0;
    let total = 0;
    for await (const chunk of source as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > MAX_REQUEST) throw new BadRequestException("This upload is too large: send it in several parts.");
        let from = 0;
        for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
            yield Buffer.concat([...rest, chunk.subarray(from, at)]).toString("utf8");
            rest = [];
            held = 0;
            from = at + 1;
        }
        if (from < chunk.length) {
            rest.push(chunk.subarray(from));
            held += chunk.length - from;
            if (held > MAX_LINE) throw new BadRequestException("A line is over 10 MB.");
        }
    }
    if (rest.length) yield Buffer.concat(rest).toString("utf8");
}

/** The database being away, busy or in a deadlock: nothing is wrong with the item, so it is not
 *  marked failed and starting the job again picks it up. */
export function isTransient(e: unknown): boolean {
    const { code, message = "" } = (e ?? {}) as { code?: string; message?: string };
    return /^(P1001|P1002|P1008|P1017|P2024|P2028|P2034)$/.test(code ?? "") || /deadlock detected|could not serialize|40P01|40001|57P0\d|53\d00|terminating connection|Connection (terminated|refused|closed)|Can't reach database|Transaction already closed|ECONNRESET|lock timeout|statement timeout/i.test(message);
}

/** Why an item failed, naming the field when validation stopped it. */
function reason(e: unknown): string {
    const r = (e as { getResponse?: () => unknown }).getResponse?.() as { errors?: Record<string, string>; issues?: { text: string }[] } | undefined;
    if (r?.issues?.length) return r.issues[0].text;
    const [field, msg] = Object.entries(r?.errors ?? {})[0] ?? [];
    if (field) return `${field}: ${msg}`;
    return e instanceof Error ? e.message : "Failed";
}

/** The rows one batch writes, collected and then sent in one statement per table. */
class Writes {
    creates: { id: string; slug: string; data: unknown }[] = [];
    changes: { id: string; data?: unknown; draft?: unknown; slug?: string }[] = [];
    publishes: string[] = [];
    versions: { id: string; entryId: string; data: unknown; status: string; n: number; label: string; note: string; actor: string | null }[] = [];
    constructor(private readonly actor: string) {}
    activity: { id: string; entryId: string; action: string; title: string; slug: string | null; before: number | null; after: number; metadata: unknown }[] = [];
    relinked: string[] = [];
    relations: { id: string; fromId: string; fromField: string; toId: string; ord: number }[] = [];
    results: Done[] = [];

    /** A new version on top. An entry that had none first keeps what it held, so it can be put back. */
    version(r: Row, data: unknown, status: string, label: string, note: string) {
        let before = r.vnum;
        if (!before) {
            before = 1;
            this.versions.push({ id: newId(), entryId: r.id, data: r.draftData ?? r.data, status: r.status, n: 1, label: r.status === "PUBLISHED" && !r.draftData ? "published" : "draft", note: "before bulk job", actor: null });
        }
        this.versions.push({ id: newId(), entryId: r.id, data, status, n: before + 1, label, note, actor: this.actor });
        return { before, after: before + 1 };
    }

    link(entryId: string, forward: string[], data: Record<string, unknown>) {
        if (!forward.length) return;
        this.relinked.push(entryId);
        for (const name of forward) refIds(data[name]).forEach((toId, ord) => this.relations.push({ id: newId(), fromId: entryId, fromField: name, toId, ord }));
    }
}

/**
 * Bulk create/update and bulk publish for API tokens, made for very large sets:
 * the items are streamed into a staging table, then a background job works them
 * in batches with set-based writes. Each entry follows the rules of the
 * single-entry routes (scopes, validation, a live page's edit going to its draft,
 * approvals, versions, activity log). No mail at all, no review request and no
 * per-entry webhook: one webhook per event when the job ends, and one in-app
 * notification.
 * Running a job again only does what is left.
 */
@Injectable()
export class BulkService implements OnModuleInit {
    private readonly logger = new Logger(BulkService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly jobs: JobsService,
        private readonly entries: ContentEntriesService,
        private readonly query: PublicQueryService,
        private readonly webhooks: WebhooksService,
        private readonly cache: CacheService,
        private readonly plugins: PluginsService,
        private readonly audit: AuditService,
        @Optional() @Inject(APPROVAL_PORT) private readonly approvals?: ApprovalPort,
    ) {}

    onModuleInit() {
        // Scripts publish thousands at a time: these jobs never mail anyone, done or failed.
        this.jobs.register(JOB, (job, helpers) => this.run(job, helpers), { email: false });
    }

    private require(token: BulkToken, permission: string) {
        if (!tokenScopeAllows(token.scopes, permission)) throw new ForbiddenException(`This token is not authorized for '${permission}'.`);
    }

    /** What a job needs before any item is looked at; each item is checked again for create or update. */
    private requireFor(token: BulkToken, action: string, approve: boolean) {
        if (action === "publish") {
            this.require(token, PERMISSIONS.CONTENT_PUBLISH);
            // Marking an entry Approved is a status change, as a single PATCH: it needs update too.
            if (approve) this.require(token, PERMISSIONS.CONTENT_UPDATE);
        } else if (!tokenScopeAllows(token.scopes, PERMISSIONS.CONTENT_CREATE)) this.require(token, PERMISSIONS.CONTENT_UPDATE);
    }

    private async find(token: BulkToken, id: string) {
        const found = await this.prisma.bulkImport.findFirst({ where: { id, workspaceId: token.workspaceId } });
        if (!found) throw new NotFoundException("Bulk job not found.");
        return found;
    }

    async create(token: BulkToken, input: { type: string; action: BulkAction; locale?: string; fromJob?: string; approve?: boolean; includeOthers?: boolean }) {
        const approve = input.action === "publish" && !!input.approve;
        this.requireFor(token, input.action, approve);
        const type = await this.query.resolveType(token.workspaceId, input.type);
        if (input.locale) assertLocale(input.locale, (await this.prisma.workspace.findUnique({ where: { id: token.workspaceId }, select: { locales: true } }))?.locales);
        const source = input.fromJob ? await this.find(token, input.fromJob) : null;
        if (source && (input.action !== "publish" || source.contentTypeId !== type.id || source.status === "RUNNING")) {
            throw new BadRequestException("`fromJob` publishes what a finished upload of the same type wrote.");
        }
        await this.prisma.bulkImport.deleteMany({ where: { workspaceId: token.workspaceId, status: { not: "RUNNING" }, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
        const job = await this.prisma.bulkImport.create({
            data: { workspaceId: token.workspaceId, tokenId: token.id, contentTypeId: type.id, action: input.action, approve, locale: input.locale ?? "en" },
        });
        // Entries listed by id, each only as the upload left it: one edited since is skipped, and
        // so is one holding unpublished work of someone else's unless `includeOthers`.
        const items = source
            ? await this.prisma.$executeRaw`
                INSERT INTO "BulkItem" ("importId", "ref", "payload")
                SELECT ${job.id}, 'i:' || "entryId", jsonb_build_object('id', "entryId", 'ifHash', "hash", 'mine', ${!input.includeOthers}::boolean) FROM "BulkItem"
                WHERE "importId" = ${source.id} AND "outcome" IN ('created', 'updated', 'unchanged') ORDER BY "seq"
                ON CONFLICT DO NOTHING`
            : 0;
        return { id: job.id, status: job.status, items };
    }

    /** Stage one part of an upload: NDJSON, optionally gzipped. Sending a part again is harmless. */
    async upload(token: BulkToken, id: string, req: Request) {
        const job = await this.find(token, id);
        this.requireFor(token, job.action, job.approve);
        if (job.tokenId !== token.id) throw new ForbiddenException("A job is filled and run by the token that made it.");
        if (job.status === "RUNNING") throw new ConflictException("This job is running. Wait for it to finish before adding to it.");
        if (!/ndjson|octet-stream/.test(req.headers["content-type"] ?? "")) throw new BadRequestException("Send the items as application/x-ndjson, one JSON object a line.");
        let source: Readable = req;
        if (req.headers["content-encoding"] === "gzip") {
            const unzip = createGunzip();
            req.on("error", (e) => unzip.destroy(e));
            source = req.pipe(unzip);
        }
        const before = await this.prisma.bulkItem.count({ where: { importId: id } });
        const patterned = !!patternOf((await this.prisma.contentType.findFirstOrThrow({ where: { id: job.contentTypeId }, select: { schema: true } })).schema);
        const batch = new Map<string, Line>();
        const errors: { line: number; error: string }[] = [];
        let n = 0;
        let bytes = 0;
        let received = 0;
        let rejected = 0;
        const flush = async () => {
            if (!batch.size) return;
            const rows = [...batch].map(([ref, payload]) => ({ ref, payload }));
            // An item already done stays done: only a failed, skipped or waiting one takes the new copy.
            await this.prisma.$executeRaw`
                INSERT INTO "BulkItem" ("importId", "ref", "payload")
                SELECT ${id}, x."ref", x."payload" FROM jsonb_to_recordset(${json(rows)}::jsonb) AS x("ref" text, "payload" jsonb)
                ON CONFLICT ("importId", "ref") DO UPDATE SET "payload" = excluded."payload", "outcome" = NULL, "error" = NULL
                WHERE "BulkItem"."outcome" IS NULL OR "BulkItem"."outcome" IN ('failed', 'skipped')`;
            batch.clear();
            bytes = 0;
        };
        try {
            for await (const text of lines(source)) {
                n++;
                if (!text.trim()) continue;
                if (before + received >= MAX_ITEMS) throw new BadRequestException(`A job takes at most ${MAX_ITEMS} items.`);
                try {
                    const { ref, line } = parseLine(text, job.action as BulkAction, patterned);
                    batch.set(ref, line);
                    received++;
                    bytes += text.length;
                } catch (e) {
                    rejected++;
                    if (errors.length < 100) errors.push({ line: n, error: (e as Error).message });
                }
                if (batch.size >= STAGE_ROWS || bytes >= BATCH_BYTES) await flush();
            }
            await flush();
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code?.startsWith("Z_")) throw new BadRequestException("The gzip data is damaged or cut off. Send this part again.");
            throw e;
        }
        return { received, rejected, errors, items: await this.prisma.bulkItem.count({ where: { importId: id } }) };
    }

    /** Start the job, or carry on one that stopped (a restart, a failure). */
    async start(token: BulkToken, id: string) {
        const job = await this.find(token, id);
        this.requireFor(token, job.action, job.approve);
        if (job.tokenId !== token.id) throw new ForbiddenException("A job is filled and run by the token that made it.");
        // Its activity is recorded under the token; its job history under the token's creator.
        if (!token.createdById) throw new ForbiddenException("This token has no associated user. Recreate it from a signed-in account to run bulk jobs.");
        assertWritable();
        const total = await this.prisma.bulkItem.count({ where: { importId: id, outcome: null } });
        if (!total) {
            if (await this.active(token.workspaceId, job.jobId)) return { id, jobId: job.jobId, pending: 0 };
            // A run that stopped before telling the webhook does it now.
            await this.announce(job);
            await this.prisma.bulkImport.update({ where: { id }, data: { status: "DONE", finishedAt: job.finishedAt ?? new Date() } });
            return { id, jobId: job.jobId, pending: 0 };
        }
        const label = `${job.action === "publish" ? "Publish" : "Upload"} ${total} pages (API)`;
        const queued = await this.jobs.enqueueExclusive(token.workspaceId, token.createdById, JOB, label, { importId: id }, total, { low: true }, { types: [JOB] });
        if (!queued) throw new ConflictException("Another bulk job is running in this workspace.");
        await this.prisma.bulkImport.updateMany({ where: { id }, data: { jobId: queued.id, error: null } });
        // Only if the job has not already finished.
        await this.prisma.$executeRaw`UPDATE "BulkImport" b SET "status" = 'RUNNING' FROM "Job" j WHERE b."id" = ${id} AND j."id" = ${queued.id} AND j."status" IN ('QUEUED', 'RUNNING')`;
        return { id, jobId: queued.id, pending: total };
    }

    private async active(workspaceId: string, jobId: string | null) {
        if (!jobId) return false;
        await this.jobs.hasActive(workspaceId, [JOB]); // marks a long-silent job failed
        return !!(await this.prisma.job.count({ where: { id: jobId, status: { in: ["QUEUED", "RUNNING"] } } }));
    }

    async status(token: BulkToken, id: string) {
        this.require(token, PERMISSIONS.CONTENT_READ);
        let job = await this.find(token, id);
        // Still running until its job is: the next one can't start before that.
        if (await this.active(token.workspaceId, job.jobId)) job = { ...job, status: "RUNNING" };
        else if (job.status === "RUNNING") {
            // A job whose process stopped is no longer running: say so, so it can be started again.
            job = await this.find(token, id);
            if (job.status === "RUNNING") job = { ...job, status: "FAILED", error: "Stopped before it finished. Start it again to carry on." };
        }
        const groups = await this.prisma.bulkItem.groupBy({ by: ["outcome"], where: { importId: id }, _count: true });
        const counts = Object.fromEntries(groups.map((g) => [g.outcome ?? "pending", g._count]));
        return { id, action: job.action, status: job.status, error: job.error, jobId: job.jobId, total: groups.reduce((n, g) => n + g._count, 0), counts, finishedAt: job.finishedAt };
    }

    /** What each item did, oldest first; page with `after` = the last `seq` read. */
    async items(token: BulkToken, id: string, opts: { after?: string; outcome?: string; limit?: string }) {
        this.require(token, PERMISSIONS.CONTENT_READ);
        await this.find(token, id);
        const limit = Math.min(Math.max(Number(opts.limit) || 1_000, 1), 5_000);
        const after = /^\d+$/.test(opts.after ?? "") ? BigInt(opts.after!) : BigInt(0);
        const rows = await this.prisma.bulkItem.findMany({
            where: { importId: id, seq: { gt: after }, ...(opts.outcome ? { outcome: opts.outcome } : {}) },
            orderBy: { seq: "asc" },
            take: limit,
            select: { seq: true, outcome: true, error: true, entryId: true, slug: true, prevStatus: true, versionBefore: true, versionAfter: true, hash: true },
        });
        return { items: rows.map((r) => ({ ...r, seq: String(r.seq) })), next: rows.length === limit ? String(rows[rows.length - 1].seq) : null };
    }

    /** Compare what the job wrote with what the entries hold now. */
    async verify(token: BulkToken, id: string) {
        this.require(token, PERMISSIONS.CONTENT_READ);
        await this.find(token, id);
        const [r] = await this.prisma.$queryRaw<Record<string, bigint>[]>`
            SELECT count(*) AS "written",
                   count(*) FILTER (WHERE md5(COALESCE(e."draftData", e."data")::text) = i."hash") AS "matching",
                   count(*) FILTER (WHERE md5(COALESCE(e."draftData", e."data")::text) <> i."hash") AS "changedSince",
                   count(*) FILTER (WHERE e."id" IS NULL) AS "missing",
                   count(*) FILTER (WHERE e."status" = 'PUBLISHED' AND e."draftData" IS NULL) AS "live",
                   count(*) FILTER (WHERE e."status" = 'PUBLISHED' AND e."draftData" IS NOT NULL) AS "liveWithPendingDraft",
                   count(*) FILTER (WHERE e."status" <> 'PUBLISHED') AS "notPublished"
            FROM "BulkItem" i LEFT JOIN "ContentEntry" e ON e."id" = i."entryId" AND e."workspaceId" = ${token.workspaceId}
            WHERE i."importId" = ${id} AND i."outcome" IN ('created', 'updated', 'published', 'unchanged')`;
        const notWritten = await this.prisma.bulkItem.count({ where: { importId: id, OR: [{ outcome: null }, { outcome: { in: ["failed", "skipped"] } }] } });
        return { ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])), notWritten };
    }

    // ── The background job ────────────────────────────────────────────────────

    private async run(row: JobRow, helpers: JobHelpers) {
        const { importId } = row.payload as { importId: string };
        const job = await this.prisma.bulkImport.findFirstOrThrow({ where: { id: importId, workspaceId: row.workspaceId } });
        const token = await this.prisma.apiToken.findUniqueOrThrow({ where: { id: job.tokenId } });
        await this.prisma.bulkImport.update({ where: { id: importId }, data: { status: "RUNNING" } });
        // Who the activity log and versions name, as for the token's own requests.
        const context = { apiToken: token, headers: {} } as unknown as Request;
        try {
            return await requestContext.run(context, () => this.work(job, helpers));
        } catch (e) {
            await this.prisma.bulkImport.update({ where: { id: importId }, data: { status: "FAILED", error: e instanceof Error ? e.message.slice(0, 500) : "Failed" } });
            // What was committed before the failure is live: the site still hears of it.
            await requestContext.run(context, () => this.announce(job)).catch(() => undefined);
            throw e;
        }
    }

    /** Fresh statistics on what is looked up by, without reading the entries' data. */
    private async analyze(sql: string) {
        await this.prisma.$executeRawUnsafe(sql).catch((e: Error) => this.logger.warn(`ANALYZE failed: ${e.message.slice(0, 200)}`));
    }

    private async work(job: BulkJob, helpers: JobHelpers) {
        let done = 0;
        let failed = 0;
        let analyzed = 0;
        // The staging table was just filled.
        await this.analyze(`ANALYZE "BulkItem"`);
        for (let after = BigInt(0); ; ) {
            // Read again each batch: a revoked or narrowed token stops the job.
            const token = await this.prisma.apiToken.findUnique({ where: { id: job.tokenId } });
            if (!token || token.revokedAt || (token.expiresAt && token.expiresAt < new Date()) || (token.type !== "AGENT" && token.type !== "ADMIN")) {
                throw new Error("The token was revoked or has expired.");
            }
            this.requireFor(token, job.action, job.approve);
            assertWritable();
            // A few batches side by side: the database does most of the work, and can do
            // several at once. The window as a whole is capped by rows and bytes.
            const sizes = await this.prisma.$queryRaw<{ seq: bigint; bytes: number }[]>`
                SELECT i."seq", (COALESCE(octet_length(i."payload"::text), 0) + COALESCE(octet_length(e."data"::text), 0) + COALESCE(octet_length(e."draftData"::text), 0))::int AS "bytes"
                FROM (SELECT * FROM "BulkItem" WHERE "importId" = ${job.id} AND "outcome" IS NULL AND "seq" > ${after} ORDER BY "seq" LIMIT ${BATCH * PARALLEL}) i
                LEFT JOIN LATERAL (
                    SELECT "data", "draftData" FROM "ContentEntry" WHERE "id" = i."payload"->>'id'
                    UNION ALL
                    SELECT "data", "draftData" FROM "ContentEntry"
                    WHERE "workspaceId" = ${job.workspaceId} AND "contentTypeId" || '' = ${job.contentTypeId} AND "locale" || '' = ${job.locale} AND "slug" = i."payload"->>'slug'
                    LIMIT 1
                ) e ON true
                ORDER BY i."seq"`;
            if (!sizes.length) break;
            let bytes = 0;
            let total = 0;
            const groups: bigint[][] = [[]];
            for (const s of sizes) {
                let group = groups[groups.length - 1];
                if (group.length && (group.length >= BATCH || bytes + s.bytes > BATCH_BYTES)) {
                    if (groups.length >= PARALLEL || total + s.bytes > WINDOW_BYTES) break;
                    groups.push((group = []));
                    bytes = 0;
                }
                group.push(s.seq);
                bytes += s.bytes;
                total += s.bytes;
                after = s.seq;
            }
            const results = await oneAtATime(async () => {
                const all = await Promise.allSettled(
                    groups.map((seqs) => this.safely(job, token, seqs)),
                );
                // Every batch has finished before a failure is passed on.
                return all.flatMap((r) => {
                    if (r.status === "rejected") throw r.reason;
                    return r.value;
                });
            });
            for (const r of results) {
                if (r.outcome === "failed") failed++;
                else done++;
            }
            await helpers.progress(done, failed);
            // Early once, while a new type still looks empty to the database.
            if (done + failed - analyzed >= (analyzed ? ANALYZE_EVERY : ANALYZE_FIRST)) {
                analyzed = done + failed;
                await this.analyze(`ANALYZE (SKIP_LOCKED) "ContentEntry" ("workspaceId", "contentTypeId", "locale", "slug")`);
            }
        }
        // DONE comes last: whoever sees it may start the next job.
        const counts = await this.announce(job);
        await this.prisma.bulkImport.update({ where: { id: job.id }, data: { status: "DONE", finishedAt: new Date() } });
        const summary = `${job.action === "publish" ? "Published" : "Wrote"} ${done} page${done === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
        return { summary, result: { done, failed, counts, importId: job.id } };
    }

    /** One batch in one transaction. If that fails, its items go one by one, so one bad item costs only itself. */
    private async safely(job: BulkJob, token: BulkToken, seqs: bigint[]): Promise<Done[]> {
        try {
            return await this.batch(job, token, seqs);
        } catch (e) {
            if (seqs.length > 1) {
                this.logger.warn(`Bulk batch failed, trying its items one by one: ${(e as Error).message.slice(0, 300)}`);
                const out: Done[] = [];
                for (const seq of seqs) out.push(...(await this.safely(job, token, [seq])));
                return out;
            }
            // Left waiting: the job stops, and starting it again takes this item up.
            if (isTransient(e)) throw e;
            const done: Done = { seq: String(seqs[0]), outcome: "failed", error: (e as Error).message.slice(0, 500) };
            await this.mark(this.prisma, [done]);
            return [done];
        }
    }

    private async batch(job: BulkJob, token: BulkToken, seqs: bigint[]): Promise<Done[]> {
        const ws = job.workspaceId;
        const type = await this.prisma.contentType.findFirstOrThrow({ where: { id: job.contentTypeId, workspaceId: ws }, select: { id: true, apiId: true, schema: true } });
        const fields = fieldsOf(type.schema);
        const pattern = patternOf(type.schema);
        const patternKeys = placeholdersIn(pattern);
        // The reference fields the slug reads ("service" of "{service.slug}-{city.slug}").
        const slugRefs = [...new Set(patternKeys.filter((k) => k.includes(".")).map((k) => k.split(".")[0]))];
        const components = await this.entries.componentMap(ws);
        const rules = await this.entries.rulesOf(type.schema);
        const hooks = await this.plugins.beforeSaveFor(ws);
        const reverse = fields.filter((f) => f.type === "Reference" && !!f.mappedByField).map((f) => f.name);
        const forward = fields.filter((f) => f.type === "Reference" && !f.mappedByField).map((f) => f.name);
        const actor = storedTokenName(token.name);
        const canCreate = tokenScopeAllows(token.scopes, PERMISSIONS.CONTENT_CREATE);
        const canUpdate = tokenScopeAllows(token.scopes, PERMISSIONS.CONTENT_UPDATE);
        // Approval depends only on the status an entry is in: ask once for each.
        const asked = new Map<string, Promise<string | null>>();
        const blocked = (id: string, status: string) => {
            let hit = asked.get(status);
            if (!hit) {
                hit = this.approvals
                    ? this.approvals.assertCanPublish(ws, { id, status }, "PUBLISHED").then(
                          () => null,
                          (e: Error) => {
                              if (isTransient(e)) throw e;
                              return e.message;
                          },
                      )
                    : Promise.resolve(null);
                asked.set(status, hit);
            }
            return hit;
        };
        return lockedWrites.run(() =>
            this.prisma.$transaction(
                async (tx) => {
                    // Taken inside the transaction: a second run of the same job passes over what this one holds.
                    const items = await tx.$queryRaw<Item[]>`
                        SELECT "seq", "ref", "payload" FROM "BulkItem"
                        WHERE "seq" IN (SELECT t::bigint FROM jsonb_array_elements_text(${json(seqs.map(String))}::jsonb) t) AND "outcome" IS NULL
                        ORDER BY "seq" FOR UPDATE SKIP LOCKED`;
                    if (!items.length) return [];
                    // Entries the slugs are made of, looked up together.
                    const linked = new Map<string, { slug: string | null; title: string } | null>();
                    const want = [...new Set(items.flatMap((i) => slugRefs.flatMap((name) => refIds(i.payload.data?.[name]))))];
                    if (want.length) for (const e of await tx.contentEntry.findMany({ where: { workspaceId: ws, id: { in: want } }, select: { id: true, slug: true, title: true } })) linked.set(e.id, { slug: e.slug, title: e.title ?? "Untitled" });
                    /** The slug the type's pattern gives this data, as the single-entry routes build it; "" while a part is missing. */
                    const built = async (data: Record<string, unknown>) =>
                        slugFromPattern(
                            pattern,
                            await resolvePlaceholders(fields, data, patternKeys, async (id) => {
                                if (!linked.has(id)) {
                                    const e = await tx.contentEntry.findFirst({ where: { id, workspaceId: ws }, select: { slug: true, title: true } });
                                    linked.set(id, e ? { slug: e.slug, title: e.title ?? "Untitled" } : null);
                                }
                                return linked.get(id)!;
                            }),
                        );
                    const builtBySeq = new Map<bigint, string>();
                    if (pattern && job.action === "upsert") {
                        for (const i of items) {
                            const p = i.payload;
                            if (!p.id) builtBySeq.set(i.seq, await built({ ...p.data, ...(p.title !== undefined ? { title: p.title } : {}) }));
                        }
                    }
                    const slugs = items.flatMap((i) => (i.payload.id ? [] : [i.payload.slug, builtBySeq.get(i.seq)].filter((s): s is string => !!s)));
                    const ids = items.flatMap((i) => (i.payload.id ? [i.payload.id] : []));
                    // The same per-slug and per-entry locks the single-entry routes take, each set in one order.
                    const lock = async (keys: string[]) => {
                        if (keys.length) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(k)) FROM (SELECT k FROM jsonb_array_elements_text(${json(keys)}::jsonb) AS t(k) ORDER BY k) s`;
                    };
                    if (job.action === "upsert") await lock(slugs.map((s) => `slug:${ws}:${type.id}:${job.locale}:${s.trim()}`));
                    // `|| ''` keeps the type and locale out of the index choice: on a new or fast-growing
                    // type the statistics say it is nearly empty, and its index would be walked whole.
                    const found = await tx.$queryRaw<{ id: string; slug: string | null; locale: string; status: string }[]>`
                        SELECT "id", "slug", "locale", "status"::text AS "status" FROM "ContentEntry"
                        WHERE "id" IN (SELECT jsonb_array_elements_text(${json(ids)}::jsonb)) AND "workspaceId" = ${ws} AND "contentTypeId" || '' = ${type.id}
                        UNION
                        SELECT "id", "slug", "locale", "status"::text FROM "ContentEntry"
                        WHERE "workspaceId" = ${ws} AND "slug" IN (SELECT jsonb_array_elements_text(${json(slugs)}::jsonb))
                          AND "contentTypeId" || '' = ${type.id} AND "locale" || '' = ${job.locale}`;
                    await lock(found.map((f) => `entry:${f.id}`));
                    const foundIds = json(found.map((f) => f.id));
                    // The rows are locked first (an unpublish doesn't take the locks above) and read
                    // afterwards, so what is read is what this batch writes over.
                    await tx.$executeRaw`SELECT "id" FROM "ContentEntry" WHERE "id" IN (SELECT jsonb_array_elements_text(${foundIds}::jsonb)) ORDER BY "id" FOR NO KEY UPDATE`;
                    const rows = await tx.$queryRaw<Row[]>`
                        SELECT e."id", e."slug", e."status"::text AS "status", e."data", e."draftData", md5(COALESCE(e."draftData", e."data")::text) AS "hash",
                               COALESCE((SELECT max(v."versionNumber") FROM "ContentVersion" v WHERE v."entryId" = e."id"), 0)::int AS "vnum",
                               -- Someone else's work since it last went live (or no history to tell by).
                               (NOT EXISTS (SELECT 1 FROM "ContentVersion" v WHERE v."entryId" = e."id")
                                OR EXISTS (SELECT 1 FROM "ContentVersion" v WHERE v."entryId" = e."id" AND v."actorName" IS DISTINCT FROM ${actor}
                                           AND v."versionNumber" > COALESCE((SELECT max(p."versionNumber") FROM "ContentVersion" p WHERE p."entryId" = e."id" AND p."label" = 'published'), 0))) AS "others"
                        FROM "ContentEntry" e WHERE e."id" IN (SELECT jsonb_array_elements_text(${foundIds}::jsonb))`;
                    const byId = new Map(rows.map((r) => [r.id, r]));
                    const bySlug = new Map<string, Row[]>();
                    for (const f of found) {
                        const r = byId.get(f.id);
                        if (r && f.slug && f.locale === job.locale) bySlug.set(f.slug, [...(bySlug.get(f.slug) ?? []), r]);
                    }

                    const looked = new Set(slugs);
                    // Slugs this batch has given out, beside the ones already stored.
                    const claimed = new Set<string>();
                    /** As the single-entry routes: `base`, or else base-01, base-02, ... past every page but this one. */
                    const freeSlug = async (base: string, excludeId?: string) => {
                        // Looked up above, under its lock: no need to ask again.
                        if (looked.has(base) && !claimed.has(base) && (bySlug.get(base) ?? []).every((r) => r.id === excludeId)) return base;
                        for (let n = 0, many = 1; ; n += many, many = n < 20 ? 20 : 1_000) {
                            const names = Array.from({ length: many }, (_, i) => (n + i === 0 ? base : `${base}-${String(n + i).padStart(2, "0")}`));
                            const taken = await tx.$queryRaw<{ slug: string }[]>`
                                SELECT "slug" FROM "ContentEntry"
                                WHERE "workspaceId" = ${ws} AND "slug" IN (SELECT jsonb_array_elements_text(${json(names)}::jsonb))
                                  AND "contentTypeId" || '' = ${type.id} AND "locale" || '' = ${job.locale} AND "id" <> ${excludeId ?? ""}`;
                            const used = new Set(taken.map((t) => t.slug));
                            const free = names.find((s) => !used.has(s) && !claimed.has(s));
                            if (free) return free;
                        }
                    };
                    const w = new Writes(actor);
                    const wasLive = new Set(found.filter((f) => f.status === "PUBLISHED").map((f) => f.id));
                    const touched = new Set<string>();
                    for (const item of items) {
                        const p = item.payload;
                        const seq = String(item.seq);
                        try {
                            // Without an id or slug, a line is the page its data builds the slug of.
                            const own = builtBySeq.get(item.seq) ?? "";
                            const name = p.slug ?? own;
                            const matches = p.id ? (byId.has(p.id) ? [byId.get(p.id)!] : []) : (bySlug.get(name) ?? []);
                            if (matches.length > 1) throw new Error("several entries have this slug: name it by id");
                            const r = matches[0] as Row | undefined;
                            const at = r ? { seq, entryId: r.id, slug: r.slug, prevStatus: r.status } : { seq };
                            const same = (): Done => ({ ...at, outcome: "unchanged", versionBefore: r!.vnum, versionAfter: r!.vnum });
                            if (r && touched.has(r.id)) {
                                w.results.push({ ...at, outcome: "skipped", error: "named twice" });
                                continue;
                            }
                            if (r) touched.add(r.id);
                            if (r && p.ifHash && p.ifHash !== r.hash) {
                                w.results.push({ ...at, outcome: "skipped", error: "changed since it was read (ifHash)" });
                                continue;
                            }

                            if (p.id && p.slug !== undefined && r && p.slug !== r.slug) throw new Error("the slug is not this entry's: a slug is changed with the single-entry route");

                            if (job.action === "publish") {
                                if (!r) throw new Error("Entry not found.");
                                if (r.status !== "PUBLISHED" && wasLive.has(r.id)) {
                                    w.results.push({ ...at, outcome: "skipped", error: "unpublished while this job was running" });
                                    continue;
                                }
                                if (r.status === "PUBLISHED" && !r.draftData) {
                                    w.results.push(same());
                                    continue;
                                }
                                if (p.mine && r.others) {
                                    w.results.push({ ...at, outcome: "skipped", error: "holds a draft or pending edit made by someone else (includeOthers publishes it)" });
                                    continue;
                                }
                                const live = r.draftData ?? r.data;
                                validateEntryData(fields, live, { enforceRequired: true, slug: r.slug, components, rules });
                                // Approval holds back a first publish, as on the single-entry route. With
                                // `approve` the entry is marked Approved first, with no review request: what a
                                // publish-scoped token may already do by PATCHing the status.
                                if (!r.draftData) {
                                    const no = job.approve ? null : await blocked(r.id, r.status);
                                    if (no) throw new Error(no);
                                }
                                const approving = job.approve && (r.draftData ? true : r.status !== "APPROVED");
                                if (approving) w.activity.push({ id: newId(), entryId: r.id, action: "content.approve", title: titleOf(live), slug: r.slug, before: r.vnum || null, after: r.vnum || 1, metadata: { from: r.status, bulk: job.id } });
                                const v = w.version(r, live, "PUBLISHED", "published", "bulk publish");
                                w.publishes.push(r.id);
                                if (r.draftData) w.link(r.id, forward, live);
                                w.activity.push({ id: newId(), entryId: r.id, action: "content.publish", title: titleOf(live), slug: r.slug, ...v, metadata: { from: r.status, to: "PUBLISHED", bulk: job.id, ...(r.draftData ? { draftPublished: true, changes: draftDiff(r.data, r.draftData) } : {}) } });
                                w.results.push({ ...at, outcome: "published", versionBefore: v.before, versionAfter: v.after });
                                continue;
                            }

                            if (!r && p.id) throw new Error("Entry not found.");
                            if (r ? !canUpdate : !canCreate) throw new Error(`This token is not authorized for '${r ? PERMISSIONS.CONTENT_UPDATE : PERMISSIONS.CONTENT_CREATE}'.`);
                            // A built slug ignores what is sent, as on the single-entry routes.
                            let slug = r ? r.slug : p.slug!;
                            if (pattern && !r) {
                                if (!own) throw new Error("a value the slug is built from is missing");
                                if (p.slug && p.slug !== own) throw new Error(`this type builds its slug: this page would be "${own}"`);
                                if (claimed.has(own)) {
                                    w.results.push({ seq, slug: own, outcome: "skipped", error: "named twice" });
                                    continue;
                                }
                                slug = own;
                            }
                            let incoming: Record<string, unknown> = { ...(p.data ?? {}) };
                            if (reverse.some((name) => name in incoming)) throw new Error("a linked-back list is set from the other type");
                            if (pattern) delete incoming.slug;
                            else if (typeof incoming.slug === "string" && incoming.slug !== slug) throw new Error("a slug is changed with the single-entry route");
                            if (!r) assertValidSlug(slug!);
                            // A pending edit is the working copy. On a page that isn't live the result
                            // goes to `data`, as by PATCH, so no draft is left beside it.
                            const base = r ? (r.draftData ?? r.data) : {};
                            // A page found by its built slug alone must really be that page.
                            if (pattern && r && !p.id && !p.slug && (await built(base)) !== own) throw new Error(`the slug "${own}" belongs to a page built from other values: name it by id`);
                            if (r) incoming = keepStoredShape(fields, base, incoming);
                            let next: Record<string, unknown> = { ...base, ...incoming };
                            if (p.title !== undefined) next.title = p.title;
                            else if (!r && !(typeof next.title === "string" && next.title.trim())) throw new Error("a new page needs a title");
                            if (r && canonical(next) === canonical(base)) {
                                w.results.push(same());
                                continue;
                            }
                            if (rules && rules.tidy !== false) next = tidyEntryData(rules, fields, components, next).data;
                            validateEntryData(fields, next, { enforceRequired: false, slug, components, rules });
                            next = hooks({ data: next, title: String(next.title ?? ""), status: r ? r.status : "DRAFT" });
                            this.entries.syncMetaTitle(next, r ? base : undefined);
                            const made = pattern ? await built(next) : "";
                            if (!r) {
                                if (pattern) {
                                    // Tidying or a save hook may have changed a part of it.
                                    if (!made) throw new Error("a value the slug is built from is missing");
                                    slug = await freeSlug(made);
                                    claimed.add(slug);
                                }
                                const id = newId();
                                w.creates.push({ id, slug: slug!, data: next });
                                w.versions.push({ id: newId(), entryId: id, data: next, status: "DRAFT", n: 1, label: "draft", note: "created", actor });
                                w.activity.push({ id: newId(), entryId: id, action: "content.create", title: titleOf(next), slug: slug!, before: null, after: 1, metadata: { bulk: job.id } });
                                w.link(id, forward, next);
                                w.results.push({ seq, outcome: "created", entryId: id, slug, versionBefore: null, versionAfter: 1 });
                                continue;
                            }
                            if (canonical(next) === canonical(base)) {
                                w.results.push(same());
                                continue;
                            }
                            const isLive = r.status === "PUBLISHED";
                            // A changed part of the slug moves the page, as a single PATCH does.
                            const moved = made ? await freeSlug(made, r.id) : r.slug;
                            if (moved) claimed.add(moved);
                            const v = w.version(r, next, r.status, "draft", "bulk update");
                            w.changes.push({ id: r.id, ...(isLive ? { draft: next } : { data: next }), ...(moved !== r.slug ? { slug: moved! } : {}) });
                            if (moved !== r.slug) w.activity.push({ id: newId(), entryId: r.id, action: "content.slug_change", title: titleOf(next), slug: moved, ...v, metadata: { bulk: job.id, changes: [{ path: "slug", before: r.slug, after: moved }] } });
                            if (!isLive) w.link(r.id, forward, next);
                            w.activity.push({ id: newId(), entryId: r.id, action: "content.edit", title: titleOf(next), slug: moved, ...v, metadata: { bulk: job.id, changes: draftDiff(base, next), ...(isLive ? { draft: true } : {}) } });
                            touched.add(r.id);
                            w.results.push({ ...at, slug: moved, outcome: "updated", versionBefore: v.before, versionAfter: v.after });
                        } catch (e) {
                            if (isTransient(e)) throw e;
                            w.results.push({ seq, outcome: "failed", error: reason(e), slug: p.slug, entryId: p.id });
                        }
                    }

                    const now = utc(new Date());
                    if (w.creates.length) {
                        await tx.$executeRaw`
                            INSERT INTO "ContentEntry" ("id", "workspaceId", "contentTypeId", "data", "slug", "locale", "status", "createdAt", "updatedAt")
                            SELECT x."id", ${ws}, ${type.id}, x."data", x."slug", ${job.locale}, 'DRAFT', ${now}, ${now}
                            FROM jsonb_to_recordset(${json(w.creates)}::jsonb) AS x("id" text, "slug" text, "data" jsonb)`;
                    }
                    if (w.changes.length) {
                        await tx.$executeRaw`
                            UPDATE "ContentEntry" e SET
                                "slug" = COALESCE(x."slug", e."slug"),
                                "data" = COALESCE(x."data", e."data"),
                                "draftData" = x."draft",
                                "draftApproved" = false,
                                "updatedAt" = ${now}
                            FROM jsonb_to_recordset(${json(w.changes)}::jsonb) AS x("id" text, "data" jsonb, "draft" jsonb, "slug" text)
                            WHERE e."id" = x."id"`;
                    }
                    if (w.publishes.length) {
                        await tx.$executeRaw`
                            UPDATE "ContentEntry" SET
                                "data" = COALESCE("draftData", "data"), "draftData" = NULL, "draftApproved" = false,
                                "status" = 'PUBLISHED', "publishedAt" = ${now},
                                "firstPublishedAt" = COALESCE("firstPublishedAt", "publishedAt", ${now}),
                                "scheduledAt" = NULL, "updatedAt" = ${now}
                            WHERE "id" IN (SELECT jsonb_array_elements_text(${json(w.publishes)}::jsonb))`;
                    }
                    if (w.versions.length) {
                        await tx.$executeRaw`
                            INSERT INTO "ContentVersion" ("id", "entryId", "data", "status", "versionNumber", "actorName", "label", "note", "createdAt", "updatedAt")
                            SELECT x."id", x."entryId", x."data", x."status"::"ContentStatus", x."n", x."actor", x."label", x."note", ${now}, ${now}
                            FROM jsonb_to_recordset(${json(w.versions)}::jsonb) AS x("id" text, "entryId" text, "data" jsonb, "status" text, "n" int, "label" text, "note" text, "actor" text)`;
                        const old = w.versions.filter((v) => v.n > VERSION_RETENTION).map((v) => ({ id: v.entryId, cut: v.n - VERSION_RETENTION }));
                        if (old.length) await tx.$executeRaw`DELETE FROM "ContentVersion" v USING jsonb_to_recordset(${json(old)}::jsonb) AS x("id" text, "cut" int) WHERE v."entryId" = x."id" AND v."versionNumber" <= x."cut"`;
                    }
                    if (w.relinked.length) {
                        await tx.$executeRaw`DELETE FROM "EntryRelation" WHERE "fromId" IN (SELECT jsonb_array_elements_text(${json(w.relinked)}::jsonb))`;
                        if (w.relations.length) {
                            await tx.$executeRaw`
                                INSERT INTO "EntryRelation" ("id", "workspaceId", "fromId", "fromField", "fromTypeId", "toId", "order", "createdAt")
                                SELECT x."id", ${ws}, x."fromId", x."fromField", ${type.id}, x."toId", x."ord", ${now}
                                FROM jsonb_to_recordset(${json(w.relations)}::jsonb) AS x("id" text, "fromId" text, "fromField" text, "toId" text, "ord" int)
                                JOIN "ContentEntry" t ON t."id" = x."toId" AND t."workspaceId" = ${ws}
                                ON CONFLICT DO NOTHING`;
                        }
                    }
                    if (w.activity.length) {
                        await tx.$executeRaw`
                            INSERT INTO "AuditLog" ("id", "workspaceId", "action", "resource", "resourceId", "metadata", "actorName", "actorRole", "tokenId", "entryType", "title", "slug", "versionBefore", "versionAfter", "createdAt")
                            SELECT x."id", ${ws}, x."action", 'ContentEntry', x."entryId", x."metadata", ${actor}, 'API token', ${token.id}, ${type.apiId}, x."title", x."slug", x."before", x."after", ${now}
                            FROM jsonb_to_recordset(${json(w.activity)}::jsonb) AS x("id" text, "entryId" text, "action" text, "title" text, "slug" text, "before" int, "after" int, "metadata" jsonb)`;
                    }
                    await this.mark(tx, w.results);
                    return w.results;
                },
                { timeout: 120_000, maxWait: 30_000 },
            ),
        );
    }

    /** Record what each item did, with a hash of the entry as it now stands, and drop its payload. */
    private async mark(db: Prisma.TransactionClient, results: Done[]) {
        await db.$executeRaw`
            UPDATE "BulkItem" i SET
                "outcome" = x."outcome", "error" = x."error", "entryId" = x."entryId", "slug" = x."slug", "prevStatus" = x."prevStatus",
                "versionBefore" = x."versionBefore", "versionAfter" = x."versionAfter",
                "payload" = CASE WHEN x."outcome" IN ('failed', 'skipped') THEN i."payload" ELSE NULL END,
                "hash" = CASE WHEN x."outcome" IN ('failed', 'skipped') THEN NULL
                              ELSE (SELECT md5(COALESCE(e."draftData", e."data")::text) FROM "ContentEntry" e WHERE e."id" = x."entryId") END
            FROM jsonb_to_recordset(${json(results.map((r) => ({ ...r, error: r.error?.slice(0, 500) })))}::jsonb)
                AS x("seq" bigint, "outcome" text, "error" text, "entryId" text, "slug" text, "prevStatus" text, "versionBefore" int, "versionAfter" int)
            WHERE i."seq" = x."seq" AND i."outcome" IS NULL`;
    }

    /** One webhook per event for each run of the job, and one line in the activity log for a publish. */
    private async announce(job: BulkJob) {
        const type = await this.prisma.contentType.findFirstOrThrow({ where: { id: job.contentTypeId }, select: { apiId: true, pluralApiId: true, name: true } });
        const counts: Record<string, number> = {};
        const events: [string, WebhookEvent][] = [["created", "content.created"], ["updated", "content.updated"], ["published", "content.published"]];
        for (const [outcome, event] of events) {
            const where = { importId: job.id, outcome, announced: false };
            const count = await this.prisma.bulkItem.count({ where });
            if (!count) continue;
            counts[outcome] = count;
            const list = await this.prisma.bulkItem.findMany({ where, orderBy: { seq: "asc" }, take: WEBHOOK_LIST, select: { entryId: true, slug: true } });
            await this.webhooks.dispatch(job.workspaceId, event, {
                bulk: true,
                jobId: job.id,
                contentType: { apiId: type.apiId, pluralApiId: type.pluralApiId },
                // A saved draft changes nothing live; only a publish is "PUBLISHED".
                status: outcome === "published" ? "PUBLISHED" : "DRAFT",
                count,
                truncated: count > list.length,
                entries: list.map((e) => ({ id: e.entryId, slug: e.slug })),
            });
            // Told once: carrying the job on later tells only what is new.
            await this.prisma.bulkItem.updateMany({ where, data: { announced: true } });
        }
        if (counts.published) {
            await this.audit.log({ workspaceId: job.workspaceId, action: "content.publish", resource: "BulkImport", resourceId: job.id, title: `${counts.published} ${type.name} pages published in bulk` });
        }
        void this.cache.delByPrefix(`dash:${job.workspaceId}:`);
        return counts;
    }
}
