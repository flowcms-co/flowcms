import { describe, expect, it, vi } from "vitest";
import { apiActorAt, assertPersonName, presentActor, presentStored, storedTokenName, stripReservedName, versionUserId } from "./actor";
import { AuthService } from "../auth/auth.service";
import { UsersService } from "../users/users.service";
import { ScimService } from "../ee/scim/scim.service";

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

describe("a person whose name looks like a token", () => {
    it("stays that person wherever their id is stored", () => {
        for (const name of ["X (API token)", "API agent"]) {
            expect(presentActor({ userId: "u1", storedName: name, role: "Editor" })).toEqual({ kind: "user", id: "u1", name, role: "Editor", tokenName: null });
            expect(presentActor({ user: { id: "u1", name, email: "x@x.test" }, storedName: name })).toMatchObject({ kind: "user", id: "u1", name });
            expect(presentStored(name, "u1")).toEqual({ name, kind: "user" });
        }
    });

    it("does not turn a token's version, saved with its creator's id, into the creator's", () => {
        const stored = storedTokenName("City pages script");
        expect(presentStored(stored, versionUserId(stored, "u1"))).toEqual({ name: "Flow Agent · City pages script", kind: "agent" });
        expect(versionUserId("Alice Editor", "u1")).toBe("u1");
        expect(versionUserId(null, "u1")).toBe("u1");
    });

    it("cannot be chosen as a name", () => {
        for (const name of ["Mallory (API token)", "  mallory (api TOKEN) ", "API agent", "api Agent", "Flow Agent", "flow agent · City pages script"]) {
            expect(() => assertPersonName(name), name).toThrow(/reserved/);
        }
        for (const name of ["Alice Editor", "Agent Smith", "Api Agentson", "Flow Agentson", "Token (API tokens)", "", null, undefined]) {
            expect(() => assertPersonName(name), String(name)).not.toThrow();
        }
    });

    it("loses the reserved part when an identity provider sends it", () => {
        expect(stripReservedName("Mallory (API token)")).toBe("Mallory");
        expect(stripReservedName("Flow Agent · Mallory (API token)")).toBe("Mallory");
        expect(stripReservedName("API agent")).toBeNull();
        expect(stripReservedName("Flow Agent")).toBeNull();
        expect(stripReservedName(" Alice ")).toBe("Alice");
        expect(stripReservedName("Flow Agentson")).toBe("Flow Agentson");
        expect(stripReservedName(null)).toBeNull();
    });

    it("is refused on a profile update, and on creating or editing a user", async () => {
        const write = vi.fn(async () => ({}));
        const auth = new AuthService({ user: { update: write } } as never, {} as never, {} as never, {} as never, {} as never);
        await expect(auth.updateProfile("u1", { name: "Mallory (API token)" })).rejects.toThrow(/reserved/);

        const prisma = { user: { create: write, update: write }, membership: { findUnique: async () => ({ role: { key: "editor" } }) } };
        const users = new UsersService(prisma as never, {} as never, {} as never, {} as never);
        await expect(users.create("w", { email: "m@x.test", name: "API agent", password: "x", roleKey: "editor" }, "u0", "admin")).rejects.toThrow(/reserved/);
        await expect(users.update("w", "u0", "u1", { name: "Flow Agent" }, "admin")).rejects.toThrow(/reserved/);
        expect(write).not.toHaveBeenCalled();
    });

    it("is cleaned, not refused, by SCIM", async () => {
        const create = vi.fn(async (a: { data: { name: string | null } }) => ({ id: "u1", email: "m@x.test", isActive: true, ...a.data }));
        const prisma = { user: { findUnique: async () => null, create }, role: { findUnique: async () => null } };
        await new ScimService(prisma as never).createUser("w", { userName: "m@x.test", displayName: "Mallory (API token)" });
        expect(create.mock.calls[0][0].data.name).toBe("Mallory");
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
