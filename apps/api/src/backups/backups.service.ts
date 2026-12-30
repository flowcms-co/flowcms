import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@flowcms/db";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { WebhooksService } from "../webhooks/webhooks.service";
import { CacheService } from "../cache/cache.service";
import { AuditService } from "../audit/audit.service";
import { currentActor } from "../common/request-context";
import { duringRollback } from "../prisma/rollback-guard";
import { BATCH, NewerSnapshotError, SECTIONS, readSnapshot, writeSnapshot, type Row, type Section } from "./snapshot-stream";
import { presentStored } from "../common/actor";

const DAY_MS = 86_400_000;
/** Snapshots are kept 2 days, then deleted to save space (the newest one is
 *  always kept). Shorter than the 30-day bin, so every file a kept snapshot names
 *  is still in storage. */
const KEEP_DAYS = 2;
const KEEP_MIN = 1;
/** How long files removed by a rollback stay in Deleted items. */
const BIN_DAYS = 30;

/** Reading or restoring a very large workspace takes minutes, far past
 *  Prisma's 5 second default for a transaction. */
const TX = { timeout: 30 * 60_000, maxWait: 30_000 };
/** Ids per delete or lookup; Postgres takes 32,767 values in one statement. */
const ID_CHUNK = 10_000;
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

/** Every row of a table, a batch at a time, in id order. The ids are read once
 *  and each batch is fetched by primary key: paging with "id after the last one"
 *  re-sorts the whole workspace per batch until Postgres has fresh statistics,
 *  as it hasn't just after a large import. */
async function* batched(section: Section, list: () => PromiseLike<{ id: string }[]>, load: (page: { where: { id: { in: string[] } }; orderBy: { id: "asc" } }) => PromiseLike<unknown[]>) {
    const ids = (await list()).map((r) => r.id);
    if (!ids.length) yield { section, rows: [] };
    for (const part of chunks(ids, BATCH)) yield { section, rows: await load({ where: { id: { in: part } }, orderBy: { id: "asc" } }) };
}

/** Create the rows that are gone and update only those that differ, so putting
 *  back a mostly unchanged workspace stays quick. */
async function restoreRows(
    rows: Row[],
    current: (ids: string[]) => Promise<{ id: string }[]>,
    create: (data: Row[]) => Promise<unknown>,
    update: (id: string, data: Row) => Promise<unknown>,
    toData: (r: Row) => Row,
) {
    const now = new Map((await current(rows.map((r) => r.id))).map((r) => [r.id, JSON.parse(JSON.stringify(r)) as unknown]));
    const gone = rows.filter((r) => !now.has(r.id));
    if (gone.length) await create(gone.map(toData));
    for (const r of rows) if (now.has(r.id) && !isDeepStrictEqual(now.get(r.id), toData(r))) await update(r.id, toData(r));
}

