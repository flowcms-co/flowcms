/** Worker thread entry for audit-heavy.ts: answer each job with its result. */
import { parentPort } from "node:worker_threads";
import { compute } from "./audit-heavy";

parentPort!.on("message", (m: { id: number; kind: keyof typeof compute; input: never }) => {
    Promise.resolve((compute[m.kind] as (i: never) => unknown)(m.input)).then(
        (out) => parentPort!.postMessage({ id: m.id, out }),
        (e: unknown) => parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) }),
    );
});
