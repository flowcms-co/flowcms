import { cpus } from "node:os";

/**
 * A locked write holds one pool connection for its advisory lock and needs a second one to
 * do its work. If every connection were a waiting lock holder, nothing could work: deadlock.
 * This caps how many locked writes run at once so half the pool stays free for the work.
 * Per process; each instance has its own pool.
 */
export function poolSize(url = process.env.DATABASE_URL ?? ""): number {
    const m = /[?&]connection_limit=(\d+)/.exec(url);
    return m ? Number(m[1]) : cpus().length * 2 + 1; // Prisma's default
}

export class Gate {
    private active = 0;
    private readonly queue: (() => void)[] = [];
    constructor(private readonly max: number) {}
    async run<T>(fn: () => Promise<T>): Promise<T> {
        if (this.active < this.max) this.active++;
        else await new Promise<void>((res) => this.queue.push(res)); // slot handed over on release
        try {
            return await fn();
        } finally {
            const next = this.queue.shift();
            if (next) next();
            else this.active--;
        }
    }
}

export const lockedWrites = new Gate(Math.max(1, Math.floor((poolSize() - 1) / 2)));
