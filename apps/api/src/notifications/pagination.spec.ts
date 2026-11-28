import { describe, expect, it, vi } from "vitest";
import { NotificationsController } from "./notifications.controller";
import { parseOpts } from "../content/public.controller";

describe("a non-numeric limit falls back to the default", () => {
    it("notifications list", () => {
        const list = vi.fn();
        const c = new NotificationsController({ list } as never);
        c.list({ workspaceId: "w", id: "u" } as never, undefined, "abc");
        c.list({ workspaceId: "w", id: "u" } as never, undefined, "20");
        expect(list.mock.calls[0][2].limit).toBeUndefined();
        expect(list.mock.calls[1][2].limit).toBe(20);
    });
    it("public delivery limit and offset", () => {
        const req = { apiToken: { type: "READ" } } as never;
        expect(parseOpts(req, { limit: "abc", offset: "x" })).toMatchObject({ limit: undefined, offset: undefined });
        expect(parseOpts(req, { limit: "5", offset: "10" })).toMatchObject({ limit: 5, offset: 10 });
    });
});
