/**
 * Work that goes out a few at a time, in order, so publishing thousands of entries
 * at once doesn't open thousands of connections.
 */
export class TaskQueue {
    private waiting: (() => Promise<unknown>)[] = [];
    private next = 0;
    private active = 0;
    private roomFor: (() => void)[] = [];

    constructor(
        private readonly concurrency: number,
        /** How many may wait before `room` holds the caller back. */
        private readonly roomy: number,
    ) {}

    /** Tasks not yet started. */
    get size() {
        return this.waiting.length - this.next;
    }

    push(task: () => Promise<unknown>) {
        this.waiting.push(task);
        this.pump();
    }

    /** Resolves once few enough are waiting. */
    async room(): Promise<void> {
        while (this.size >= this.roomy) await new Promise<void>((resolve) => this.roomFor.push(resolve));
    }

    private pump() {
        while (this.active < this.concurrency && this.size) {
            const task = this.waiting[this.next++];
            if (this.next > 1_000) {
                // a plain shift() slows with the length of the line
                this.waiting.splice(0, this.next);
                this.next = 0;
            }
            this.active++;
            void task()
                .catch(() => undefined)
                .finally(() => {
                    this.active--;
                    this.pump();
                });
        }
        if (this.size < this.roomy) for (const go of this.roomFor.splice(0)) go();
    }
}

/** Run `work` on every item, at most `limit` at a time. */
export async function eachLimit<T>(items: T[], limit: number, work: (item: T) => Promise<unknown>): Promise<void> {
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (next < items.length) await work(items[next++]);
        }),
    );
}
