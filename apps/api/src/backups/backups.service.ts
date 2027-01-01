import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { createHash } from "node:crypto";
import { Prisma } from "@flowcms/db";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { WebhooksService } from "../webhooks/webhooks.service";
import { CacheService } from "../cache/cache.service";
import { AuditService } from "../audit/audit.service";
import { currentActor } from "../common/request-context";
import { duringRollback } from "../prisma/rollback-guard";
import { NewerSnapshotError, SECTIONS, readSnapshot, writeSnapshot, type Section } from "./snapshot-stream";
import { dropNewer, emptyBin, freeApiIds, newerMedia, putBack, putLinks, readTable, stage } from "./snapshot-tables";
import { presentStored } from "../common/actor";

const DAY_MS = 86_400_000;
/** The first look for a due daily snapshot comes this long after a start. */
const FIRST_TRY_MS = 3 * 60_000;
/** Snapshots are kept 2 days, then deleted to save space (the newest one is
 *  always kept). Shorter than the 30-day bin, so every file a kept snapshot names
 *  is still in storage. */
const KEEP_DAYS = 2;
const KEEP_MIN = 1;
/** How long files removed by a rollback stay in Deleted items. */
const BIN_DAYS = 30;

/** Snapshots taken before bulk deletes that are kept, so a day of clearing out
 *  doesn't fill the disk with copies. */
const KEEP_BULK_DELETE = 5;

/** Reading or restoring a very large workspace takes minutes, far past
 *  Prisma's 5 second default for a transaction. */
const TX = { timeout: 3 * 60 * 60_000, maxWait: 30_000 };
/** Files moved to Deleted items per statement. */
const MEDIA_CHUNK = 500;
/** How long a request waits for a snapshot or rollback before it is told to check back. */
const WAIT_MS = 10_000;
type Kind = "daily" | "manual" | "pre-bulk-delete" | "pre-rollback";
const SAVED = { id: true, kind: true, note: true, counts: true, sizeBytes: true, createdBy: true, createdById: true, createdAt: true } as const;
/** Everything a rollback rewrites. Held against writes, in every workspace, from
 *  the safety copy until the rollback commits, so nothing saved in between is
 *  lost. This app refuses saves meanwhile (rollback-guard); the lock covers
 *  anything that gets past that, such as a second instance. */
const LOCK_CONTENT = `LOCK TABLE "ContentType", "ContentEntry", "ContentReview", "EntryRelation", "SelectorMap", "Media", "MediaFolder", "ElementTemplate" IN EXCLUSIVE MODE`;

function chunks<T>(all: T[], size: number): T[][] {
    return Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
}

/** A bulk delete of at least this many items takes a snapshot first. In a large
 *  workspace, where a snapshot takes minutes, it is one in a thousand entries:
 *  anything smaller is put back from Deleted items. */
const BULK_DELETE_SNAPSHOT_AT = 5;
const BULK_DELETE_SHARE = 1_000;

/** The snapshot or rollback running now. */
type Running = { kind: "snapshot" | "rollback"; startedAt: Date; /** Rows read so far. */ rows: number };
/** How the last one ended. */
type Ended = { kind: Running["kind"]; ok: boolean; message: string | null; at: Date; result: unknown };

/**
 * The safety net under everything else: whole-workspace snapshots of the content
 * and media library, and a one-step master rollback to one. Snapshots are taken
 * daily, on demand, before any bulk delete, and before every rollback (so a
 * rollback can itself be undone). Users, roles, tokens and settings are not part
 * of it: a rollback never locks anyone out.
 */
/** A backup row as listed: who took it, by their shown name. */
function presentBackup<T extends { createdBy: string | null; createdById: string | null }>({ createdById, ...row }: T) {
    const by = presentStored(row.createdBy, createdById);
    return { ...row, createdBy: by.name, createdByKind: by.kind };
}

