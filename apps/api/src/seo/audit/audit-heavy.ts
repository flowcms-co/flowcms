/**
 * The two pure pieces of the issue-set build that hold the CPU for seconds on a big
 * site (title clustering and the duplicate-body check) run in one worker thread, so
 * the API keeps answering while a build runs. `runHeavy` starts the worker, hands it
 * the input and returns its answer; where a worker cannot start (a test runner with
 * no TypeScript loader) it computes in place, which is only for tiny inputs.
 */
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { clusterSimilarTitles, closestDuplicates } from "./audit-engine";

export type HeavyInput = {
    titles: { id: string; title: string; url?: string; mask?: string[]; groups?: string[] }[];
    dups: { id: string; title: string; url?: string; text: string }[];
    inCluster: string[];
};
export type HeavyOutput = {
    /** Title clusters as page ids. */
    clusters: { keyword: string; ids: string[] }[];
    dups: ReturnType<typeof closestDuplicates>;
};

/** What the worker computes. Also what runs in place when no worker can start. */
export function computeHeavy(input: HeavyInput): HeavyOutput {
    return {
        clusters: clusterSimilarTitles(input.titles).map((c) => ({ keyword: c.keyword, ids: c.pages.map((p) => p.id) })),
        dups: closestDuplicates(input.dups, new Set(input.inCluster)),
    };
}

const isTs = __filename.endsWith(".ts");
const canSpawn = !isTs || process.execArgv.some((a) => a.includes("tsx"));

export function runHeavy(input: HeavyInput): Promise<HeavyOutput> {
    if (!canSpawn) return new Promise((r) => setImmediate(() => r(computeHeavy(input))));
    return new Promise((resolve, reject) => {
        const worker = new Worker(join(__dirname, isTs ? "audit-worker.ts" : "audit-worker.js"), { workerData: input });
        let answered = false;
        worker.once("message", (out: HeavyOutput) => { answered = true; resolve(out); });
        worker.once("error", reject);
        worker.once("exit", (code) => { if (!answered) reject(new Error(`audit worker exited with ${code}`)); });
    });
}
