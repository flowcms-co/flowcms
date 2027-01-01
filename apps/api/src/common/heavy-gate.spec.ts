import { describe, expect, it } from "vitest";
import { oneAtATime } from "./heavy-gate";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("oneAtATime", () => {
    it("never runs two together, lets nested work through, and goes on after a failure", async () => {
        let active = 0;
        let most = 0;
        const job = (fail = false) => oneAtATime(async () => {
            most = Math.max(most, ++active);
            await oneAtATime(() => wait(2)); // nested: would wait for itself for ever
            active--;
            if (fail) throw new Error("no");
            return "ok";
        });
        const out = await Promise.allSettled([job(), job(true), job(), job()]);
        expect(out.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
        expect(most).toBe(1);
    });

    it("makes work left running after its turn queue like any other", async () => {
        let late!: Promise<unknown>;
        let busy = false;
        let clash = false;
        await oneAtATime(async () => { late = wait(5).then(() => oneAtATime(async () => { clash = busy; })); });
        await oneAtATime(async () => { busy = true; await wait(20); busy = false; });
        await late;
        expect(clash).toBe(false);
    });
});