@Injectable()
export class BackupsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(BackupsService.name);
    private timer: ReturnType<typeof setInterval> | null = null;
    private firstTry: ReturnType<typeof setTimeout> | null = null;
    /** One snapshot or rollback runs at a time, so two never stack up in memory. */
    private queue: Promise<unknown> = Promise.resolve();
    /** Backups being restored right now, which must not be pruned meanwhile. */
    private readonly restoring = new Set<string>();
    private readonly running = new Map<string, Running>();
    private readonly ended = new Map<string, Ended>();

    constructor(
        private readonly prisma: PrismaService,
        @Optional() private readonly redis?: RedisService,
        @Optional() private readonly webhooks?: WebhooksService,
        @Optional() private readonly cache?: CacheService,
        @Optional() private readonly audit?: AuditService,
    ) {}

    onModuleInit() {
        // Soon after a start too: an app that restarts within the hour would never back up.
        this.firstTry = setTimeout(() => void this.daily(), FIRST_TRY_MS);
        this.firstTry.unref?.();
        this.timer = setInterval(() => void this.daily(), 3_600_000);
        this.timer.unref?.();
    }

    onModuleDestroy() {
        if (this.firstTry) clearTimeout(this.firstTry);
        if (this.timer) clearInterval(this.timer);
    }

    /** Take a daily snapshot of every workspace that hasn't had one in 24 hours
     *  (skipped when nothing changed), and prune old ones. */
    async daily(): Promise<number> {
        try {
            if (this.redis && !(await this.redis.tryAcquire("sched:backups", 55 * 60_000))) return 0;
            const since = new Date(Date.now() - DAY_MS);
            const workspaces = await this.prisma.workspace.findMany({ where: { backups: { none: { kind: "daily", createdAt: { gte: since } } } }, select: { id: true } });
            let taken = 0;
            for (const w of workspaces) {
                // One workspace that fails must not cost the others their backup.
                try {
                    await this.create(w.id, "daily");
                    taken++;
                } catch (e) {
                    this.logger.warn(`daily backup of workspace ${w.id} failed: ${e instanceof Error ? e.message : e}`);
                }
            }
            return taken;
        } catch (e) {
            this.logger.warn(`daily backups failed: ${e instanceof Error ? e.message : e}`);
            return 0;
        }
    }

    private inTurn<T>(work: () => Promise<T>): Promise<T> {
        const run = this.queue.then(work);
        this.queue = run.catch(() => undefined);
        return run;
    }

    /**
     * Start a snapshot or rollback for someone waiting on a screen. A small workspace
     * is done within seconds and they get the answer; otherwise they get `running`, it
     * carries on, and `status` says how it went.
     */
    private async background<T>(workspaceId: string, kind: Running["kind"], work: () => Promise<T>): Promise<T | { running: true }> {
        if (this.running.has(workspaceId)) throw new ConflictException("A snapshot or rollback is already running. Wait for it to finish.");
        this.running.set(workspaceId, { kind, startedAt: new Date(), rows: 0 });
        this.ended.delete(workspaceId);
        let waited = false;
        const done = work().then(
            (result) => {
                this.ended.set(workspaceId, { kind, ok: true, message: null, at: new Date(), result });
                return result;
            },
            (e: Error) => {
                this.ended.set(workspaceId, { kind, ok: false, message: e instanceof HttpException ? e.message : "Something went wrong. Nothing was changed.", at: new Date(), result: null });
                if (waited) this.logger.error(`${kind} failed: ${e.message}`);
                throw e;
            },
        );
        const settled = done.finally(() => this.running.delete(workspaceId));
        settled.catch(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const patience = new Promise<{ running: true }>((resolve) => {
            timer = setTimeout(() => {
                waited = true;
                resolve({ running: true });
            }, WAIT_MS);
        });
        return Promise.race([settled, patience]).finally(() => clearTimeout(timer));
    }

    /** Take a snapshot now, asked for on screen. */
    start(workspaceId: string, note?: string) {
        return this.background(workspaceId, "snapshot", () => this.create(workspaceId, "manual", note));
    }

    status(workspaceId: string) {
        return { running: this.running.get(workspaceId) ?? null, last: this.ended.get(workspaceId) ?? null };
    }

    /** Take a snapshot if deleting this many items calls for one. Throws if it fails. */
    async beforeBulkDelete(workspaceId: string, items: number, what: "entries" | "files") {
        if (items < BULK_DELETE_SNAPSHOT_AT) return;
        if (items < (await this.prisma.contentEntry.count({ where: { workspaceId } })) / BULK_DELETE_SHARE) return;
        await this.create(workspaceId, "pre-bulk-delete", `before deleting ${items} ${what}`);
    }

    /**
     * Build a snapshot inside `tx`: read the workspace a few MB at a time and store
     * the compressed file in pieces as it goes. The row and its pieces appear
     * together when the transaction commits, so a half-written one is never seen.
     * A daily snapshot of an unchanged workspace is dropped, returning the last.
     */
    private async build(tx: Prisma.TransactionClient, workspaceId: string, kind: Kind, note?: string) {
        const who = currentActor();
        const { id } = await tx.workspaceBackup.create({
            data: { workspaceId, kind, note: note ?? null, counts: {}, sizeBytes: 0, data: new Uint8Array(), createdById: who.userId, createdBy: who.name ?? (kind === "daily" ? "Daily backup" : null) },
            select: { id: true },
        });
        const running = this.running.get(workspaceId);
        if (running) running.rows = 0;
        async function* all() {
            for (const section of SECTIONS)
                for await (const batch of readTable(tx, section, workspaceId)) {
                    if (running) running.rows += batch.rows.length;
                    yield batch;
                }
        }
        const file = await writeSnapshot(all(), (seq, data) => tx.workspaceBackupPiece.create({ data: { backupId: id, seq, data }, select: { seq: true } }));
        // Nothing changed since the last snapshot: a daily one would be a copy.
        if (kind === "daily") {
            const last = await tx.workspaceBackup.findFirst({ where: { workspaceId, id: { not: id } }, orderBy: { createdAt: "desc" }, select: { ...SAVED, hash: true } });
            if (last?.hash === file.hash) {
                await tx.workspaceBackup.delete({ where: { id }, select: { id: true } });
                return { row: last, fresh: false };
            }
        }
        const row = await tx.workspaceBackup.update({ where: { id }, data: { counts: file.counts, sizeBytes: file.size, hash: file.hash, fileHash: file.fileHash }, select: SAVED });
        return { row, fresh: true };
    }

    /** Take a snapshot now. One repeatable-read transaction, so every table is
     *  from the same moment. */
    create(workspaceId: string, kind: Kind, note?: string) {
        return this.inTurn(async () => {
            const made = await this.prisma.$transaction((tx) => this.build(tx, workspaceId, kind, note), { ...TX, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
            return this.saved(workspaceId, made);
        });
    }

    /** After a snapshot has committed: tidy up and record it. */
    private async saved(workspaceId: string, { row, fresh }: Awaited<ReturnType<BackupsService["build"]>>) {
        // The work is done and saved: a tidy-up that fails must not report it as failed.
        await this.prune(workspaceId).catch((e: Error) => this.logger.warn(`pruning old backups failed: ${e.message}`));
        if (fresh && row.kind !== "daily") await this.audit?.log({ workspaceId, action: "workspace.backup", resource: "WorkspaceBackup", resourceId: row.id, title: row.kind, metadata: { counts: row.counts as Prisma.InputJsonValue, ...(row.note ? { note: row.note } : {}) } });
        return presentBackup(row);
    }

    /** Drop snapshots past 2 days, always keeping the newest one. */
    private async prune(workspaceId: string) {
        const all = await this.prisma.workspaceBackup.findMany({ where: { workspaceId }, orderBy: { createdAt: "desc" }, select: { id: true, kind: true, createdAt: true } });
        const old = Date.now() - KEEP_DAYS * DAY_MS;
        const extra = new Set(all.filter((b) => b.kind === "pre-bulk-delete").slice(KEEP_BULK_DELETE));
        const drop = all.slice(KEEP_MIN).filter((b) => (+b.createdAt < old || extra.has(b)) && !this.restoring.has(b.id));
        if (drop.length) await this.prisma.workspaceBackup.deleteMany({ where: { id: { in: drop.map((b) => b.id) } } });
    }

    async list(workspaceId: string) {
        const rows = await this.prisma.workspaceBackup.findMany({
            where: { workspaceId },
            orderBy: { createdAt: "desc" },
            select: { id: true, kind: true, note: true, counts: true, sizeBytes: true, createdBy: true, createdById: true, createdAt: true },
        });
        return rows.map(presentBackup);
    }

    /** The stored file, a piece at a time. Backups made before 2.4.11 hold it
     *  in the row itself. Throws if the backup goes away part way through. */
    private async *pieces(id: string, size: number, db: Prisma.TransactionClient = this.prisma) {
        let read = 0;
        for (let seq = 0; read < size; seq++) {
            const piece = await db.workspaceBackupPiece.findUnique({ where: { backupId_seq: { backupId: id, seq } }, select: { data: true } });
            const data = piece?.data ?? (seq ? undefined : (await db.workspaceBackup.findUnique({ where: { id }, select: { data: true } }))?.data);
            if (!data?.length) throw new NotFoundException("Backup not found, or it was deleted while being read.");
            read += data.length;
            yield Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        }
    }

    /** The snapshot as Brotli-compressed JSON, for keeping a copy off the server. */
    async download(workspaceId: string, id: string) {
        const b = await this.prisma.workspaceBackup.findFirst({ where: { id, workspaceId }, select: { sizeBytes: true, createdAt: true } });
        if (!b) throw new NotFoundException("Backup not found.");
        await this.audit?.log({ workspaceId, action: "workspace.backup_download", resource: "WorkspaceBackup", resourceId: id });
        return { ...b, data: this.pieces(id, b.sizeBytes) };
    }

    /**
     * Copy the whole file into temporary tables before anything is touched: the bytes
     * must be the ones stored, and the rows as many as were counted.
     */
    private async load(tx: Prisma.TransactionClient, id: string, size: number, fileHash: string | null, counts: Prisma.JsonValue) {
        const bytes = createHash("sha256");
        let read = 0;
        async function* hashed(from: AsyncIterable<Buffer>) {
            for await (const part of from) {
                bytes.update(part);
                read += part.length;
                yield part;
            }
        }
        const { counts: found, has } = await stage(tx, readSnapshot(hashed(this.pieces(id, size, tx))));
        const counted = (counts ?? {}) as Partial<Record<Section, number>>;
        if (typeof counted.types !== "number" || typeof counted.entries !== "number") throw new Error("No row counts.");
        if (SECTIONS.some((s) => counted[s] !== undefined && counted[s] !== (found[s] ?? 0))) throw new Error("Row counts differ.");
        if (read !== size || (fileHash && bytes.digest("hex") !== fileHash)) throw new Error("The stored file has changed.");
        return { found, has };
    }

    /**
     * Master rollback: put the workspace's content and media library back exactly
     * as the snapshot has it, in one transaction. A snapshot of the current state
     * is taken first, so this can be undone the same way. Content made after the
     * snapshot is removed (it stays in that pre-rollback snapshot); files removed
     * from the library go to Deleted items, never out of storage. Fires
     * workspace.restored so the site rebuilds.
     */
    async rollback(workspaceId: string, id: string, confirm: string) {
        const ws0 = await this.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } });
        if (confirm.trim() !== ws0.name.trim()) throw new BadRequestException("Type the workspace name exactly to confirm the rollback.");
        this.restoring.add(id);
        try {
            return await this.inTurn(() => this.restore(workspaceId, id));
        } finally {
            this.restoring.delete(id);
        }
    }

    /** Roll back, asked for on screen. */
    startRollback(workspaceId: string, id: string, confirm: string) {
        return this.background(workspaceId, "rollback", () => this.rollback(workspaceId, id, confirm));
    }

    private async restore(workspaceId: string, id: string) {
        const b = await this.prisma.workspaceBackup.findFirst({ where: { id, workspaceId }, select: { id: true, kind: true, sizeBytes: true, fileHash: true, counts: true, createdAt: true } });
        if (!b) throw new NotFoundException("Backup not found.");
        const who = currentActor();
        const apply = (refuse: () => void) => this.prisma.$transaction(
            async (tx) => {
                // This transaction alone: sorts and joins over the whole workspace.
                await tx.$executeRawUnsafe(`SET LOCAL work_mem = '128MB'`);
                let loaded: Awaited<ReturnType<BackupsService["load"]>>;
                try {
                    loaded = await this.load(tx, b.id, b.sizeBytes, b.fileHash, b.counts);
                } catch (e) {
                    if (e instanceof NewerSnapshotError) throw new BadRequestException("This backup was made by a newer version.");
                    this.logger.warn(`backup ${b.id} can't be read: ${e instanceof Error ? e.message : e}`);
                    throw new BadRequestException("This backup can't be read.");
                }
                const { found, has } = loaded;
                refuse();
                // Saves already under way are waited for, longer than a save would wait.
                await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '60s'`);
                await tx.$executeRawUnsafe(LOCK_CONTENT);
                // The state being replaced, taken with writes already held off.
                const undo = await this.build(tx, workspaceId, "pre-rollback", `before rolling back to ${b.createdAt.toISOString()}`);

                // Gone from the snapshot's world: links, types and entries made since (an
                // entry's versions go with it by cascade).
                const replaced: Section[] = ["selectorMaps", "folders", ...(has.has("elementTemplates") ? (["elementTemplates"] as const) : [])];
                for (const s of ["relations", "reviews", "types", "entries"] as const) await dropNewer(tx, s, workspaceId);
                await tx.selectorMap.deleteMany({ where: { workspaceId } });
                await tx.mediaFolder.deleteMany({ where: { workspaceId } });
                if (has.has("elementTemplates")) await tx.elementTemplate.deleteMany({ where: { workspaceId } });

                // Files uploaded since go to Deleted items (their bytes stay in storage).
                for (const part of chunks((await newerMedia(tx, workspaceId)).map((r) => r.id), MEDIA_CHUNK)) {
                    const newer = await tx.media.findMany({ where: { id: { in: part } } });
                    await tx.deletedItem.createMany({
                        data: newer.map((m) => ({
                            workspaceId,
                            kind: "media",
                            itemId: m.id,
                            title: m.filename,
                            detail: m.mimeType,
                            payload: JSON.parse(JSON.stringify({ media: m })) as Prisma.InputJsonValue,
                            deletedById: who.userId,
                            deletedBy: `${who.name ?? "Super Admin"} (master rollback)`,
                            purgeAt: new Date(Date.now() + BIN_DAYS * DAY_MS),
                        })),
                    });
                    await tx.media.deleteMany({ where: { id: { in: part } } });
                }

                await freeApiIds(tx, workspaceId);
                for (const s of ["types", "entries", "media", ...replaced] as Section[]) await putBack(tx, s, workspaceId);
                // Links to something that no longer exists are left out.
                const entry = (column: string) => `EXISTS (SELECT 1 FROM "ContentEntry" e WHERE e."id" = r."${column}" AND e."workspaceId" = $1)`;
                await putLinks(tx, "reviews", workspaceId, `${entry("entryId")} AND EXISTS (SELECT 1 FROM "User" u WHERE u."id" = r."reviewerId")`);
                await putLinks(tx, "relations", workspaceId, `${entry("fromId")} AND ${entry("toId")}`);
                await emptyBin(tx, workspaceId);
                return { undo, counts: { types: found.types ?? 0, entries: found.entries ?? 0, media: found.media ?? 0 } };
            },
            TX,
        );
        const made = await duringRollback(async (refuse) => {
            try {
                return await apply(refuse);
            } catch (e) {
                // Postgres ends one side of a deadlock; nothing was changed, so go again.
                const { code, message } = e as { code?: string; message?: string };
                if (code !== "P2034" && !/40P01|deadlock detected/i.test(message ?? "")) throw e;
                this.logger.warn(`rollback hit a deadlock, trying once more`);
                return apply(refuse);
            }
        });
        const undo = await this.saved(workspaceId, made.undo);
        const { counts } = made;
        await this.audit?.log({ workspaceId, action: "workspace.restore", resource: "WorkspaceBackup", resourceId: b.id, title: `rollback to ${b.createdAt.toISOString()}`, metadata: { backupTakenAt: b.createdAt, kind: b.kind, counts, undoBackupId: undo.id } });
        void this.webhooks?.dispatch(workspaceId, "workspace.restored", { backupId: b.id, takenAt: b.createdAt, counts });
        void this.cache?.delByPrefix(`dash:${workspaceId}:`);
        return { ok: true, restoredTo: b.createdAt, counts, undoBackupId: undo.id };
    }
}
