/**
 * While a master rollback runs, saves of content and media are refused at once,
 * before they take a database connection. Waiting instead would use up the pool
 * and take reads and the health check down with it. The rollback's table lock
 * stays as the backstop: a save from another copy of the app waits on it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { HttpException } from "@nestjs/common";
import type { PrismaClient } from "@flowcms/db";

/** What a rollback rewrites, and the tables whose rows hang off it. */
const GUARDED = new Set(["ContentType", "ContentEntry", "ContentVersion", "ContentReview", "EntryRelation", "SelectorMap", "Media", "MediaFolder", "ElementTemplate", "DeletedItem"]);
const WRITES = /^(create|update|upsert|delete)/;

let running = 0;
/** Set for the rollback's own queries. */
const own = new AsyncLocalStorage<true>();

export function assertWritable() {
    if (running && !own.getStore()) throw new HttpException("A rollback is running, try again shortly.", 423);
}

export const rollbackRunning = () => running > 0;

/** Run `work`, which may write. Other saves are refused from when it calls `refuse`
 *  (reading a large backup first takes a while, and holds nobody up) until it settles. */
export async function duringRollback<T>(work: (refuse: () => void) => Promise<T>): Promise<T> {
    let refusing = false;
    const refuse = () => {
        if (!refusing) running++;
        refusing = true;
    };
    try {
        return await own.run(true, async () => await work(refuse));
    } finally {
        if (refusing) running--;
    }
}

export function guardWrites<T extends PrismaClient>(client: T): T {
    const raw = ({ args, query }: { args: unknown; query: (a: never) => Promise<unknown> }) => {
        assertWritable();
        return query(args as never);
    };
    return client.$extends({
        query: {
            $allModels: {
                $allOperations({ model, operation, args, query }) {
                    if (GUARDED.has(model) && WRITES.test(operation)) assertWritable();
                    return query(args);
                },
            },
            $executeRaw: raw,
            $executeRawUnsafe: raw,
        },
    }) as unknown as T;
}