/** A bulk delete of at least this many items takes a snapshot first. */
export const BULK_DELETE_SNAPSHOT_AT = 5;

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
    /** One snapshot or rollback runs at a time, so two never stack up in memory. */
    private queue: Promise<unknown> = Promise.resolve();
    /** Backups being restored right now, which must not be pruned meanwhile. */
    private readonly restoring = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        @Optional() private readonly redis?: RedisService,
        @Optional() private readonly webhooks?: WebhooksService,
        @Optional() private readonly cache?: CacheService,
        @Optional() private readonly audit?: AuditService,
    ) {}

    onModuleInit() {
        this.timer = setInterval(() => void this.daily(), 3_600_000);
        this.timer.unref?.();
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
    }

    /** Take a daily snapshot of every workspace that hasn't had one in 24 hours
     *  (skipped when nothing changed), and prune old ones. */
    async daily(): Promise<number> {
        try {
            if (this.redis && !(await this.redis.tryAcquire("sched:backups", 55 * 60_000))) return 0;
            const since = new Date(Date.now() - DAY_MS);
            const workspaces = await this.prisma.workspace.findMany({ where: { backups: { none: { kind: "daily", createdAt: { gte: since } } } }, select: { id: true } });
            for (const w of workspaces) await this.create(w.id, "daily");
            return workspaces.length;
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
     * Build a snapshot inside `tx`: read the workspace a batch at a time and store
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
        const ws = { workspaceId };
        const inOrder = { select: { id: true }, orderBy: { id: "asc" } } as const;
        async function* all() {
            yield* batched("types", () => tx.contentType.findMany({ where: ws, ...inOrder }), (p) => tx.contentType.findMany(p));
            // The title column is generated by the database from data; never copied.
            yield* batched("entries", () => tx.contentEntry.findMany({ where: ws, ...inOrder }), (p) => tx.contentEntry.findMany({ ...p, omit: { title: true } }));
            yield* batched("reviews", () => tx.contentReview.findMany({ where: { entry: ws }, ...inOrder }), (p) => tx.contentReview.findMany(p));
            yield* batched("relations", () => tx.entryRelation.findMany({ where: ws, ...inOrder }), (p) => tx.entryRelation.findMany(p));
            yield* batched("selectorMaps", () => tx.selectorMap.findMany({ where: ws, ...inOrder }), (p) => tx.selectorMap.findMany(p));
            yield* batched("media", () => tx.media.findMany({ where: ws, ...inOrder }), (p) => tx.media.findMany(p));
            yield* batched("folders", () => tx.mediaFolder.findMany({ where: ws, ...inOrder }), (p) => tx.mediaFolder.findMany(p));
            yield* batched("elementTemplates", () => tx.elementTemplate.findMany({ where: ws, ...inOrder }), (p) => tx.elementTemplate.findMany(p));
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
        await this.prune(workspaceId);
        if (fresh && row.kind !== "daily") await this.audit?.log({ workspaceId, action: "workspace.backup", resource: "WorkspaceBackup", resourceId: row.id, title: row.kind, metadata: { counts: row.counts as Prisma.InputJsonValue, ...(row.note ? { note: row.note } : {}) } });
        return presentBackup(row);
    }

    /** Drop snapshots past 2 days, always keeping the newest one. */
    private async prune(workspaceId: string) {
        const keep = await this.prisma.workspaceBackup.findMany({ where: { workspaceId }, orderBy: { createdAt: "desc" }, take: KEEP_MIN, select: { id: true } });
        await this.prisma.workspaceBackup.deleteMany({ where: { workspaceId, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * DAY_MS) }, id: { notIn: [...keep.map((k) => k.id), ...this.restoring] } } });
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
     * Read the whole file through before anything is touched: the bytes must be
     * the ones stored, and the rows as many as were counted. Returns what the
     * rollback needs to know up front.
     */
    private async check(id: string, size: number, fileHash: string | null, counts: Prisma.JsonValue) {
        const bytes = createHash("sha256");
        let read = 0;
        async function* hashed(from: AsyncIterable<Buffer>) {
            for await (const part of from) {
                bytes.update(part);
                read += part.length;
                yield part;
            }
        }
        const ids = { types: new Set<string>(), entries: new Set<string>(), media: new Set<string>() };
        const apiIds = new Map<string, unknown>();
        const found = Object.fromEntries(SECTIONS.map((s) => [s, 0])) as Record<Section, number>;
        const has = new Set<Section>();
        for await (const { section, rows } of readSnapshot(hashed(this.pieces(id, size)))) {
            has.add(section);
            found[section] += rows.length;
            if (section === "types") for (const r of rows) apiIds.set(r.id, r.apiId);
            if (section === "types" || section === "entries" || section === "media") for (const r of rows) ids[section].add(r.id);
        }
        const counted = (counts ?? {}) as Partial<Record<Section, number>>;
        if (typeof counted.types !== "number" || typeof counted.entries !== "number") throw new Error("No row counts.");
        if (SECTIONS.some((s) => counted[s] !== undefined && counted[s] !== found[s])) throw new Error("Row counts differ.");
        if (read !== size || (fileHash && bytes.digest("hex") !== fileHash)) throw new Error("The stored file has changed.");
        return { ids, apiIds, has };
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

    private async restore(workspaceId: string, id: string) {
        const b = await this.prisma.workspaceBackup.findFirst({ where: { id, workspaceId }, select: { id: true, kind: true, sizeBytes: true, fileHash: true, counts: true, createdAt: true } });
        if (!b) throw new NotFoundException("Backup not found.");
        let checked: Awaited<ReturnType<BackupsService["check"]>>;
        try {
            checked = await this.check(b.id, b.sizeBytes, b.fileHash, b.counts);
        } catch (e) {
            if (e instanceof NewerSnapshotError) throw new BadRequestException("This backup was made by a newer version.");
            this.logger.warn(`backup ${b.id} can't be read: ${e instanceof Error ? e.message : e}`);
            throw new BadRequestException("This backup can't be read.");
        }
        const { ids, apiIds, has } = checked;
        const who = currentActor();
        const ws = { workspaceId };
        const byId = (list: string[]) => ({ id: { in: list } });

        const apply = () => this.prisma.$transaction(
            async (tx) => {
                // Saves already under way are waited for, longer than a save would wait.
                await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '60s'`);
                await tx.$executeRawUnsafe(LOCK_CONTENT);
                // The state being replaced, taken with writes already held off.
                const undo = await this.build(tx, workspaceId, "pre-rollback", `before rolling back to ${b.createdAt.toISOString()}`);

                // Reviews, links, mappings and folders are replaced outright.
                await tx.contentReview.deleteMany({ where: { entry: ws } });
                await tx.entryRelation.deleteMany({ where: ws });
                await tx.selectorMap.deleteMany({ where: ws });
                if (has.has("elementTemplates")) await tx.elementTemplate.deleteMany({ where: ws });
                await tx.mediaFolder.deleteMany({ where: ws });

                // Gone from the snapshot's world: types and entries made since (their
                // versions go with them by cascade).
                const newTypes = (await tx.contentType.findMany({ where: ws, select: { id: true } })).filter((r) => !ids.types.has(r.id));
                for (const part of chunks(newTypes.map((r) => r.id), ID_CHUNK)) await tx.contentType.deleteMany({ where: byId(part) });
                const newEntries = (await tx.contentEntry.findMany({ where: ws, select: { id: true } })).filter((r) => !ids.entries.has(r.id));
                for (const part of chunks(newEntries.map((r) => r.id), ID_CHUNK)) await tx.contentEntry.deleteMany({ where: byId(part) });

                // Files uploaded since go to Deleted items (their bytes stay in storage).
                const newMedia = (await tx.media.findMany({ where: ws, select: { id: true } })).filter((r) => !ids.media.has(r.id));
                for (const part of chunks(newMedia.map((r) => r.id), BATCH)) {
                    const newer = await tx.media.findMany({ where: byId(part) });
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
                    await tx.media.deleteMany({ where: byId(part) });
                }

                const own = (r: Row): Row => ({ ...r, workspaceId });
                // Content types that swapped API ids would collide one at a time.
                for (const t of await tx.contentType.findMany({ where: ws, select: { id: true, apiId: true } })) {
                    if (apiIds.has(t.id) && apiIds.get(t.id) !== t.apiId) await tx.contentType.update({ where: { id: t.id }, data: { apiId: `__restore_${t.id}` } });
                }

                for await (const batch of readSnapshot(this.pieces(b.id, b.sizeBytes, tx))) {
                    const { section } = batch;
                    let { rows } = batch;
                    // Rows pointing at something that no longer exists are left out.
                    if (section === "reviews") {
                        const reviewers = await tx.user.findMany({ where: { id: { in: rows.map((r) => r.reviewerId as string) } }, select: { id: true } });
                        const here = new Set(reviewers.map((u) => u.id));
                        rows = rows.filter((r) => here.has(r.reviewerId as string) && ids.entries.has(r.entryId as string));
                    } else if (section === "relations") rows = rows.filter((r) => ids.entries.has(r.fromId as string) && ids.entries.has(r.toId as string));
                    if (!rows.length) continue;
                    // The rows were written by this service from these same tables.
                    const many = { data: rows as never, skipDuplicates: true };
                    if (section === "types")
                        await restoreRows(
                            rows,
                            (list) => tx.contentType.findMany({ where: byId(list) }),
                            (data) => tx.contentType.createMany({ data: data as never }),
                            (rowId, data) => tx.contentType.update({ where: { id: rowId }, data: data as never }),
                            own,
                        );
                    else if (section === "entries")
                        await restoreRows(
                            rows,
                            (list) => tx.contentEntry.findMany({ where: byId(list), omit: { title: true } }),
                            (data) => tx.contentEntry.createMany({ data: data.map((e) => ({ ...e, draftData: e.draftData ?? Prisma.DbNull })) as never }),
                            (rowId, e) => tx.contentEntry.update({ where: { id: rowId }, data: { ...e, draftData: e.draftData ?? Prisma.DbNull } as never }),
                            own,
                        );
                    else if (section === "media")
                        await restoreRows(
                            rows,
                            (list) => tx.media.findMany({ where: byId(list) }),
                            (data) => tx.media.createMany({ data: data as never }),
                            (rowId, data) => tx.media.update({ where: { id: rowId }, data: data as never }),
                            own,
                        );
                    else if (section === "reviews") await tx.contentReview.createMany(many);
                    else if (section === "relations") await tx.entryRelation.createMany(many);
                    else if (section === "selectorMaps") await tx.selectorMap.createMany(many);
                    else if (section === "folders") await tx.mediaFolder.createMany(many);
                    else if (section === "elementTemplates") await tx.elementTemplate.createMany(many);
                }

                // Entries that come back from Deleted items bring their version history.
                const binned = await tx.deletedItem.findMany({ where: { ...ws, kind: "entry" }, select: { id: true, itemId: true } });
                for (const part of chunks(binned.filter((d) => ids.entries.has(d.itemId)).map((d) => d.id), 100)) {
                    for (const d of await tx.deletedItem.findMany({ where: byId(part) })) {
                        const versions = ((d.payload as { versions?: Prisma.ContentVersionCreateManyInput[] }).versions ?? []).filter((v) => !!v);
                        if (versions.length) await tx.contentVersion.createMany({ data: versions, skipDuplicates: true });
                    }
                    await tx.deletedItem.deleteMany({ where: byId(part) });
                }
                const binnedMedia = await tx.deletedItem.findMany({ where: { ...ws, kind: "media" }, select: { id: true, itemId: true } });
                for (const part of chunks(binnedMedia.filter((d) => ids.media.has(d.itemId)).map((d) => d.id), ID_CHUNK)) await tx.deletedItem.deleteMany({ where: byId(part) });
                return undo;
            },
            TX,
        );
        const made = await duringRollback(async () => {
            try {
                return await apply();
            } catch (e) {
                // Postgres ends one side of a deadlock; nothing was changed, so go again.
                const { code, message } = e as { code?: string; message?: string };
                if (code !== "P2034" && !/40P01|deadlock detected/i.test(message ?? "")) throw e;
                this.logger.warn(`rollback hit a deadlock, trying once more`);
                return apply();
            }
        });
        const undo = await this.saved(workspaceId, made);

        const counts = { types: ids.types.size, entries: ids.entries.size, media: ids.media.size };
        await this.audit?.log({ workspaceId, action: "workspace.restore", resource: "WorkspaceBackup", resourceId: b.id, title: `rollback to ${b.createdAt.toISOString()}`, metadata: { backupTakenAt: b.createdAt, kind: b.kind, counts, undoBackupId: undo.id } });
        void this.webhooks?.dispatch(workspaceId, "workspace.restored", { backupId: b.id, takenAt: b.createdAt, counts });
        void this.cache?.delByPrefix(`dash:${workspaceId}:`);
        return { ok: true, restoredTo: b.createdAt, counts, undoBackupId: undo.id };
    }
}
