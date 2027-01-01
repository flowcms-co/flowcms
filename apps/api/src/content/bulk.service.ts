import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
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
import { assertValidSlug } from "./slug-rules";
import { draftDiff } from "./draft-diff";
import { tokenScopeAllows } from "./agent-scope";

export type BulkToken = { id: string; name: string; workspaceId: string; scopes?: unknown; createdById?: string | null };
export type BulkAction = "upsert" | "publish";
type BulkJob = { id: string; workspaceId: string; tokenId: string; contentTypeId: string; action: string; approve: boolean; locale: string };

const JOB = "content.agentBulk";
/** Entries worked on in one transaction. Each takes at most two advisory locks, and
 *  Postgres has room for a few thousand at once. */
const BATCH = 500;
/** ...and this much stored or sent JSON, so a batch of large pages stays small in memory. */
const BATCH_BYTES = 8 * 1024 * 1024;
/** Batches worked at once (each on its own connection), and their data all together. */
const PARALLEL = Math.max(1, Number(process.env.BULK_PARALLEL) || 4);
const WINDOW_BYTES = 16 * 1024 * 1024;
const STAGE_ROWS = 1_000;
const MAX_LINE = 10 * 1024 * 1024; // the limit of a single-entry request
const MAX_REQUEST = 4 * 1024 * 1024 * 1024; // unpacked
const MAX_ITEMS = 5_000_000;
/** Slugs and ids listed in the one webhook; the rest are read from the job's items. */
const WEBHOOK_LIST = 5_000;
const KEEP_DAYS = 14;
const VERSION_RETENTION = 50;

type Line = { id?: string; slug?: string; title?: string; data?: Record<string, unknown>; ifHash?: string };
type Item = { seq: bigint; ref: string; payload: Line };
type Row = { id: string; slug: string | null; status: ContentStatus; data: Record<string, unknown>; draftData: Record<string, unknown> | null; hash: string; vnum: number };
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

