import { beforeEach, describe, expect, it, vi } from "vitest";
import { forgetWorkspaceZone, workspaceDayKey, workspaceZone } from "./workspace-day";

const prismaWith = (timezone: string | null | undefined) => ({ workspace: { findUnique: vi.fn(async () => (timezone === undefined ? null : { timezone })) } });

beforeEach(() => forgetWorkspaceZone());

describe("workspace day keys", () => {
    it("is the workspace's calendar day, not the UTC one", async () => {
        const at = new Date("2026-06-17T02:00:00Z"); // 10 PM Jun 16 in New York
        expect(await workspaceDayKey(prismaWith("America/New_York"), "w1", at)).toBe("2026-06-16");
        forgetWorkspaceZone();
        expect(await workspaceDayKey(prismaWith("UTC"), "w1", at)).toBe("2026-06-17");
    });

    it("moves with daylight saving: midnight Eastern is 05:00Z in winter, 04:00Z in summer", async () => {
        const p = prismaWith("America/New_York");
        expect(await workspaceDayKey(p, "w1", new Date("2026-01-15T04:59:00Z"))).toBe("2026-01-14");
        expect(await workspaceDayKey(p, "w1", new Date("2026-01-15T05:00:00Z"))).toBe("2026-01-15");
        expect(await workspaceDayKey(p, "w1", new Date("2026-07-15T03:59:00Z"))).toBe("2026-07-14");
        expect(await workspaceDayKey(p, "w1", new Date("2026-07-15T04:00:00Z"))).toBe("2026-07-15");
    });

    it("falls back to UTC for a bad zone, a missing workspace or a failed read", async () => {
        const at = new Date("2026-06-17T02:00:00Z");
        expect(await workspaceDayKey(prismaWith("Not/AZone"), "w1", at)).toBe("2026-06-17");
        forgetWorkspaceZone();
        expect(await workspaceZone(prismaWith(undefined), "w2")).toBe("UTC");
        forgetWorkspaceZone();
        const broken = { workspace: { findUnique: vi.fn(async () => { throw new Error("db down"); }) } };
        expect(await workspaceZone(broken, "w3")).toBe("UTC");
    });

    it("remembers the zone briefly instead of asking the database every call", async () => {
        const p = prismaWith("Asia/Kolkata");
        await workspaceZone(p, "w1", 1_000);
        await workspaceZone(p, "w1", 30_000);
        expect(p.workspace.findUnique).toHaveBeenCalledTimes(1);
        await workspaceZone(p, "w1", 70_000);
        expect(p.workspace.findUnique).toHaveBeenCalledTimes(2);
    });
});
