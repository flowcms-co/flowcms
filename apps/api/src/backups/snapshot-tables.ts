/**
 * The database side of a snapshot. Postgres writes each row's JSON, compares rows
 * and puts them back itself, in whole sets: nothing here loads rows into the app
 * as objects, so a million entries take minutes and no more memory than a hundred.
 */
import { Prisma } from "@flowcms/db";
import type { SnapshotBatch, Section } from "./snapshot-stream";

type Tx = Prisma.TransactionClient;
type Column = { name: string; timestamp: boolean; json: boolean; required: boolean };

/** The table behind each section, and which of its rows belong to workspace $1. */
const TABLES: Record<Section, { table: string; mine: string }> = {
    types: { table: "ContentType", mine: `x."workspaceId" = $1` },
    entries: { table: "ContentEntry", mine: `x."workspaceId" = $1` },
    reviews: { table: "ContentReview", mine: `EXISTS (SELECT 1 FROM "ContentEntry" e WHERE e."id" = x."entryId" AND e."workspaceId" = $1)` },
    relations: { table: "EntryRelation", mine: `x."workspaceId" = $1` },
    selectorMaps: { table: "SelectorMap", mine: `x."workspaceId" = $1` },
    media: { table: "Media", mine: `x."workspaceId" = $1` },
    folders: { table: "MediaFolder", mine: `x."workspaceId" = $1` },
    elementTemplates: { table: "ElementTemplate", mine: `x."workspaceId" = $1` },
};

/** How much JSON is read per round trip, and the most rows. */
const READ_BYTES = 2 << 20;
const READ_ROWS = 2_000;

/** A table's stored columns. Ones the database works out itself (an entry's title) are never copied. */
async function columnsOf(tx: Tx, table: string): Promise<Column[]> {
    const rows = await tx.$queryRaw<{ name: string; type: string; required: boolean }[]>`
        SELECT a.attname::text AS "name", format_type(a.atttypid, NULL) AS "type", a.attnotnull AS "required" FROM pg_attribute a
        WHERE a.attrelid = ${`"${table}"`}::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum`;
    return rows.map((r) => ({ name: r.name, timestamp: r.type.startsWith("timestamp"), json: r.type === "jsonb", required: r.required }));
}

/** Every row of a section as JSON text, in id order, a few MB at a time. One cursor:
 *  paging by id instead re-sorts the whole workspace per page until Postgres has fresh
 *  statistics, as it hasn't just after a large import. */
export async function* readTable(tx: Tx, section: Section, workspaceId: string): AsyncGenerator<SnapshotBatch> {
    const { table, mine } = TABLES[section];
    const columns = (await columnsOf(tx, table)).map((c) => (c.timestamp ? `to_char(x."${c.name}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${c.name}"` : `x."${c.name}"`));
    const cursor = `snapshot_${section}`;
    await tx.$executeRawUnsafe(
        `DECLARE "${cursor}" NO SCROLL CURSOR FOR SELECT row_to_json(r)::text AS "row" FROM (SELECT ${columns.join(", ")} FROM "${table}" x WHERE ${mine} ORDER BY x."id") r`,
        workspaceId,
    );
    let any = false;
    for (let take = 100; ; ) {
        const rows = (await tx.$queryRawUnsafe<{ row: string }[]>(`FETCH ${take} FROM "${cursor}"`)).map((r) => r.row);
        if (rows.length || !any) yield { section, rows };
        any = true;
        if (rows.length < take) break;
        const bytes = rows.reduce((n, r) => n + r.length, 0);
        take = Math.min(READ_ROWS, take * 2, Math.max(1, Math.floor((take * READ_BYTES) / bytes)));
    }
    await tx.$executeRawUnsafe(`CLOSE "${cursor}"`);
}

const temp = (section: Section) => `"restore_${section}"`;