/** One line of an upload, checked. Returns the key that names its entry. */
export function parseLine(text: string, action: BulkAction): { ref: string; line: Line } {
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
    if (!line.id && !line.slug) throw new Error(`each line needs a "slug" or an "id"`);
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
    changes: { id: string; data?: unknown; draft?: unknown }[] = [];
    publishes: string[] = [];
    versions: { id: string; entryId: string; data: unknown; status: string; n: number; label: string; note: string }[] = [];
    activity: { id: string; entryId: string; action: string; title: string; slug: string | null; before: number | null; after: number; metadata: unknown }[] = [];
    relinked: string[] = [];
    relations: { id: string; fromId: string; fromField: string; toId: string; ord: number }[] = [];
    results: Done[] = [];

    /** A new version on top. An entry that had none first keeps what it held, so it can be put back. */
    version(r: Row, data: unknown, status: string, label: string, note: string) {
        let before = r.vnum;
        if (!before) {
            before = 1;
            this.versions.push({ id: newId(), entryId: r.id, data: r.draftData ?? r.data, status: r.status, n: 1, label: r.status === "PUBLISHED" && !r.draftData ? "published" : "draft", note: "before bulk job" });
        }
        this.versions.push({ id: newId(), entryId: r.id, data, status, n: before + 1, label, note });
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

    async create(token: BulkToken, input: { type: string; action: BulkAction; locale?: string; fromJob?: string; approve?: boolean }) {
        const approve = input.action === "publish" && !!input.approve;
        this.requireFor(token, input.action, approve);
        const type = await this.query.resolveType(token.workspaceId, input.type);
        const row = await this.prisma.contentType.findFirstOrThrow({ where: { id: type.id }, select: { schema: true } });
        if ((row.schema as { slugPattern?: string } | null)?.slugPattern) throw new BadRequestException("This type builds its slugs from a pattern: use the single-entry routes.");
        const source = input.fromJob ? await this.find(token, input.fromJob) : null;
        if (source && (input.action !== "publish" || source.contentTypeId !== type.id || source.status === "RUNNING")) {
            throw new BadRequestException("`fromJob` publishes what a finished upload of the same type wrote.");
        }
        await this.prisma.bulkImport.deleteMany({ where: { workspaceId: token.workspaceId, status: { not: "RUNNING" }, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } });
        const job = await this.prisma.bulkImport.create({
            data: { workspaceId: token.workspaceId, tokenId: token.id, contentTypeId: type.id, action: input.action, approve, locale: input.locale ?? "en" },
        });
        // Entries listed by id, each only as the upload left it: one edited since is skipped.
        const items = source
            ? await this.prisma.$executeRaw`
                INSERT INTO "BulkItem" ("importId", "ref", "payload")
                SELECT ${job.id}, 'i:' || "entryId", jsonb_build_object('id', "entryId", 'ifHash', "hash") FROM "BulkItem"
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
                    const { ref, line } = parseLine(text, job.action as BulkAction);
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

    async status(token: BulkToken, id: string) {
        this.require(token, PERMISSIONS.CONTENT_READ);
        let job = await this.find(token, id);
        // A job whose process stopped is no longer running: say so, so it can be started again.
        if (job.status === "RUNNING" && !(await this.jobs.hasActive(token.workspaceId, [JOB]))) {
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

    private async work(job: BulkJob, helpers: JobHelpers) {
        let done = 0;
        let failed = 0;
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
                SELECT i."seq", (COALESCE(octet_length(i."payload"::text), 0) + COALESCE(pg_column_size(e."data"), 0) + COALESCE(pg_column_size(e."draftData"), 0))::int AS "bytes"
                FROM (SELECT * FROM "BulkItem" WHERE "importId" = ${job.id} AND "outcome" IS NULL AND "seq" > ${after} ORDER BY "seq" LIMIT ${BATCH * PARALLEL}) i
                LEFT JOIN LATERAL (
                    SELECT "data", "draftData" FROM "ContentEntry" WHERE "id" = i."payload"->>'id'
                    UNION ALL
                    SELECT "data", "draftData" FROM "ContentEntry"
                    WHERE "workspaceId" = ${job.workspaceId} AND "contentTypeId" = ${job.contentTypeId} AND "locale" = ${job.locale} AND "slug" = i."payload"->>'slug'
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
                    groups.map(async (seqs) => {
                        const items = (await this.prisma.bulkItem.findMany({ where: { seq: { in: seqs } }, orderBy: { seq: "asc" }, select: { seq: true, ref: true, payload: true } })) as unknown as Item[];
                        return this.safely(job, token, items);
                    }),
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
        }
        await this.prisma.bulkImport.update({ where: { id: job.id }, data: { status: "DONE", finishedAt: new Date() } });
        const counts = await this.announce(job);
        const summary = `${job.action === "publish" ? "Published" : "Wrote"} ${done} page${done === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
        return { summary, result: { done, failed, counts, importId: job.id } };
    }

    /** One batch in one transaction. If that fails, its items go one by one, so one bad item costs only itself. */
    private async safely(job: BulkJob, token: BulkToken, items: Item[]): Promise<Done[]> {
        try {
            return await this.batch(job, token, items);
        } catch (e) {
            if (items.length > 1) {
                this.logger.warn(`Bulk batch failed, trying its items one by one: ${(e as Error).message.slice(0, 300)}`);
                const out: Done[] = [];
                for (const item of items) out.push(...(await this.safely(job, token, [item])));
                return out;
            }
            const done: Done = { seq: String(items[0].seq), outcome: "failed", error: (e as Error).message.slice(0, 500) };
            await this.mark(this.prisma, [done]);
            return [done];
        }
    }

    private async batch(job: BulkJob, token: BulkToken, items: Item[]): Promise<Done[]> {
        const ws = job.workspaceId;
        const type = await this.prisma.contentType.findFirstOrThrow({ where: { id: job.contentTypeId, workspaceId: ws }, select: { id: true, apiId: true, schema: true } });
        const fields = fieldsOf(type.schema);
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
                hit = this.approvals ? this.approvals.assertCanPublish(ws, { id, status }, "PUBLISHED").then(() => null, (e: Error) => e.message) : Promise.resolve(null);
                asked.set(status, hit);
            }
            return hit;
        };
        const slugs = items.flatMap((i) => (!i.payload.id && i.payload.slug ? [i.payload.slug] : []));
        const ids = items.flatMap((i) => (i.payload.id ? [i.payload.id] : []));

        return lockedWrites.run(() =>
            this.prisma.$transaction(
                async (tx) => {
                    // The same per-slug and per-entry locks the single-entry routes take, each set in one order.
                    const lock = async (keys: string[]) => {
                        if (keys.length) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(k)) FROM (SELECT k FROM jsonb_array_elements_text(${json(keys)}::jsonb) AS t(k) ORDER BY k) s`;
                    };
                    if (job.action === "upsert") await lock(slugs.map((s) => `slug:${ws}:${type.id}:${job.locale}:${s.trim()}`));
                    const found = await tx.contentEntry.findMany({
                        where: { workspaceId: ws, contentTypeId: type.id, OR: [{ id: { in: ids } }, { slug: { in: slugs }, locale: job.locale }] },
                        select: { id: true, slug: true, locale: true },
                    });
                    await lock(found.map((f) => `entry:${f.id}`));
                    const rows = await tx.$queryRaw<Row[]>`
                        SELECT e."id", e."slug", e."status"::text AS "status", e."data", e."draftData", md5(COALESCE(e."draftData", e."data")::text) AS "hash",
                               COALESCE((SELECT max(v."versionNumber") FROM "ContentVersion" v WHERE v."entryId" = e."id"), 0)::int AS "vnum"
                        FROM "ContentEntry" e WHERE e."id" IN (SELECT jsonb_array_elements_text(${json(found.map((f) => f.id))}::jsonb))`;
                    const byId = new Map(rows.map((r) => [r.id, r]));
                    const bySlug = new Map<string, Row[]>();
                    for (const f of found) {
                        const r = byId.get(f.id);
                        if (r && f.slug && f.locale === job.locale) bySlug.set(f.slug, [...(bySlug.get(f.slug) ?? []), r]);
                    }

                    const w = new Writes();
                    const touched = new Set<string>();
                    for (const item of items) {
                        const p = item.payload;
                        const seq = String(item.seq);
                        try {
                            const matches = p.id ? (byId.has(p.id) ? [byId.get(p.id)!] : []) : (bySlug.get(p.slug!) ?? []);
                            if (matches.length > 1) throw new Error("several entries have this slug: name it by id");
                            const r = matches[0] as Row | undefined;
                            const at = r ? { seq, entryId: r.id, slug: r.slug, prevStatus: r.status } : { seq };
                            const same = (): Done => ({ ...at, outcome: "unchanged", versionBefore: r!.vnum, versionAfter: r!.vnum });
                            if (r && touched.has(r.id)) {
                                w.results.push({ ...at, outcome: "skipped", error: "named twice" });
                                continue;
                            }
                            if (r && p.ifHash && p.ifHash !== r.hash) {
                                w.results.push({ ...at, outcome: "skipped", error: "changed since it was read (ifHash)" });
                                continue;
                            }

                            if (job.action === "publish") {
                                if (!r) throw new Error("Entry not found.");
                                if (r.status === "PUBLISHED" && !r.draftData) {
                                    w.results.push(same());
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
                                touched.add(r.id);
                                w.results.push({ ...at, outcome: "published", versionBefore: v.before, versionAfter: v.after });
                                continue;
                            }

                            if (!r && p.id) throw new Error("Entry not found.");
                            if (r ? !canUpdate : !canCreate) throw new Error(`This token is not authorized for '${r ? PERMISSIONS.CONTENT_UPDATE : PERMISSIONS.CONTENT_CREATE}'.`);
                            const slug = r ? r.slug : p.slug!;
                            let incoming: Record<string, unknown> = { ...(p.data ?? {}) };
                            if (reverse.some((name) => name in incoming)) throw new Error("a linked-back list is set from the other type");
                            if (typeof incoming.slug === "string" && incoming.slug !== slug) throw new Error("a slug is changed with the single-entry route");
                            if (!r) assertValidSlug(slug!);
                            const base = r ? (r.draftData ?? r.data) : {};
                            if (r) incoming = keepStoredShape(fields, base, incoming);
                            let next: Record<string, unknown> = { ...base, ...incoming };
                            if (p.title !== undefined) next.title = p.title;
                            else if (!r) next.title = "Untitled";
                            if (r && canonical(next) === canonical(base)) {
                                w.results.push(same());
                                continue;
                            }
                            if (rules && rules.tidy !== false) next = tidyEntryData(rules, fields, components, next).data;
                            validateEntryData(fields, next, { enforceRequired: false, slug, components, rules });
                            next = hooks({ data: next, title: String(next.title ?? ""), status: r ? r.status : "DRAFT" });
                            this.entries.syncMetaTitle(next, r ? base : undefined);
                            if (!r) {
                                const id = newId();
                                w.creates.push({ id, slug: slug!, data: next });
                                w.versions.push({ id: newId(), entryId: id, data: next, status: "DRAFT", n: 1, label: "draft", note: "created" });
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
                            const v = w.version(r, next, r.status, "draft", "bulk update");
                            w.changes.push(isLive ? { id: r.id, draft: next } : { id: r.id, data: next });
                            if (!isLive) w.link(r.id, forward, next);
                            w.activity.push({ id: newId(), entryId: r.id, action: "content.edit", title: titleOf(next), slug: r.slug, ...v, metadata: { bulk: job.id, changes: draftDiff(base, next), ...(isLive ? { draft: true } : {}) } });
                            touched.add(r.id);
                            w.results.push({ ...at, outcome: "updated", versionBefore: v.before, versionAfter: v.after });
                        } catch (e) {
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
                                "data" = COALESCE(x."data", e."data"),
                                "draftData" = COALESCE(x."draft", e."draftData"),
                                "draftApproved" = CASE WHEN x."draft" IS NULL THEN e."draftApproved" ELSE false END,
                                "updatedAt" = ${now}
                            FROM jsonb_to_recordset(${json(w.changes)}::jsonb) AS x("id" text, "data" jsonb, "draft" jsonb)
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
                            SELECT x."id", x."entryId", x."data", x."status"::"ContentStatus", x."n", ${actor}, x."label", x."note", ${now}, ${now}
                            FROM jsonb_to_recordset(${json(w.versions)}::jsonb) AS x("id" text, "entryId" text, "data" jsonb, "status" text, "n" int, "label" text, "note" text)`;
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
            WHERE i."seq" = x."seq"`;
    }

    /** One webhook per event for the whole job, and one line in the activity log for a publish. */
    private async announce(job: BulkJob) {
        const type = await this.prisma.contentType.findFirstOrThrow({ where: { id: job.contentTypeId }, select: { apiId: true, pluralApiId: true, name: true } });
        const counts: Record<string, number> = {};
        const events: [string, WebhookEvent][] = [["created", "content.created"], ["updated", "content.updated"], ["published", "content.published"]];
        for (const [outcome, event] of events) {
            const where = { importId: job.id, outcome };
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
        }
        if (counts.published) {
            await this.audit.log({ workspaceId: job.workspaceId, action: "content.publish", resource: "BulkImport", resourceId: job.id, title: `${counts.published} ${type.name} pages published in bulk` });
        }
        void this.cache.delByPrefix(`dash:${job.workspaceId}:`);
        return counts;
    }
}
