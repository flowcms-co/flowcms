/**
 * JSON.stringify that hands the event loop back while it works. A 13 MB result is one 100 ms
 * block with JSON.stringify; this builds the same text a piece at a time and yields between
 * pieces once `sliceMs` of work has gone by. Same output as JSON.stringify for data (toJSON, undefined in
 * objects dropped, undefined in arrays null).
 */
export async function stringifyChunked(value: unknown, sliceMs = 10): Promise<string> {
    const out: string[] = [];
    let at = Date.now();
    const slice = async () => {
        if (Date.now() - at >= sliceMs) { await new Promise<void>((r) => setImmediate(r)); at = Date.now(); }
    };
    const walk = async (v: unknown, inArray: boolean): Promise<boolean> => {
        const j = v && typeof (v as { toJSON?: unknown }).toJSON === "function" ? (v as { toJSON: () => unknown }).toJSON() : v;
        if (j === null || typeof j !== "object") {
            const s = JSON.stringify(j);
            if (s === undefined) { if (inArray) out.push("null"); return false; }
            out.push(s);
            return true;
        }
        if (Array.isArray(j)) {
            out.push("[");
            for (let i = 0; i < j.length; i++) {
                if (i) out.push(",");
                await walk(j[i], true);
                await slice();
            }
            out.push("]");
            return true;
        }
        out.push("{");
        let first = true;
        for (const [k, x] of Object.entries(j as Record<string, unknown>)) {
            const mark = out.length;
            if (!first) out.push(",");
            out.push(JSON.stringify(k), ":");
            if (await walk(x, false)) first = false;
            else out.length = mark; // dropped: no key, no comma
            await slice();
        }
        out.push("}");
        return true;
    };
    await walk(value, false);
    return out.join("");
}
