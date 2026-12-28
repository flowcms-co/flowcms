import "reflect-metadata";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Module, ValidationPipe, type INestApplication } from "@nestjs/common";
import { MetadataScanner, NestContainer, NestFactory, Reflector } from "@nestjs/core";
import { ApplicationConfig } from "@nestjs/core/application-config";
import { DependenciesScanner } from "@nestjs/core/scanner";
import { GraphInspector } from "@nestjs/core/inspector/graph-inspector";
import { hashToken } from "@flowcms/shared";
import { AppModule } from "../app.module";
import { AgentTokenGuard } from "../content/agent-token.guard";
import { PrismaService } from "../prisma/prisma.service";
import { FeatureGuard } from "../license/feature.guard";
import { LicenseService } from "../license/license.service";
import { AgentLinksController } from "./agent-links.controller";
import { SeoService } from "./seo.service";

type Tok = { id: string; name: string; workspaceId: string; type: string; scopes: string[]; revokedAt?: Date; expiresAt?: Date };
const tokens = new Map<string, Tok>();
const token = (key: string, t: Partial<Tok> = {}) => tokens.set(hashToken(key), { id: key, name: key, workspaceId: "w-token", type: "AGENT", scopes: [], ...t });
token("open");
token("star", { scopes: ["*"] });
token("admin", { type: "ADMIN" });
token("reader", { scopes: ["content.read"] });
token("writer", { scopes: ["content.update"] });
token("media", { scopes: ["media.read"] });
token("revoked", { revokedAt: new Date() });
token("expired", { expiresAt: new Date(0) });
token("content", { type: "CONTENT" });
token("preview", { type: "PREVIEW" });

const seo = {
    internalLinks: vi.fn(async () => ({ opportunities: [], orphans: [] })),
    internalLinksCount: vi.fn(async () => ({ opportunities: 0, withPhrase: 0, orphans: 0 })),
    applyInternalLink: vi.fn(async () => ({ ok: true })),
    applyInternalLinks: vi.fn(async () => ({ ok: true })),
};
let licensed = true;

@Module({
    controllers: [AgentLinksController],
    providers: [
        Reflector,
        AgentTokenGuard,
        FeatureGuard,
        { provide: SeoService, useValue: seo },
        { provide: LicenseService, useValue: { has: async () => licensed } },
        { provide: PrismaService, useValue: { apiToken: { findUnique: async ({ where }: { where: { tokenHash: string } }) => tokens.get(where.tokenHash) ?? null, update: async () => ({}) } } },
    ],
})
class TestModule {}

const ONE = { sourceId: "s", targetId: "t", anchor: "roof repair" };
const MANY = { sourceId: "s", links: [{ targetId: "t", anchor: "roof repair" }] };

describe("agent link suggestions over HTTP", () => {
    let app: INestApplication;
    let base: string;
    beforeAll(async () => {
        app = await NestFactory.create(TestModule, { logger: false });
        // Same pipe as main.ts.
        app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
        await app.listen(0, "127.0.0.1");
        base = `${await app.getUrl()}/agent/seo/internal-links`;
    });
    afterAll(async () => app?.close());
    beforeEach(() => {
        licensed = true;
        vi.clearAllMocks();
    });

    const call = async (path: string, key?: string, body?: unknown) => {
        const r = await fetch(`${base}${path}`, {
            method: body ? "POST" : "GET",
            headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return r.status;
    };
    const all = async (key?: string) => [await call("", key), await call("/count", key), await call("/apply", key, ONE), await call("/apply-many", key, MANY)];
    const untouched = () => Object.values(seo).forEach((f) => expect(f).not.toHaveBeenCalled());

    it("refuses no token, a revoked or expired token (401) and read-only token types (403)", async () => {
        for (const key of [undefined, "nope", "revoked", "expired"]) expect(await all(key)).toEqual([401, 401, 401, 401]);
        for (const key of ["content", "preview"]) expect(await all(key)).toEqual([403, 403, 403, 403]);
        untouched();
    });

    it("reads need content.read and applies need content.update", async () => {
        for (const key of ["open", "star", "admin"]) expect(await all(key)).toEqual([200, 200, 201, 201]);
        expect(await all("reader")).toEqual([200, 200, 403, 403]);
        expect(await all("writer")).toEqual([403, 403, 201, 201]);
        expect(await all("media")).toEqual([403, 403, 403, 403]);
    });

    it("needs link_assist for apply-many only, and asks for the token first", async () => {
        licensed = false;
        expect(await all("open")).toEqual([200, 200, 201, 403]);
        expect(seo.internalLinks).toHaveBeenCalledWith("w-token", false);
        expect(seo.internalLinksCount).toHaveBeenCalledWith("w-token", false);
        expect(seo.applyInternalLinks).not.toHaveBeenCalled();
        expect(await call("/apply-many", undefined, MANY)).toBe(401);
    });

    it("passes the token's workspace, no user, no publish right and published pages only", async () => {
        await call("/apply", "admin", ONE);
        await call("/apply-many", "admin", MANY);
        expect(seo.applyInternalLink).toHaveBeenCalledWith("w-token", undefined, ONE, { permissions: [] }, { publishedOnly: true });
        expect(seo.applyInternalLinks).toHaveBeenCalledWith("w-token", undefined, MANY, { permissions: [] }, { publishedOnly: true });
    });

    it("rejects a body with anything beyond the link", async () => {
        for (const extra of [{ status: "PUBLISHED" }, { slug: "x" }, { data: {} }, { workspaceId: "other" }]) {
            expect(await call("/apply", "open", { ...ONE, ...extra })).toBe(400);
            expect(await call("/apply-many", "open", { ...MANY, ...extra })).toBe(400);
        }
        expect(await call("/apply-many", "open", { sourceId: "s", links: [{ ...MANY.links[0], url: "https://evil.example" }] })).toBe(400);
        untouched();
    });
});

/** `GET /agent/seo/internal-links` also fits AgentController's `:type/:id`; routes register in module scan order. */
describe("route order", () => {
    it("scans SeoModule before ContentModule", async () => {
        const container = new NestContainer();
        const scanner = new DependenciesScanner(container, new MetadataScanner(), new GraphInspector(container), new ApplicationConfig());
        await scanner.scanForModules({ moduleDefinition: AppModule });
        const order = [...container.getModules().values()].map((m) => m.metatype.name);
        expect(order).toContain("ContentModule");
        expect(order.indexOf("SeoModule")).toBeGreaterThan(-1);
        expect(order.indexOf("SeoModule")).toBeLessThan(order.indexOf("ContentModule"));
    });
});
