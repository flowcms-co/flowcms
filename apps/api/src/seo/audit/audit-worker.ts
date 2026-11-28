/** Worker thread entry for audit-heavy.ts: answer each job with its result. */
import { parentPort } from "node:worker_threads";
import { compute, type HeavyState } from "./audit-heavy";

const state: HeavyState = { linkPages: [], heavy: { titles: [], dups: [], inCluster: [] } };

parentPort!.on("message", (m: { id: number; kind: keyof typeof compute; input: never }) => {
    Promise.resolve((compute[m.kind] as (i: never, s: HeavyState) => unknown)(m.input, state)).then(
        (out) => parentPort!.postMessage({ id: m.id, out }),
        (e: unknown) => parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e) }),
    );
});
