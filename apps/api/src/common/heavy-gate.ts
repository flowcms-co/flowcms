import { AsyncLocalStorage } from "node:async_hooks";
import { Gate } from "./db-gate";

const gate = new Gate(1);
const holding = new AsyncLocalStorage<{ open: boolean }>();

/**
 * Work that holds a whole site's pages in memory (audit plan, issue list, link finder,
 * similarity). One at a time in this process, the rest wait their turn: each fits in
 * memory, several together might not. Work started inside keeps its caller's turn.
 * Never wait in here for shared work someone else may have started outside: it could
 * be waiting for this turn.
 */
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    if (holding.getStore()?.open) return work();
    return gate.run(async () => {
        const turn = { open: true };
        try {
            return await holding.run(turn, work);
        } finally {
            turn.open = false;
        }
    });
}
