import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { Prisma, PrismaClient } from "@flowcms/db";
import { HealthController } from "../health/health.controller";
import { guardWrites, rollbackRunning } from "../prisma/rollback-guard";
import { BackupsController } from "./backups.controller";
import { BackupsService } from "./backups.service";

/**
 * Master rollback, against a live Postgres (gated on RUN_DB_TESTS): an editor
 * wipes the workspace's content and media, a Super Admin rolls back to the
 * snapshot, and everything is back, with an undo snapshot taken first.
 */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);

describe.skipIf(!RUN)("workspace backups and master rollback (integration)", () => {
    const prisma = new PrismaClient();
    const hooks: string[] = [];
    const backups = new BackupsService(prisma as never, undefined, { dispatch: async (_w: string, e: string) => void hooks.push(e) } as never, undefined, undefined);
    let workspaceId = "";
    const name = `Nearby ${uniq()}`;

    beforeAll(async () => {
        workspaceId = (await prisma.workspace.create({ data: { name, slug: `ws-${uniq()}` } })).id;
        const type = await prisma.contentType.create({ data: { workspaceId, name: "Service", apiId: "service", pluralApiId: "services", kind: "COLLECTION", schema: { fields: [] } } });
        const body = "<p>We dry out flooded basements, remove mould and rebuild. ".repeat(40) + "</p>";
        for (let i = 0; i < 30; i++) {
            const e = await prisma.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, status: "PUBLISHED", slug: `svc-${i}`, data: { title: `Service ${i}`, body } } });
            await prisma.contentVersion.create({ data: { entryId: e.id, data: { title: `Service ${i}` }, status: "PUBLISHED", versionNumber: 1 } });
        }
        await prisma.media.create({ data: { workspaceId, filename: "hero.webp", mimeType: "image/webp", size: 10, url: "/media/hero-key.webp", alt: "Hero" } });
        await prisma.mediaFolder.create({ data: { workspaceId, name: "heroes" } });
    });

    afterAll(async () => {
        await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    it("snapshots compactly and skips an unchanged daily one", async () => {
        const b = await backups.create(workspaceId, "manual", "before cleanup");
        expect(b.counts).toMatchObject({ types: 1, entries: 30, media: 1, folders: 1 });
        const raw = JSON.stringify(await prisma.contentEntry.findMany({ where: { workspaceId }, omit: { title: true } })).length;
        expect(b.sizeBytes).toBeLessThan(raw / 10); // repetitive content compresses hard
        const again = await backups.create(workspaceId, "daily");
        expect(again.id).toBe(b.id); // nothing changed: no new snapshot
    });

    it("rolls back a wiped workspace, and keeps an undo point", async () => {
        const [snap] = await backups.list(workspaceId);
        // The damage: everything deleted, plus a junk type and file added.
        await prisma.contentType.deleteMany({ where: { workspaceId } });
        await prisma.media.deleteMany({ where: { workspaceId } });
        await prisma.contentType.create({ data: { workspaceId, name: "Junk", apiId: "junk", pluralApiId: "junks", kind: "COLLECTION", schema: { fields: [] } } });
        await prisma.media.create({ data: { workspaceId, filename: "junk.png", mimeType: "image/png", size: 1, url: "/media/junk.png" } });

        await expect(backups.rollback(workspaceId, snap.id, "wrong name")).rejects.toThrow(/workspace name/);
        const res = await backups.rollback(workspaceId, snap.id, name);
        expect(res.counts).toMatchObject({ types: 1, entries: 30, media: 1 });

        expect(await prisma.contentEntry.count({ where: { workspaceId, status: "PUBLISHED" } })).toBe(30);
        expect(await prisma.contentType.findMany({ where: { workspaceId }, select: { apiId: true } })).toEqual([{ apiId: "service" }]);
        expect((await prisma.media.findMany({ where: { workspaceId } })).map((m) => m.filename)).toEqual(["hero.webp"]);
        expect(await prisma.mediaFolder.count({ where: { workspaceId } })).toBe(1);
        // The file added after the snapshot went to Deleted items, not away.
        expect(await prisma.deletedItem.count({ where: { workspaceId, kind: "media", title: "junk.png" } })).toBe(1);
        expect(hooks).toContain("workspace.restored");

        // The state before the rollback was kept, so the rollback can be undone.
        const undo = (await backups.list(workspaceId)).find((b) => b.id === res.undoBackupId);
        expect(undo?.kind).toBe("pre-rollback");
        expect(undo?.counts).toMatchObject({ types: 1, entries: 0, media: 1 });
    });

    it("keeps snapshots 2 days, always leaving the newest", async () => {
        await prisma.workspaceBackup.updateMany({ where: { workspaceId }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
        await backups.create(workspaceId, "manual");
        expect(await prisma.workspaceBackup.count({ where: { workspaceId } })).toBe(1);
    });

    const entryState = () => prisma.contentEntry.findMany({ where: { workspaceId }, orderBy: { id: "asc" } });
    const aType = () => prisma.contentType.findFirstOrThrow({ where: { workspaceId } });
    const add = async (slug: string) => prisma.contentEntry.create({ data: { workspaceId, contentTypeId: (await aType()).id, slug, data: { title: slug } } });
    const file = async (b: { data: AsyncIterable<Buffer> }) => {
        const parts: Buffer[] = [];
        for await (const p of b.data) parts.push(p);
        return Buffer.concat(parts);
    };
    /** A backup stored the way releases before 2.4.11 did: whole, in the row. */
    const stored = async (data: Buffer, counts: object, fileHash?: string) =>
        (await prisma.workspaceBackup.create({ data: { workspaceId, kind: "manual", counts, sizeBytes: data.length, data: new Uint8Array(data), fileHash } })).id;
    const oldSnapshot = async () => ({
        format: 1,
        takenAt: new Date().toISOString(),
        types: await prisma.contentType.findMany({ where: { workspaceId } }),
        entries: await prisma.contentEntry.findMany({ where: { workspaceId }, omit: { title: true } }),
        reviews: [],
        relations: [],
        selectorMaps: [],
        media: await prisma.media.findMany({ where: { workspaceId } }),
        folders: await prisma.mediaFolder.findMany({ where: { workspaceId } }),
    });
    const countsOf = (s: { types: unknown[]; entries: unknown[]; media: unknown[] }) => ({ types: s.types.length, entries: s.entries.length, media: s.media.length });
    const pack = (v: unknown) => brotliCompressSync(Buffer.from(JSON.stringify(v)));

    it("restores a snapshot made before 2.4.11 (one line of JSON, kept in the row)", async () => {
        const type = await aType();
        await prisma.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, slug: "old-one", data: { title: 'Old "quoted" \\', body: "line\nbreak [ { } ]" }, draftData: { title: "Draft" } } });
        const before = await entryState();
        const old = await oldSnapshot();
        const id = await stored(pack(old), countsOf(old));
        await prisma.contentEntry.deleteMany({ where: { workspaceId, slug: "old-one" } });
        await backups.rollback(workspaceId, id, name);
        expect(await entryState()).toEqual(before);
        const back = await file(await backups.download(workspaceId, id));
        expect(JSON.parse(brotliDecompressSync(back).toString("utf8")).format).toBe(1);
    });

    it("refuses a damaged snapshot before changing anything", async () => {
        const good = await backups.create(workspaceId, "manual");
        const text = brotliDecompressSync(await file(await backups.download(workspaceId, good.id)));
        const old = await oldSnapshot();
        const counts = countsOf(old);
        const { relations: _gone, ...noRelations } = old;
        void _gone;
        const before = await entryState();
        const bad = [
            await stored(brotliCompressSync(text.subarray(0, Math.floor(text.length / 2))), counts),
            await stored(pack({ format: 1 }), counts),
            await stored(pack({ ...old, entries: old.entries.slice(1) }), counts),
            await stored(pack(noRelations), counts),
            await stored(pack(old), counts, "not-the-hash-of-these-bytes"),
        ];
        const count = (await backups.list(workspaceId)).length;
        for (const id of bad) await expect(backups.rollback(workspaceId, id, name)).rejects.toThrow(/can't be read/);
        await expect(backups.rollback(workspaceId, await stored(pack({ format: 2 }), counts), name)).rejects.toThrow(/newer version/);
        expect(await entryState()).toEqual(before);
        expect((await backups.list(workspaceId)).length).toBe(count + 1); // no safety copy was needed

        // One changed byte in a stored piece is caught by the file's hash.
        const piece = await prisma.workspaceBackupPiece.findUniqueOrThrow({ where: { backupId_seq: { backupId: good.id, seq: 0 } } });
        piece.data[piece.data.length >> 1] ^= 1;
        await prisma.workspaceBackupPiece.update({ where: { backupId_seq: { backupId: good.id, seq: 0 } }, data: { data: piece.data } });
        await expect(backups.rollback(workspaceId, good.id, name)).rejects.toThrow(/can't be read/);
    });

    it("keeps version history, and can restore a snapshot older than 2 days", async () => {
        const snap = await backups.create(workspaceId, "manual");
        await prisma.workspaceBackup.update({ where: { id: snap.id }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
        const entry = await prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, slug: "old-one" } });
        await prisma.contentVersion.create({ data: { entryId: entry.id, data: {}, status: "DRAFT", versionNumber: 1 } });
        await prisma.contentEntry.update({ where: { id: entry.id }, data: { slug: "renamed" } });
        await backups.rollback(workspaceId, snap.id, name);
        expect((await prisma.contentEntry.findUniqueOrThrow({ where: { id: entry.id } })).slug).toBe("old-one");
        expect(await prisma.contentVersion.count({ where: { entryId: entry.id } })).toBe(1);
    });

    it("takes every table from the same moment", async () => {
        const type = await aType();
        let wrote = false;
        const during = prisma.$extends({
            query: {
                async $queryRawUnsafe({ args, query }) {
                        const rows = await query(args);
                        if (!String(args[0]).includes('"snapshot_types"')) return rows;
                        if (!wrote) await prisma.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, slug: "mid-backup", data: {} } });
                        wrote = true;
                        return rows;
                },
            },
        });
        const total = await prisma.contentEntry.count({ where: { workspaceId } });
        const b = await new BackupsService(during as never).create(workspaceId, "manual");
        expect((b.counts as { entries: number }).entries).toBe(total);
        expect(await prisma.contentEntry.count({ where: { workspaceId } })).toBe(total + 1);
    });

    /** A client like the app's, running `meanwhile` once inside a rollback, after its safety copy has read the entries. */
    const app = (meanwhile: () => Promise<void>) => {
        const url = process.env.DATABASE_URL!;
        const pooled = `${url}${url.includes("?") ? "&" : "?"}connection_limit=5&pool_timeout=3`;
        const client = guardWrites(new PrismaClient({ datasourceUrl: pooled }));
        let ran = false;
        const during = client.$extends({
            query: {
                async $queryRawUnsafe({ args, query }) {
                    const rows = await query(args);
                    if (!ran && rollbackRunning() && String(args[0]).includes('"snapshot_entries"')) {
                        ran = true;
                        await meanwhile();
                    }
                    return rows;
                },
            },
        });
        return { client, service: new BackupsService(during as never) };
    };
    /** Run outside the rollback's own context, as another request would. */
    const request = AsyncLocalStorage.snapshot();

    it("refuses saves at once during a rollback, while reads and health stay up", async () => {
        const snap = await backups.create(workspaceId, "manual");
        const type = await aType();
        const entry = await add("to-edit");
        const results: string[] = [];
        let healthy: unknown;
        let read = 0;
        let waited = 0;
        const { client, service } = app(() =>
            request(async () => {
                const started = Date.now();
                const data = { workspaceId, contentTypeId: type.id, slug: "typed-meanwhile", data: {} };
                const saves = [
                    ...Array.from({ length: 8 }, () => () => client.contentEntry.create({ data })),
                    () => client.contentEntry.update({ where: { id: entry.id }, data: { slug: "changed" } }),
                    () => client.$transaction(async (tx) => tx.contentEntry.create({ data })),
                    () => client.$transaction([client.$executeRaw`SELECT pg_advisory_xact_lock(1)`, client.contentEntry.create({ data })]),
                    () => client.media.create({ data: { workspaceId, filename: "a.png", mimeType: "image/png", size: 1, url: "/media/a.png" } }),
                    () => client.contentVersion.create({ data: { entryId: entry.id, data: {}, status: "DRAFT", versionNumber: 9 } }),
                ];
                await Promise.all(saves.map((save) => save().then(() => results.push("saved"), (e: Error) => results.push(e.message))));
                healthy = await new HealthController(client as never).check({ status: () => undefined } as never);
                read = (await Promise.all(Array.from({ length: 10 }, () => client.contentEntry.count({ where: { workspaceId } })))).length;
                waited = Date.now() - started;
            }),
        );
        await service.rollback(workspaceId, snap.id, name);
        expect(results).toHaveLength(13);
        expect(new Set(results)).toEqual(new Set(["A rollback is running, try again shortly."]));
        expect(healthy).toMatchObject({ status: "ok" });
        expect(read).toBe(10);
        expect(waited).toBeLessThan(2000);
        // The flag is down again.
        await client.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, slug: "after", data: {} } });
        await client.$disconnect();
    }, 30_000);

    it("makes a save from a second copy of the app wait, and keeps it", async () => {
        const snap = await backups.create(workspaceId, "manual");
        const type = await aType();
        const other = new PrismaClient(); // a second copy: it has no refusal
        let write: Promise<unknown> | undefined;
        let landed = false;
        let landedEarly = true;
        const { client, service } = app(async () => {
            write = other.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, slug: "other-copy", data: {} } }).then(() => void (landed = true));
            await new Promise((r) => setTimeout(r, 300));
            landedEarly = landed;
        });
        await service.rollback(workspaceId, snap.id, name);
        await write;
        expect(landedEarly).toBe(false);
        expect(await prisma.contentEntry.count({ where: { workspaceId, slug: "other-copy" } })).toBe(1);
        await other.$disconnect();
        await client.$disconnect();
    }, 30_000);

    it("tries once more after a deadlock, and lifts the refusal when a rollback fails", async () => {
        const snap = await backups.create(workspaceId, "manual");
        let failures = 1;
        let message = "deadlock detected";
        const failing = guardWrites(new PrismaClient()).$extends({
            query: {
                async $executeRawUnsafe({ args, query }) {
                    if (String(args[0]).startsWith("LOCK TABLE") && failures-- > 0) throw new Error(message);
                    return query(args);
                },
            },
        });
        const service = new BackupsService(failing as never);
        await service.rollback(workspaceId, snap.id, name);
        expect(failures).toBeLessThan(0); // locked twice
        failures = 2;
        await expect(service.rollback(workspaceId, snap.id, name)).rejects.toThrow(/deadlock/);
        failures = 1;
        message = "disk full";
        await expect(service.rollback(workspaceId, snap.id, name)).rejects.toThrow(/disk full/);
        expect(rollbackRunning()).toBe(false);
        await failing.$disconnect();
    }, 30_000);

    it("leaves out a review whose reviewer is gone, and handles swapped API ids", async () => {
        const reviewer = await prisma.user.create({ data: { email: `${uniq()}@example.com` } });
        const entry = await add("reviewed");
        await prisma.contentReview.create({ data: { entryId: entry.id, reviewerId: reviewer.id, decision: "APPROVED" } });
        const second = await prisma.contentType.create({ data: { workspaceId, name: "Post", apiId: "post", pluralApiId: "posts", kind: "COLLECTION", schema: { fields: [] } } });
        const first = await prisma.contentType.findFirstOrThrow({ where: { workspaceId, apiId: "service" } });
        const snap = await backups.create(workspaceId, "manual");
        await prisma.user.delete({ where: { id: reviewer.id } });
        await prisma.contentType.update({ where: { id: first.id }, data: { apiId: "tmp" } });
        await prisma.contentType.update({ where: { id: second.id }, data: { apiId: "service" } });
        await prisma.contentType.update({ where: { id: first.id }, data: { apiId: "post" } });
        await backups.rollback(workspaceId, snap.id, name);
        expect((await prisma.contentType.findUniqueOrThrow({ where: { id: first.id } })).apiId).toBe("service");
        expect((await prisma.contentType.findUniqueOrThrow({ where: { id: second.id } })).apiId).toBe("post");
        expect(await prisma.contentReview.count({ where: { entryId: entry.id } })).toBe(0);
        await prisma.contentType.delete({ where: { id: second.id } });
    });

    it("stores a big file in pieces, and downloads that are cut short don't crash", async () => {
        const type = await aType();
        await prisma.contentEntry.createMany({ data: Array.from({ length: 40 }, (_, i) => ({ workspaceId, contentTypeId: type.id, slug: `big-${i}`, data: { body: randomBytes(300_000).toString("base64") } })) });
        const before = await entryState();
        const b = await backups.create(workspaceId, "manual");
        expect(await prisma.workspaceBackupPiece.count({ where: { backupId: b.id } })).toBeGreaterThan(3);
        const data = await file(await backups.download(workspaceId, b.id));
        expect(data.length).toBe(b.sizeBytes);
        expect(JSON.parse(brotliDecompressSync(data).toString("utf8")).entries).toHaveLength(before.length);
        await prisma.contentEntry.deleteMany({ where: { workspaceId, slug: { startsWith: "big-" } } });
        await backups.rollback(workspaceId, b.id, name);
        expect(await entryState()).toEqual(before);

        // Over HTTP: the browser gives up, then the backup is deleted part way through.
        const controller = new BackupsController(backups);
        const app = express();
        let finished = 0;
        app.get("/d", (_req, res) => void controller.download({ workspaceId, role: { key: "super_admin" } } as never, b.id, res).then(() => finished++));
        const server = app.listen(0);
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/d`;
        const stop = new AbortController();
        const first = await fetch(url, { signal: stop.signal });
        await first.body!.getReader().read();
        stop.abort();
        await expect.poll(() => finished).toBe(1);

        const second = await fetch(url);
        const reader = second.body!.getReader();
        await reader.read();
        await prisma.workspaceBackup.delete({ where: { id: b.id } });
        await expect(
            (async () => {
                let got = 0;
                for (let r = await reader.read(); !r.done; r = await reader.read()) got += r.value.length;
                if (got < b.sizeBytes - (2 << 20)) throw new Error("cut off");
            })(),
        ).rejects.toThrow();
        await expect.poll(() => finished).toBe(2);
        server.close();
    }, 60_000);

    it("drops an unchanged daily snapshot without leaving pieces behind", async () => {
        const b = await backups.create(workspaceId, "manual");
        const pieces = () => prisma.workspaceBackupPiece.count({ where: { backup: { workspaceId } } });
        const n = await pieces();
        expect((await backups.create(workspaceId, "daily")).id).toBe(b.id);
        expect(await pieces()).toBe(n);
    });

    it("restores every kind of value exactly, and brings binned entries back with their versions", async () => {
        const type = await aType();
        const body = { title: "Odd \u2028 \"one\" \\ \u00e9 \ud83d\ude00", none: null, big: 12345678901234, small: 0.1, list: [[], {}, [null, "a\nb"]] };
        const all = await prisma.contentEntry.create({
            data: { workspaceId, contentTypeId: type.id, slug: "odd", locale: "fr", data: body, draftData: { title: "x", at: null }, draftApproved: true, status: "SCHEDULED", scheduledAt: new Date("2027-03-04T05:06:07.089Z"), firstPublishedAt: new Date("1999-12-31T23:59:59.999Z") },
        });
        const nulls = await prisma.contentEntry.create({ data: { workspaceId, contentTypeId: type.id, data: Prisma.JsonNull } });
        const gone = await add("binned");
        await prisma.entryRelation.create({ data: { workspaceId, fromId: all.id, fromField: "city", fromTypeId: type.id, toId: nulls.id } });
        await prisma.media.create({ data: { workspaceId, filename: "tags.png", mimeType: "image/png", size: 3, url: "/media/tags.png", tags: ["a b", 'c"d'] } });
        const state = async () => ({
            entries: await entryState(),
            relations: await prisma.entryRelation.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
            media: await prisma.media.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
            types: await prisma.contentType.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
        });
        const before = await state();
        const snap = await backups.create(workspaceId, "manual");

        await prisma.contentEntry.update({ where: { id: all.id }, data: { data: { title: "broken" }, draftData: Prisma.DbNull, status: "DRAFT", scheduledAt: null } });
        await prisma.contentEntry.delete({ where: { id: nulls.id } });
        const version = { id: `v${uniq()}`, entryId: gone.id, data: { title: "was" }, status: "DRAFT", versionNumber: 4, createdAt: new Date().toISOString() };
        await prisma.contentEntry.delete({ where: { id: gone.id } });
        await prisma.deletedItem.create({ data: { workspaceId, kind: "entry", itemId: gone.id, title: "binned", purgeAt: new Date(Date.now() + 1e9), payload: { versions: [version, null] } } });
        await prisma.media.updateMany({ where: { workspaceId, filename: "tags.png" }, data: { tags: [] } });

        await backups.rollback(workspaceId, snap.id, name);
        expect(await state()).toEqual(before);
        expect(await prisma.contentVersion.findMany({ where: { entryId: gone.id } })).toMatchObject([{ id: version.id, versionNumber: 4, label: "published", data: { title: "was" } }]);
        expect(await prisma.deletedItem.count({ where: { workspaceId, kind: "entry" } })).toBe(0);
    }, 60_000);

    it("answers a screen at once, one at a time, and says how it ended", async () => {
        const first = backups.start(workspaceId, "asked");
        expect(backups.status(workspaceId).running).toMatchObject({ kind: "snapshot" });
        await expect(backups.start(workspaceId)).rejects.toThrow(/already running/);
        expect(await first).toMatchObject({ kind: "manual", note: "asked" });
        expect(backups.status(workspaceId)).toMatchObject({ running: null, last: { ok: true, kind: "snapshot" } });
        await expect(backups.startRollback(workspaceId, "nope", name)).rejects.toThrow(/not found/);
        expect(backups.status(workspaceId).last).toMatchObject({ ok: false, message: "Backup not found." });
    });

    it("backs up the other workspaces when one fails", async () => {
        const other = await prisma.workspace.create({ data: { name: "Other", slug: `ws-${uniq()}` } });
        const service = new BackupsService(prisma as never);
        const create = service.create.bind(service);
        service.create = (id, ...rest) => (id === workspaceId ? Promise.reject(new Error("disk full")) : create(id, ...rest));
        await prisma.workspaceBackup.deleteMany({ where: { workspaceId, kind: "daily" } });
        await service.daily();
        expect(await prisma.workspaceBackup.count({ where: { workspaceId: other.id, kind: "daily" } })).toBe(1);
        await prisma.workspace.delete({ where: { id: other.id } });
    });

    it("keeps only the newest five snapshots taken before bulk deletes", async () => {
        for (let i = 0; i < 7; i++) await backups.beforeBulkDelete(workspaceId, 100, "entries");
        expect(await prisma.workspaceBackup.count({ where: { workspaceId, kind: "pre-bulk-delete" } })).toBe(5);
        await backups.beforeBulkDelete(workspaceId, 4, "entries"); // too few to need one
        expect((await backups.list(workspaceId))[0].note).toBe("before deleting 100 entries");
    }, 60_000);

    it("rolls back more rows than one statement can name (32,767)", async () => {
        const type = await aType();
        const make = (prefix: string, n: number) => prisma.contentEntry.createMany({ data: Array.from({ length: n }, (_, i) => ({ workspaceId, contentTypeId: type.id, slug: `${prefix}-${i}`, data: { title: `${prefix} ${i}` } })) });
        await prisma.contentEntry.deleteMany({ where: { workspaceId } });
        await make("city", 34_000);
        const b = await backups.create(workspaceId, "manual");
        await make("junk", 600);
        await prisma.$executeRaw`DELETE FROM "ContentEntry" WHERE "workspaceId" = ${workspaceId} AND "slug" LIKE 'city-1%'`;
        const res = await backups.rollback(workspaceId, b.id, name);
        expect(res.counts.entries).toBe(34_000);
        expect(await prisma.contentEntry.count({ where: { workspaceId, slug: { startsWith: "city-" } } })).toBe(34_000);
        expect(await prisma.contentEntry.count({ where: { workspaceId } })).toBe(34_000);
    }, 120_000);
});
