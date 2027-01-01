import { describe, expect, it } from "vitest";
import { TaskQueue, eachLimit } from "./task-queue";

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("TaskQueue", () => {
    it("runs in order, a few at a time, and survives a task that fails", async () => {
        const q = new TaskQueue(3, 10);
        const ran: number[] = [];
        let now = 0;
        let most = 0;
        for (let i = 0; i < 2500; i++)
            q.push(async () => {
                most = Math.max(most, ++now);
                ran.push(i);
                if (i % 100 === 0) await tick();
                now--;
                if (i % 7 === 0) throw new Error("no");
            });
        await expect.poll(() => ran.length).toBe(2500);
        expect(ran).toEqual(Array.from({ length: 2500 }, (_, i) => i));
        expect(most).toBe(3);
        expect(q.size).toBe(0);
    });

    it("holds the caller back until there is room", async () => {
        const q = new TaskQueue(1, 2);
        let go!: () => void;
        q.push(() => new Promise<void>((r) => (go = r)));
        q.push(tick);
        await q.room(); // one waiting: fine
        q.push(tick);
        let in_ = false;
        const waited = q.room().then(() => (in_ = true));
        await tick();
        expect(in_).toBe(false);
        go();
        await waited;
        expect(q.size).toBeLessThan(2);
    });
});

it("eachLimit works on every item, at most `limit` at once", async () => {
    const seen: number[] = [];
    let now = 0;
    await eachLimit([1, 2, 3, 4, 5, 6, 7], 2, async (n) => {
        expect(++now).toBeLessThanOrEqual(2);
        await tick();
        seen.push(n);
        now--;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
});
