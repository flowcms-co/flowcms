import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { Queue, Worker, type ConnectionOptions, type Job as BullJob } from "bullmq";
import { Prisma } from "@flowcms/db";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { RealtimeGateway } from "../realtime/realtime.gateway";
import { NotificationsService } from "../notifications/notifications.service";
import { requestContext } from "../common/request-context";

/** The row passed to a handler (the persisted Job). */
export interface JobRow {
    id: string;
    workspaceId: string;
    userId: string;
    type: string;
    label: string;
    payload: unknown;
    total: number;
}

/** Helpers a handler uses to report progress as it processes items. */
export interface JobHelpers {
    setTotal(n: number): Promise<void>;
    /** Report cumulative counts (+ an optional note for the latest item). */
    progress(completed: number, failed?: number, note?: string): Promise<void>;
}

export type JobHandler = (
    job: JobRow,
    helpers: JobHelpers,
) => Promise<{ summary?: string; result?: unknown } | void>;

const QUEUE_NAME = "flowcms-jobs";
const FAST_QUEUE_NAME = "flowcms-jobs-fast";
const CONCURRENCY = 3;
const FAST_CONCURRENCY = 3;
/** Heavy background work: it waits behind everything else in its lane. */
const LOW_PRIORITY_TYPES = new Set(["seo.auditPages", "seo.auditSweep", "seo.similarityScan", "assets.bulkProcess"]);
/** Content jobs that sweep the whole site or run long: they stay in the normal lane. */
const SLOW_CONTENT_TYPES = new Set(["content.fillAltFromAssets"]);
/** A bulk bigger than this is no longer quick, so it stays out of the fast lane. */
const FAST_MAX_ITEMS = 50;
/** Quick content jobs (publish, duplicate, delete...) get their own lane so heavy jobs never block them. */
export const isFastJob = (type: string, total = 0) => type.startsWith("content.") && !SLOW_CONTENT_TYPES.has(type) && total <= FAST_MAX_ITEMS;
/** An active job row untouched this long is dead. */
const STALE_JOB_MS = 3 * 3600 * 1000;
/** A running job touches its row this often, so a long quiet stretch (a pause, a wait) is not mistaken for death. */
const HEARTBEAT_MS = 5 * 60 * 1000;
/** Progress is saved and shown at most this often: a job over a million entries
 *  would otherwise spend its time writing its own row. */
const PROGRESS_MS = 400;

/** A job without its input, which can hold thousands of ids and no screen shows. */
function shown<T extends { payload?: unknown }>({ payload: _payload, ...job }: T) {
    void _payload;
    return job;
}

/**
 * Runs bulk/heavy work in the background so the app is never locked. The DB `Job`
 * row is the source of truth (UI + history); execution goes through BullMQ when
 * `REDIS_URL` is set (durable, multi-instance, retries), else an in-process queue.
 * Progress is pushed to the starting user over the realtime socket; completion also
 * writes a notification (the bell history behind the toast). Handlers are registered
 * by the feature modules (content/seo/assets) so there are no circular imports.
 */
