/**
 * The pure pieces of the issue-set build that hold the CPU for seconds on a big site
 * (title clustering, the duplicate-body check, scoring a similarity cluster) run in one
 * worker thread, so the API keeps answering while a build runs. `openHeavy` starts the
 * worker for one build; `call` sends it a job and returns the answer; `close` ends it.
 * Where a worker cannot start (a test runner with no TypeScript loader) the same
 * functions run in place, which is only for tiny inputs.
 */
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { scoreCluster, type Bands, type ClusterScore, type ScorePage } from "@flowcms/shared";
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
export type ScoreInput = { pages: ScorePage[]; bands: Bands };
export type ScoreOutput = Pick<ClusterScore, "band" | "meanPairwise" | "uniqueWords8">;

type Jobs = { titlesAndDups: [HeavyInput, HeavyOutput]; score: [ScoreInput, ScoreOutput] };

/** What the worker computes. Also what runs in place when no worker can start. */
export const compute = {
    titlesAndDups(input: HeavyInput): HeavyOutput {
        return {
            clusters: clusterSimilarTitles(input.titles).map((c) => ({ keyword: c.keyword, ids: c.pages.map((p) => p.id) })),
            dups: closestDuplicates(input.dups, new Set(input.inCluster)),
        };
    },
    async score({ pages, bands }: ScoreInput): Promise<ScoreOutput> {
        const s = await scoreCluster(pages, { bands });
        return { band: s.band, meanPairwise: s.meanPairwise, uniqueWords8: s.uniqueWords8 };
    },
};

const isTs = __filename.endsWith(".ts");
const canSpawn = !isTs || process.execArgv.some((a) => a.includes("tsx"));

export type Heavy = { call<K extends keyof Jobs>(kind: K, input: Jobs[K][0]): Promise<Jobs[K][1]>; close(): void };

/** A call that has not answered by now ends the worker and fails (a wedged thread must not hold the build forever). */
const CALL_TIMEOUT_MS = 10 * 60_000;

export function openHeavy(timeoutMs = CALL_TIMEOUT_MS): Heavy {
    if (!canSpawn) {
        return {
            call: (kind, input) => new Promise((resolve, reject) => setImmediate(() => Promise.resolve((compute[kind] as (i: unknown) => unknown)(input)).then(resolve as (v: unknown) => void, reject))),
            close: () => undefined,
        };
    }
    const worker = new Worker(join(__dirname, isTs ? "audit-worker.ts" : "audit-worker.js"));
    const waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
    let next = 0;
    // Once the worker has died every call fails at once; a dead worker never answers.
    let dead: Error | null = null;
    const failAll = (e: Error) => { dead ??= e; for (const w of waiting.values()) w.reject(e); waiting.clear(); };
    worker.on("message", (m: { id: number; out?: never; error?: string }) => {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error !== undefined) w?.reject(new Error(m.error));
        else w?.resolve(m.out as never);
    });
    worker.on("error", failAll);
    worker.on("exit", (code) => failAll(new Error(`audit worker exited with ${code}`)));
    return {
        call: (kind, input) => new Promise((resolve, reject) => {
            if (dead) return reject(dead);
            const id = ++next;
            const timer = setTimeout(() => { failAll(new Error(`audit worker did not answer within ${Math.round(timeoutMs / 1000)}s`)); void worker.terminate(); }, timeoutMs);
            waiting.set(id, { resolve: ((v: never) => { clearTimeout(timer); (resolve as (v: never) => void)(v); }), reject: (e) => { clearTimeout(timer); reject(e); } });
            worker.postMessage({ id, kind, input });
        }),
        close: () => void worker.terminate(),
    };
}
