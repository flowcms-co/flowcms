/** Worker thread entry for audit-heavy.ts: compute once, answer, exit. */
import { parentPort, workerData } from "node:worker_threads";
import { computeHeavy, type HeavyInput } from "./audit-heavy";

parentPort!.postMessage(computeHeavy(workerData as HeavyInput));