@Injectable()
export class JobsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(JobsService.name);
    private readonly handlers = new Map<string, JobHandler>();
    private queue: Queue | null = null;
    private worker: Worker | null = null;
    private fastQueue: Queue | null = null;
    private fastWorker: Worker | null = null;
    // in-process fallback: one pump per lane
    private pending: string[] = [];
    private active = 0;
    private fastPending: string[] = [];
    private fastActive = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly redis: RedisService,
        private readonly realtime: RealtimeGateway,
        private readonly notifications: NotificationsService,
    ) {}

    onModuleInit() {
        if (this.redis.enabled && this.redis.client) {
            // BullMQ bundles its own ioredis copy, so the shared client's type differs
            // structurally; it's the same runtime ioredis client, so the cast is safe.
            const connection = this.redis.client as unknown as ConnectionOptions;
            this.queue = new Queue(QUEUE_NAME, { connection });
            this.worker = new Worker(
                QUEUE_NAME,
                async (bull: BullJob<{ jobId: string }>) => { await this.runJob(bull.data.jobId); },
                { connection, concurrency: CONCURRENCY },
            );
            this.fastQueue = new Queue(FAST_QUEUE_NAME, { connection });
            this.fastWorker = new Worker(
                FAST_QUEUE_NAME,
                async (bull: BullJob<{ jobId: string }>) => { await this.runJob(bull.data.jobId); },
                { connection, concurrency: FAST_CONCURRENCY },
            );
            for (const w of [this.worker, this.fastWorker]) {
                w.on("failed", (b, err) => {
                    this.logger.warn(`Worker job failed: ${err?.message}`);
                    // A job BullMQ gave up on (stalled, crashed) must not stay QUEUED or RUNNING for ever.
                    if (b?.data?.jobId) void this.failRow(b.data.jobId, err?.message ?? "The worker failed.").catch(() => undefined);
                });
            }
            this.logger.log("Jobs: BullMQ executor (Redis).");
            // BullMQ recovers its own stalled jobs, so we don't sweep RUNNING rows
            // here (another instance may legitimately be running them).
        } else {
            this.logger.log("Jobs: in-process executor (no Redis).");
            // Single-instance recovery: any job still marked RUNNING/QUEUED was
            // orphaned by a crash/restart (in-process queue state is not durable),
            // so it can never resume — fail it cleanly instead of leaving it stuck.
            void this.reapOrphanedJobs();
        }
    }

    /** Fail jobs left RUNNING/QUEUED by a previous process (in-process runner only). */
    private async reapOrphanedJobs() {
        try {
            const { count } = await this.prisma.job.updateMany({
                where: { status: { in: ["RUNNING", "QUEUED"] } },
                data: { status: "FAILED", error: "Interrupted by a server restart.", finishedAt: new Date() },
            });
            if (count > 0) this.logger.warn(`Reaped ${count} orphaned job(s) left running by a previous restart.`);
        } catch (e) {
            this.logger.warn(`Orphan-job sweep failed: ${e instanceof Error ? e.message : e}`);
        }
    }

    async onModuleDestroy() {
        await this.worker?.close().catch(() => undefined);
        await this.fastWorker?.close().catch(() => undefined);
        await this.queue?.close().catch(() => undefined);
        await this.fastQueue?.close().catch(() => undefined);
    }

    /** Feature modules call this in their onModuleInit to register a handler by type. */
    register(type: string, handler: JobHandler, opts: { email?: boolean } = {}) {
        this.handlers.set(type, handler);
        if (opts.email === false) this.unmailed.add(type);
    }

    /** Job types that only ever notify in the app. */
    private readonly unmailed = new Set<string>();

    /** Create a job + schedule it. Returns the persisted row (status QUEUED). */
    async enqueue(workspaceId: string, userId: string, type: string, label: string, payload: Prisma.InputJsonValue, total = 0, opts: { low?: boolean } = {}) {
        const job = await this.prisma.job.create({
            data: { workspaceId, userId, type, label, payload, total, status: "QUEUED" },
        });
        const fast = isFastJob(type, total);
        const lane = fast ? this.fastQueue : this.queue;
        if (lane) {
            // Low priority: BullMQ runs jobs without a priority first, so long background work waits its turn.
            const low = opts.low || LOW_PRIORITY_TYPES.has(type) || SLOW_CONTENT_TYPES.has(type);
            try {
                await lane.add(type, { jobId: job.id }, { removeOnComplete: 500, removeOnFail: 500, attempts: 1, ...(low ? { priority: 10 } : {}) });
            } catch (e) {
                // Never queued: the row must not sit there as active and block the workspace.
                await this.failRow(job.id, "Could not be queued.").catch(() => undefined);
                throw e;
            }
        } else {
            (fast ? this.fastPending : this.pending).push(job.id);
            this.pump();
        }
        return shown(job);
    }

    /** Finish a job row that never finished by itself (only while it is still active). */
    private failRow(jobId: string, error: string) {
        return this.prisma.job.updateMany({ where: { id: jobId, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "FAILED", error, finishedAt: new Date() } });
    }

    /** Whether the workspace has a queued or running job of one of these types (other than `except`).
     *  A row nobody has touched for STALE_JOB_MS (a lost worker, a crash) is not active: it is marked
     *  FAILED here so it cannot block the workspace for ever. A running job bumps its row as it goes. */
    async hasActive(workspaceId: string, types: string[], except?: string): Promise<boolean> {
        const active = { workspaceId, type: { in: types }, status: { in: ["QUEUED", "RUNNING"] as ("QUEUED" | "RUNNING")[] } };
        await this.prisma.job.updateMany({ where: { ...active, updatedAt: { lt: new Date(Date.now() - STALE_JOB_MS) } }, data: { status: "FAILED", error: "No progress for 3 hours; marked failed.", finishedAt: new Date() } });
        const n = await this.prisma.job.count({ where: { ...active, ...(except ? { id: { not: except } } : {}) } });
        return n > 0;
    }

    private readonly exclusive = new Map<string, Promise<unknown>>();
    /** `enqueue`, unless the workspace already has an active job of one of `guard.types`: then null.
     *  Calls for one workspace are checked one after another, so two starts at once give one job. */
    enqueueExclusive(workspaceId: string, userId: string, type: string, label: string, payload: Prisma.InputJsonValue, total: number, opts: { low?: boolean }, guard: { types: string[]; except?: string }) {
        const turn = (this.exclusive.get(workspaceId) ?? Promise.resolve()).then(async () => ((await this.hasActive(workspaceId, guard.types, guard.except)) ? null : this.enqueue(workspaceId, userId, type, label, payload, total, opts)));
        this.exclusive.set(workspaceId, turn.catch(() => undefined));
        return turn;
    }

    private pump() {
        while (this.active < CONCURRENCY && this.pending.length) {
            const id = this.pending.shift()!;
            this.active++;
            void this.detached(() => this.runJob(id)).finally(() => { this.active--; this.pump(); });
        }
        while (this.fastActive < FAST_CONCURRENCY && this.fastPending.length) {
            const id = this.fastPending.shift()!;
            this.fastActive++;
            void this.detached(() => this.runJob(id)).finally(() => { this.fastActive--; this.pump(); });
        }
    }

    /** A job started from an API token's request must not run as that token: the next job in
     *  line, often a person's, would inherit it (and with it, no mail and the wrong name). */
    private detached<T>(run: () => Promise<T>): Promise<T> {
        return (requestContext.getStore() as { apiToken?: unknown } | undefined)?.apiToken ? requestContext.exit(run) : run();
    }

    /** Load + execute a job through its registered handler, persisting progress. */
    async runJob(jobId: string) {
        const job = await this.prisma.job.findUnique({ where: { id: jobId } });
        if (!job) return;
        const handler = this.handlers.get(job.type);
        if (!handler) {
            await this.finish(job.id, job.workspaceId, job.userId, job.label, "FAILED", { error: `No handler for ${job.type}` });
            return;
        }
        await this.prisma.job.update({ where: { id: jobId }, data: { status: "RUNNING" } });
        this.emit(job.workspaceId, job.userId, "job:update", { ...shown(job), status: "RUNNING" });

        const row: JobRow = { id: job.id, workspaceId: job.workspaceId, userId: job.userId, type: job.type, label: job.label, payload: job.payload, total: job.total };
        let total = job.total;
        let latest: { completed: number; failed: number; note?: string } | null = null;
        let savedAt = 0;
        const save = async () => {
            if (!latest) return;
            const { completed, failed, note } = latest;
            latest = null;
            savedAt = Date.now();
            const progress = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
            await this.prisma.job.update({ where: { id: jobId }, data: { completed, failed, progress }, select: { id: true } });
            this.emit(job.workspaceId, job.userId, "job:update", { id: jobId, completed, failed, progress, note, total });
        };
        const helpers: JobHelpers = {
            setTotal: async (n) => {
                total = n;
                await this.prisma.job.update({ where: { id: jobId }, data: { total: n }, select: { id: true } });
                this.emit(job.workspaceId, job.userId, "job:update", { id: jobId, total: n });
            },
            progress: async (completed, failed = 0, note) => {
                latest = { completed, failed, note };
                if (Date.now() - savedAt >= PROGRESS_MS) await save();
            },
        };

        // Bumps `updatedAt` while the handler runs, even when it reports nothing for a long while.
        const beat = setInterval(() => void this.prisma.job.updateMany({ where: { id: jobId, status: "RUNNING" }, data: { status: "RUNNING" } }).catch(() => undefined), HEARTBEAT_MS);
        try {
            const out = (await handler(row, helpers)) ?? {};
            await save();
            const fresh = await this.prisma.job.findUnique({ where: { id: jobId }, select: { completed: true, failed: true } });
            const failed = fresh?.failed ?? 0;
            const status = failed > 0 && (fresh?.completed ?? 0) > 0 ? "PARTIAL" : failed > 0 && (fresh?.completed ?? 0) === 0 ? "FAILED" : "SUCCEEDED";
            await this.finish(jobId, job.workspaceId, job.userId, out.summary ?? job.label, status, { result: out.result });
        } catch (e) {
            this.logger.warn(`Job ${job.type} failed: ${e instanceof Error ? e.message : e}`);
            await this.finish(jobId, job.workspaceId, job.userId, job.label, "FAILED", { error: e instanceof Error ? e.message.slice(0, 300) : "Job failed" });
        } finally {
            clearInterval(beat);
            await save().catch(() => undefined);
        }
    }

    private async finish(
        jobId: string, workspaceId: string, userId: string, label: string,
        status: "SUCCEEDED" | "FAILED" | "PARTIAL", extra: { result?: unknown; error?: string },
    ) {
        const job = await this.prisma.job.update({
            where: { id: jobId },
            data: {
                status,
                progress: status === "SUCCEEDED" ? 100 : undefined,
                error: extra.error,
                result: (extra.result ?? undefined) as Prisma.InputJsonValue | undefined,
                finishedAt: new Date(),
            },
        });
        this.emit(workspaceId, userId, "job:done", shown(job));
        // Bell history (the durable half of the toast). When the handler reported
        // per-item failures, list WHICH items failed and WHY so the history is
        // actionable (the NotificationsPage renders this multi-line).
        const ok = status === "SUCCEEDED";
        const failures = (extra.result as { failures?: { label?: string; reason?: string }[] } | undefined)?.failures ?? [];
        const failList =
            failures.length > 0
                ? "\n" +
                  failures.slice(0, 12).map((f) => `• ${f.label || "Item"}: ${f.reason || "Failed"}`).join("\n") +
                  (failures.length > 12 ? `\n• +${failures.length - 12} more` : "")
                : "";
        await this.notifications.create(workspaceId, userId, {
            type: "job",
            // Marked as a token's, so the digest leaves it out as well.
            ...(this.unmailed.has(job.type) ? { viaToken: true } : {}),
            title: ok ? `Done: ${label}` : status === "PARTIAL" ? `Partly done: ${label}` : `Failed: ${label}`,
            body: ok
                ? `${job.completed} completed.`
                : status === "PARTIAL"
                  ? `${job.completed} done, ${job.failed} failed:${failList}`
                  : failList
                    ? `${job.failed} failed:${failList}`
                    : (extra.error ?? "The task failed."),
            // A failure is emailed even with "Done" emails switched off.
        }, { alwaysEmail: !ok, ...(this.unmailed.has(job.type) ? { email: false } : {}) }).catch(() => undefined);
    }

    private emit(workspaceId: string, userId: string, event: string, payload: unknown) {
        try { this.realtime.emitToUser(userId, event, payload); } catch { /* socket optional */ }
    }

    /** Active + recent jobs for the current user (drives the toast tracker). */
    async list(workspaceId: string, userId: string) {
        return this.prisma.job.findMany({
            where: { workspaceId, userId },
            orderBy: { createdAt: "desc" },
            take: 20,
            omit: { payload: true },
        });
    }

    async get(workspaceId: string, id: string) {
        return this.prisma.job.findFirst({ where: { id, workspaceId }, omit: { payload: true } });
    }
}
