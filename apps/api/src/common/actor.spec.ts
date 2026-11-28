import { describe, expect, it } from "vitest";
import { apiActorAt, presentActor, presentStored, storedTokenName } from "./actor";

describe("presentActor", () => {
    const creator = { id: "u1", name: "Harsh", email: "h@x.test" };

    it("shows a token's change as the agent even when a user is stored with it", () => {
        expect(presentActor({ tokenId: "t1", storedName: "City pages script (API token)", userId: "u1", user: creator, role: "API token" })).toEqual({
            kind: "agent", id: "t1", name: "Flow Agent · City pages script", role: "Agent", tokenName: "City pages script",
        });
    });

    it("reads the stored text where there is no token id", () => {
        expect(presentActor({ storedName: storedTokenName("Old bot") })).toMatchObject({ kind: "agent", id: null, name: "Flow Agent · Old bot", tokenName: "Old bot" });
        expect(presentActor({ storedName: "API agent" })).toMatchObject({ kind: "agent", name: "Flow Agent", tokenName: null });
        expect(presentActor({ tokenId: "t1" })).toMatchObject({ kind: "agent", id: "t1", name: "Flow Agent" });
    });

    it("leaves people as they are, including one who has left", () => {
        expect(presentActor({ user: creator, role: "Admin" })).toEqual({ kind: "user", id: "u1", name: "Harsh", role: "Admin", tokenName: null });
        expect(presentActor({ userId: "gone", storedName: "Alice Editor" })).toMatchObject({ kind: "user", id: "gone", name: "Alice Editor" });
        expect(presentActor({ userId: "gone" })).toMatchObject({ kind: "user", name: "Former member" });
    });

    it("keeps system names", () => {
        for (const storedName of ["Scheduled publish", "Server recovery (CLI)", "Daily backup"]) {
            expect(presentActor({ storedName })).toMatchObject({ kind: "system", name: storedName });
        }
        expect(presentActor({})).toMatchObject({ kind: "system", id: null, name: "System" });
        expect(presentStored(null)).toEqual({ name: null, kind: null });
    });
});

describe("apiActorAt", () => {
    const d = (s: string) => new Date(s);
    const tokens = [
        { name: "City pages script", createdAt: d("2026-09-01"), revokedAt: null },
        { name: "Old bot", createdAt: d("2026-08-01"), revokedAt: d("2026-09-10") },
    ];
    it("names the only write token live at that moment", () => {
        expect(apiActorAt(tokens, d("2026-09-20"))).toBe("City pages script (API token)");
        expect(apiActorAt(tokens, d("2026-08-15"))).toBe("Old bot (API token)");
    });
    it("says API agent when it can't tell which token", () => {
        expect(apiActorAt(tokens, d("2026-09-05"))).toBe("API agent");
        expect(apiActorAt([], d("2026-09-05"))).toBe("API agent");
    });
});
