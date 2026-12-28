import { Body, Controller, ForbiddenException, Get, Post, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { PERMISSIONS } from "@flowcms/shared";
import { Public } from "../auth/decorators";
import { AgentTokenGuard } from "../content/agent-token.guard";
import { tokenScopeAllows } from "../content/agent-scope";
import { FeatureGuard, RequireFeature } from "../license/feature.guard";
import { LicenseService } from "../license/license.service";
import { ApplyLinkDto, ApplyLinksDto } from "./seo.controller";
import { SeoService } from "./seo.service";

type TokenReq = Request & { apiToken: { workspaceId: string; scopes?: unknown } };

function requireScope(req: TokenReq, scope: string) {
    if (!tokenScopeAllows(req.apiToken.scopes, scope)) throw new ForbiddenException(`This token is not authorized for '${scope}'.`);
}

const READS = { default: { limit: 30, ttl: 60_000 } };
const WRITES = { default: { limit: 120, ttl: 60_000 } };

/**
 * Link suggestions for an AGENT or ADMIN token: the same list and apply as /seo,
 * in the token's workspace. Applying only ever writes a draft of a published page.
 * No user and no publish right are passed on: a token is never its creator here.
 */
@Controller("agent/seo")
@Public() // skip the session guard; the token guard authenticates instead
@UseGuards(AgentTokenGuard)
export class AgentLinksController {
    constructor(private readonly seo: SeoService, private readonly license: LicenseService) {}

    @Get("internal-links")
    @Throttle(READS)
    async list(@Req() req: TokenReq) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.seo.internalLinks(req.apiToken.workspaceId, await this.license.has("link_assist"));
    }

    @Get("internal-links/count")
    @Throttle(READS)
    async count(@Req() req: TokenReq) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.seo.internalLinksCount(req.apiToken.workspaceId, await this.license.has("link_assist"));
    }

    @Post("internal-links/apply")
    @Throttle(WRITES)
    apply(@Req() req: TokenReq, @Body() dto: ApplyLinkDto) {
        requireScope(req, PERMISSIONS.CONTENT_UPDATE);
        return this.seo.applyInternalLink(req.apiToken.workspaceId, undefined, dto, { permissions: [] }, { publishedOnly: true });
    }

    /** Many links on one page in one draft save (Enterprise `link_assist`). */
    @Post("internal-links/apply-many")
    @Throttle(WRITES)
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    applyMany(@Req() req: TokenReq, @Body() dto: ApplyLinksDto) {
        requireScope(req, PERMISSIONS.CONTENT_UPDATE);
        return this.seo.applyInternalLinks(req.apiToken.workspaceId, undefined, dto, { permissions: [] }, { publishedOnly: true });
    }
}
