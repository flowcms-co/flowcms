/**
 * Reading and writing a snapshot in pieces, so neither a workspace nor its file
 * is ever held whole in memory. The file is Brotli-compressed format 1 JSON:
 * one object whose arrays hold the rows.
 */
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliCompress, createBrotliDecompress, constants as z } from "node:zlib";

export const SECTIONS = ["types", "entries", "reviews", "relations", "selectorMaps", "media", "folders", "elementTemplates"] as const;
export type Section = (typeof SECTIONS)[number];
/** Some rows of one section, each as JSON text. */
export type SnapshotBatch = { section: Section; rows: string[] };
/** Every snapshot ever written has these; element templates came later. */
const REQUIRED: Section[] = SECTIONS.filter((s) => s !== "elementTemplates");

/** The most rows, and about the most text, handed on at a time. */
const BATCH = 1_000;
const BATCH_BYTES = 2 << 20;
/** How much of the file is passed to or from the database at a time. */
export const PIECE = 2 << 20;

/** Quality 4 runs off the main thread at several hundred MB a second; higher
 *  levels take 2 to 30 times as long for a file only a little smaller. */
const BROTLI = { [z.BROTLI_PARAM_QUALITY]: 4, [z.BROTLI_PARAM_LGWIN]: 22, [z.BROTLI_PARAM_MODE]: z.BROTLI_MODE_TEXT };

/**
 * Compress the batches as they arrive, handing the file to `store` a piece at a
 * time. `hash` covers the rows only (not the time taken), so an unchanged
 * workspace hashes the same every day; `fileHash` covers the bytes stored.
 */
export async function writeSnapshot(batches: AsyncIterable<SnapshotBatch>, store: (seq: number, piece: Buffer<ArrayBuffer>) => Promise<unknown>) {
    const hash = createHash("sha256");
    const fileHash = createHash("sha256");
    const counts = Object.fromEntries(SECTIONS.map((s) => [s, 0])) as Record<Section, number>;
    async function* text() {
        let open: Section | null = null;
        yield `{"format":1,"takenAt":"${new Date().toISOString()}",`;
        for await (const { section, rows } of batches) {
            if (section !== open) {
                yield `${open ? "\n]," : ""}"${section}":[\n`;
                hash.update(`\n${section}\n`);
                open = section;
            }
            if (!rows.length) continue;
            const lines = rows.join(",\n");
            hash.update(lines);
            yield (counts[section] ? ",\n" : "") + lines;
            counts[section] += rows.length;
        }
        yield "\n]}";
    }
    let held: Buffer[] = [];
    let length = 0;
    let size = 0;
    let seq = 0;
    const flush = async () => {
        const piece = Buffer.concat(held);
        held = [];
        length = 0;
        fileHash.update(piece);
        size += piece.length;
        await store(seq++, piece);
    };
    const sink = new Writable({
        write(chunk: Buffer, _enc, done) {
            held.push(chunk);
            length += chunk.length;
            if (length < PIECE) return done();
            flush().then(() => done(), done);
        },
        final(done) {
            flush().then(() => done(), done);
        },
    });
    await pipeline(Readable.from(text(), { objectMode: true, highWaterMark: 1 }), createBrotliCompress({ params: BROTLI }), sink);
    return { hash: hash.digest("hex"), fileHash: fileHash.digest("hex"), size, counts };
}

/** Thrown for a snapshot written by a newer FlowCMS. */
export class NewerSnapshotError extends Error {}

const QUOTE = 34;
const BACKSLASH = 92;

/**
 * The rows of a stored snapshot, in batches, from its pieces. Every section
 * present yields at least once (empty ones with no rows). Throws if the file is
 * damaged, cut off or missing a section. Reads any layout of the JSON, so
 * snapshots written as one long line (before 2.4.11) read the same way.
 */
export async function* readSnapshot(pieces: AsyncIterable<Buffer>): AsyncGenerator<SnapshotBatch> {
    const source = Readable.from(pieces, { objectMode: true, highWaterMark: 1 });
    const plain = createBrotliDecompress();
    source.on("error", (e) => plain.destroy(e));
    source.pipe(plain);

    const seen = new Set<string>();
    let section: Section | null = null;
    let rows: string[] = [];
    let bytes = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    /** The value being collected (a row, or a top-level string) and where it starts in this chunk. */
    let held: Buffer[] | null = null;
    let from = 0;
    let lastString = "";
    let begun = false;
    let ended = false;
    let head = "";

    const take = (chunk: Buffer, end: number) => {
        const text = Buffer.concat([...held!, chunk.subarray(from, end)]).toString("utf8");
        held = null;
        return text;
    };

    try {
        for await (const chunk of plain as AsyncIterable<Buffer>) {
            if (!begun) {
                head += chunk.toString("utf8", 0, 12);
                if (head.length >= 12) {
                    if (!head.startsWith('{"format":')) throw new Error("This is not a snapshot.");
                    if (!/^\{"format":1[,}]/.test(head)) throw new NewerSnapshotError();
                    begun = true;
                }
            }
            from = 0;
            let i = 0;
            while (i < chunk.length) {
                if (inString) {
                    if (escaped) {
                        escaped = false;
                        i++;
                        continue;
                    }
                    const quote = chunk.indexOf(QUOTE, i);
                    const end = quote === -1 ? chunk.length : quote;
                    let slashes = 0;
                    while (end - slashes - 1 >= i && chunk[end - slashes - 1] === BACKSLASH) slashes++;
                    if (quote === -1) {
                        escaped = slashes % 2 === 1;
                        break;
                    }
                    i = quote + 1;
                    if (slashes % 2 === 1) continue;
                    inString = false;
                    if (depth === 1) lastString = take(chunk, quote);
                    continue;
                }
                const c = chunk[i];
                if (c === QUOTE) {
                    inString = true;
                    if (depth === 1) {
                        held = [];
                        from = i + 1;
                    }
                } else if (c === 123 /* { */) {
                    if (depth === 2 && section) {
                        held = [];
                        from = i;
                    }
                    depth++;
                } else if (c === 91 /* [ */) {
                    if (depth === 1) {
                        section = lastString as Section;
                        seen.add(section);
                        rows = [];
                    }
                    depth++;
                } else if (c === 125 /* } */ || c === 93 /* ] */) {
                    depth--;
                    if (depth === 2 && c === 125 && held) {
                        const row = take(chunk, i + 1);
                        rows.push(row);
                        bytes += row.length;
                        if (rows.length === BATCH || bytes >= BATCH_BYTES) {
                            yield { section: section!, rows };
                            rows = [];
                            bytes = 0;
                        }
                    } else if (depth === 1 && section) {
                        yield { section, rows };
                        section = null;
                        rows = [];
                    } else if (depth === 0) ended = true;
                }
                i++;
            }
            if (held) (held as Buffer[]).push(chunk.subarray(from));
        }
    } finally {
        source.destroy();
        plain.destroy();
    }
    if (!begun || !ended || depth !== 0 || inString || REQUIRED.some((s) => !seen.has(s))) throw new Error("The snapshot is damaged or cut off.");
}