/** Copy a snapshot into temporary tables (one per section, dropped with the transaction). */
export async function stage(tx: Tx, batches: AsyncIterable<SnapshotBatch>): Promise<{ counts: Record<string, number>; has: Set<Section> }> {
    const counts: Record<string, number> = {};
    for (const s of Object.keys(TABLES)) await tx.$executeRawUnsafe(`CREATE TEMP TABLE ${temp(s as Section)} ("id" text NOT NULL, "row" jsonb NOT NULL) ON COMMIT DROP`);
    const has = new Set<Section>();
    for await (const { section, rows } of batches) {
        if (!TABLES[section]) continue;
        has.add(section);
        counts[section] = (counts[section] ?? 0) + rows.length;
        if (rows.length) await tx.$executeRawUnsafe(`INSERT INTO ${temp(section)} SELECT v ->> 'id', v FROM jsonb_array_elements($1::jsonb) v`, `[${rows.join(",")}]`);
    }
    for (const s of has) {
        await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX ON ${temp(s)} ("id")`);
        await tx.$executeRawUnsafe(`ANALYZE ${temp(s)}`);
    }
    return { counts, has };
}

/** The columns a snapshot holds (one made before a column existed leaves it alone),
 *  and the same read back out of its JSON, always as this workspace's own. */
async function mapping(tx: Tx, section: Section) {
    const { table } = TABLES[section];
    const keys = new Set((await tx.$queryRawUnsafe<{ key: string }[]>(`SELECT jsonb_object_keys("row") AS "key" FROM (SELECT "row" FROM ${temp(section)} LIMIT 1) x`)).map((k) => k.key));
    const columns = (await columnsOf(tx, table)).filter((c) => keys.has(c.name));
    return {
        names: columns.map((c) => `"${c.name}"`),
        // A JSON null is a real value in a column that can't be empty.
        values: columns.map((c) => (c.name === "workspaceId" ? "$1" : c.json && c.required ? `COALESCE(r."${c.name}", 'null'::jsonb)` : `r."${c.name}"`)),
        rows: `${temp(section)} s CROSS JOIN LATERAL jsonb_populate_record(NULL::"${table}", s."row") r`,
    };
}

/** Delete the workspace's rows that the snapshot doesn't have. */
export const dropNewer = (tx: Tx, section: Section, workspaceId: string) =>
    tx.$executeRawUnsafe(`DELETE FROM "${TABLES[section].table}" x WHERE ${TABLES[section].mine} AND NOT EXISTS (SELECT 1 FROM ${temp(section)} s WHERE s."id" = x."id")`, workspaceId);

/** Put a section back: rows that differ are rewritten, missing ones added, and the rest left alone. */
export async function putBack(tx: Tx, section: Section, workspaceId: string) {
    const { table, mine } = TABLES[section];
    const { names, values, rows } = await mapping(tx, section);
    if (!names.length) return;
    await tx.$executeRawUnsafe(
        `UPDATE "${table}" x SET (${names.join(", ")}) = ROW(${values.join(", ")}) FROM ${rows}
         WHERE x."id" = s."id" AND ${mine} AND (${names.map((n) => `x.${n}`).join(", ")}) IS DISTINCT FROM (${values.join(", ")})`,
        workspaceId,
    );
    await tx.$executeRawUnsafe(`INSERT INTO "${table}" (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${rows} WHERE NOT EXISTS (SELECT 1 FROM "${table}" x WHERE x."id" = s."id" AND ${mine})`, workspaceId);
}

/** Put a section of links back. Rows are never edited in place, as two could swap their
 *  ends, and ones pointing at something that no longer exists (`target`) are left out. */
export async function putLinks(tx: Tx, section: "reviews" | "relations", workspaceId: string, target: string) {
    const { table, mine } = TABLES[section];
    const { names, values, rows } = await mapping(tx, section);
    if (!names.length) return void (await dropNewer(tx, section, workspaceId));
    await tx.$executeRawUnsafe(
        `DELETE FROM "${table}" x WHERE ${mine} AND NOT EXISTS (SELECT 1 FROM ${rows} WHERE s."id" = x."id" AND (${names.map((n) => `x.${n}`).join(", ")}) IS NOT DISTINCT FROM (${values.join(", ")}))`,
        workspaceId,
    );
    await tx.$executeRawUnsafe(
        `INSERT INTO "${table}" (${names.join(", ")}) SELECT ${values.join(", ")} FROM ${rows}
         WHERE NOT EXISTS (SELECT 1 FROM "${table}" x WHERE x."id" = s."id") AND ${target} ON CONFLICT DO NOTHING`,
        workspaceId,
    );
}

/** Entries that come back from Deleted items bring their version history, and leave the bin. */
export async function emptyBin(tx: Tx, workspaceId: string) {
    const back = (kind: string, section: Section) => `d."workspaceId" = $1 AND d."kind" = '${kind}' AND EXISTS (SELECT 1 FROM ${temp(section)} s WHERE s."id" = d."itemId")`;
    const columns = (await columnsOf(tx, "ContentVersion")).map((c) => c.name);
    // Fields added to versions since the item was binned take their default.
    const versions = `"DeletedItem" d CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d."payload" -> 'versions') = 'array' THEN d."payload" -> 'versions' ELSE '[]' END) v`;
    const shapes = await tx.$queryRawUnsafe<{ keys: string[] }[]>(
        `SELECT DISTINCT ARRAY(SELECT k FROM jsonb_object_keys(v) k ORDER BY k) AS "keys" FROM ${versions} WHERE ${back("entry", "entries")} AND jsonb_typeof(v) = 'object'`,
        workspaceId,
    );
    for (const { keys } of shapes) {
        const names = columns.filter((c) => keys.includes(c)).map((c) => `"${c}"`);
        await tx.$executeRawUnsafe(
            `INSERT INTO "ContentVersion" (${names.join(", ")}) SELECT ${names.map((n) => (n === '"data"' ? `COALESCE(r."data", 'null'::jsonb)` : `r.${n}`)).join(", ")}
             FROM ${versions} CROSS JOIN LATERAL jsonb_populate_record(NULL::"ContentVersion", v) r
             WHERE ${back("entry", "entries")} AND jsonb_typeof(v) = 'object' AND ARRAY(SELECT k FROM jsonb_object_keys(v) k ORDER BY k) = $2::text[] ON CONFLICT DO NOTHING`,
            workspaceId,
            keys,
        );
    }
    await tx.$executeRawUnsafe(`DELETE FROM "DeletedItem" d WHERE ${back("entry", "entries")}`, workspaceId);
    await tx.$executeRawUnsafe(`DELETE FROM "DeletedItem" d WHERE ${back("media", "media")}`, workspaceId);
}

/** Ids of files the library has now and the snapshot doesn't. */
export const newerMedia = (tx: Tx, workspaceId: string) =>
    tx.$queryRawUnsafe<{ id: string }[]>(`SELECT x."id" FROM "Media" x WHERE x."workspaceId" = $1 AND NOT EXISTS (SELECT 1 FROM ${temp("media")} s WHERE s."id" = x."id")`, workspaceId);

/** Content types that swapped API ids would collide one at a time: step aside first. */
export const freeApiIds = (tx: Tx, workspaceId: string) =>
    tx.$executeRawUnsafe(`UPDATE "ContentType" x SET "apiId" = '__restore_' || x."id" FROM ${temp("types")} s WHERE x."workspaceId" = $1 AND s."id" = x."id" AND s."row" ->> 'apiId' <> x."apiId"`, workspaceId);
