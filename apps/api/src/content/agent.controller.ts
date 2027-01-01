import { Body, Controller, Delete, ForbiddenException, Get, Param, Query, Req, Patch, Post, UseGuards, UseInterceptors } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";
import { PERMISSIONS } from "@flowcms/shared";
import { Public } from "../auth/decorators";
import { AgentTokenGuard } from "./agent-token.guard";
import { tokenScopeAllows } from "./agent-scope";
import { ContentEntriesService } from "./content-entries.service";
import { ContentTypesService } from "./content-types.service";
import { PublicQueryService } from "./public-query.service";
import { WebhookRoomInterceptor } from "./webhook-room.interceptor";
import { AuditService } from "../audit/audit.service";
import { activityFilter } from "../audit/audit.controller";

type TokenReq = Request & { apiToken: { id: string; name: string; workspaceId: string; scopes?: unknown; createdById?: string | null } };
const EDITABLE = ["DRAFT", "IN_REVIEW", "APPROVED", "SCHEDULED", "ARCHIVED"] as const;

/** Throwing wrapper used by the controller routes (see ./agent-scope). */
function requireScope(req: TokenReq, permission: string): void {
    if (!tokenScopeAllows(req.apiToken.scopes, permission)) {
        throw new ForbiddenException(`This token is not authorized for '${permission}'.`);
    }
}

class AgentCreateDto {
    @IsOptional() @IsString() title?: string;
    @IsOptional() @IsString() slug?: string;
    @IsOptional() @IsObject() data?: Record<string, unknown>;
}

class AgentUpdateDto {
    @IsOptional() @IsString() title?: string;
    @IsOptional() @IsString() slug?: string;
    @IsOptional() @IsObject() data?: Record<string, unknown>;
    @IsOptional() @IsIn(EDITABLE) status?: (typeof EDITABLE)[number];
    @IsOptional() @IsString() scheduledAt?: string;
}

class BulkWhereDto {
    @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) slug?: string[];
    @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) id?: string[];
    @IsOptional() @IsIn(["DRAFT", "IN_REVIEW", "APPROVED", "SCHEDULED", "PUBLISHED", "ARCHIVED"]) status?: string;
}

class AgentBulkSetDto {
    /** Which entries of the type: by slug, id and/or status. {} or absent = all. */
    @IsOptional() @ValidateNested() @Type(() => BulkWhereDto) where?: BulkWhereDto;
    /** Field path → value, e.g. { "heroSection.subheadline": "Serving {CityCount} cities." }. */
    @IsObject() set!: Record<string, unknown>;
    @IsOptional() @IsBoolean() dryRun?: boolean;
}

class AgentRestoreDto {
    @IsOptional() @IsIn(["draft", "publish"]) mode?: "draft" | "publish";
    @IsOptional() @IsString() @MaxLength(1000) reason?: string;
    @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) fields?: string[];
}

class AgentReviewDto {
    @IsIn(["approve", "request_changes"]) decision!: "approve" | "request_changes";
    @IsOptional() @IsString() @MaxLength(2000) note?: string;
}

/**
 * Agent write API — lets an external AI agent / script operate the CMS
 * programmatically with an AGENT or ADMIN token. Mirrors the studio's content
 * actions (create / update / submit-for-review / approve / schedule / publish /
 * delete) and reuses the same validation, notifications and webhook dispatch.
 *
 * Status lifecycle a token drives: PATCH `status` moves an entry between DRAFT →
 * IN_REVIEW (submit for review) → APPROVED → SCHEDULED/PUBLISHED. Reaching a
 * sign-off state (APPROVED/SCHEDULED/PUBLISHED) requires `content.publish`; a
 * content.update-only token can only submit for review and let a reviewer sign
 * off (via /review, attributed to the token's creator).
 */
@Controller("agent")
@Public() // skip the session guard; the token guard authenticates instead
@UseGuards(AgentTokenGuard)
@UseInterceptors(WebhookRoomInterceptor)
@Throttle({ default: { limit: 600, ttl: 60_000 } }) // per-token (programmatic) headroom
export class AgentController {
    constructor(
        private readonly entries: ContentEntriesService,
        private readonly types: ContentTypesService,
        private readonly query: PublicQueryService,
        private readonly audit: AuditService,
    ) {}

    @Get("types")
    listTypes(@Req() req: TokenReq) {
        return this.types.list(req.apiToken.workspaceId);
    }

    /**
     * The content and media activity log: ?entry=&user=&action=&type=&q=&from=&to=
     * &limit=&offset= → { items, total }. Each item names the actor (user, or the
     * token), the entry as it was, the version numbers and, for edits, `metadata.changes`
     * (field path, before, after). Sign-ins and other security events are not exposed here.
     * Declared before `:type` so "activity" isn't read as a content type.
     */
    @Get("activity")
    activity(@Req() req: TokenReq, @Query() q: Record<string, string | undefined>) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.audit.list(req.apiToken.workspaceId, { ...activityFilter(q), resources: ["ContentEntry", "Media"] });
    }

    @Get(":type")
    async list(
        @Req() req: TokenReq,
        @Param("type") type: string,
        @Query("limit") limit?: string,
        @Query("offset") offset?: string,
    ) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        const ct = await this.query.resolveType(req.apiToken.workspaceId, type);
        // Default page size 100 (max 500); page with ?limit= & ?offset=.
        const parsedLimit = limit != null && limit !== "" ? Number(limit) : 100;
        const parsedOffset = offset != null && offset !== "" ? Number(offset) : 0;
        return this.entries.list(req.apiToken.workspaceId, {
            typeId: ct.id,
            limit: Number.isFinite(parsedLimit) ? parsedLimit : 100,
            offset: Number.isFinite(parsedOffset) ? parsedOffset : 0,
        });
    }

    /**
     * One entry. `data` is the version an edit would build on: the pending draft when
     * there is one (`hasDraft`), otherwise the live version. `liveData` is always what
     * the public API serves, and `draftData` the pending draft (null when none), so
     * the two can be compared without a second request.
     *
     * PATCH merges: the fields you send replace those fields in `data`, and every
     * field you leave out is kept. The merge is one level deep, so a list or a
     * nested object you send replaces the stored one whole. On a published entry the
     * result is staged as the draft; the live version changes only on publish.
     */
    @Get(":type/:id")
    async get(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        const [entry, v] = await Promise.all([this.entries.get(req.apiToken.workspaceId, id), this.entries.liveAndDraft(req.apiToken.workspaceId, id)]);
        return { ...entry, liveData: v.liveData, draftData: v.draftData };
    }

    /** What the pending draft changes: each changed field path with its live and
     *  draft value, and whether the difference is only editor formatting. */
    @Get(":type/:id/draft-diff")
    async draftDiff(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        const v = await this.entries.liveAndDraft(req.apiToken.workspaceId, id);
        return { hasDraft: v.hasDraft, draftApproved: v.draftApproved, formattingOnly: v.formattingOnly, changes: v.changes };
    }

    /** Version history: number, draft/published label, author, note, time. */
    @Get(":type/:id/versions")
    versions(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.entries.versions(req.apiToken.workspaceId, id);
    }

    /** One version (by number, "41" or "v41", or id) with its content and its diff
     *  against the live version and the content being edited. */
    @Get(":type/:id/versions/:v")
    version(@Req() req: TokenReq, @Param("id") id: string, @Param("v") v: string) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.entries.version(req.apiToken.workspaceId, id, v);
    }

    /**
     * Restore a version: `{ mode: "draft" | "publish", reason?, fields?: ["faq"] }`.
     * Needs the `content.restore` scope, which a token has only when it was picked
     * for it ("*" doesn't include it); "publish" also needs `content.publish`. Creates
     * a new version ("restored from v41"); every attempt is logged.
     */
    @Post(":type/:id/versions/:v/restore")
    async restore(@Req() req: TokenReq, @Param("id") id: string, @Param("v") v: string, @Body() dto: AgentRestoreDto) {
        const missing = !tokenScopeAllows(req.apiToken.scopes, PERMISSIONS.CONTENT_RESTORE)
            ? PERMISSIONS.CONTENT_RESTORE
            : dto.mode === "publish" && !tokenScopeAllows(req.apiToken.scopes, PERMISSIONS.CONTENT_PUBLISH)
              ? PERMISSIONS.CONTENT_PUBLISH
              : null;
        if (missing) {
            await this.entries.logDeniedRestore(req.apiToken.workspaceId, id, v, `token lacks the '${missing}' scope`);
            throw new ForbiddenException(`This token is not authorized for '${missing}'.`);
        }
        return this.entries.restore(req.apiToken.workspaceId, id, v, undefined, { mode: dto.mode, reason: dto.reason, fields: dto.fields, actorPermissions: [PERMISSIONS.CONTENT_PUBLISH] });
    }

    @Post(":type")
    async create(@Req() req: TokenReq, @Param("type") type: string, @Body() dto: AgentCreateDto) {
        requireScope(req, PERMISSIONS.CONTENT_CREATE);
        const ct = await this.query.resolveType(req.apiToken.workspaceId, type);
        return this.entries.create(req.apiToken.workspaceId, null, { contentTypeId: ct.id, ...dto });
    }

    /**
     * Set field paths on many entries at once: `{ where?, set, dryRun? }`. Each entry
     * is updated as a single PATCH would be (a live entry's change goes to its draft;
     * status never changes). Needs only `content.update`. At most 500 entries per
     * request. Returns `{ matched, updated, skipped, failed, entries }`; with
     * `dryRun`, each entry's slug, status, old and new values and nothing written.
     * Declared before `:type/:id` so "bulk" isn't read as an entry id.
     */
    @Patch(":type/bulk")
    async bulkSet(@Req() req: TokenReq, @Param("type") type: string, @Body() dto: AgentBulkSetDto) {
        requireScope(req, PERMISSIONS.CONTENT_UPDATE);
        const ct = await this.query.resolveType(req.apiToken.workspaceId, type);
        // No publish right is passed: a bulk edit can never move an entry's status.
        return this.entries.bulkSet(req.apiToken.workspaceId, ct.id, { where: dto.where, set: dto.set, dryRun: dto.dryRun }, []);
    }

    @Patch(":type/:id")
    update(@Req() req: TokenReq, @Param("id") id: string, @Body() dto: AgentUpdateDto) {
        requireScope(req, PERMISSIONS.CONTENT_UPDATE);
        // Pass the token's publish capability so a content.update-only token can't
        // PATCH status straight to APPROVED/SCHEDULED (approval-workflow bypass).
        const canPublish = tokenScopeAllows(req.apiToken.scopes, PERMISSIONS.CONTENT_PUBLISH);
        return this.entries.update(req.apiToken.workspaceId, id, dto, undefined, undefined, canPublish ? [PERMISSIONS.CONTENT_PUBLISH] : []);
    }

    @Post(":type/:id/publish")
    publish(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_PUBLISH);
        return this.entries.publish(req.apiToken.workspaceId, id);
    }

    @Post(":type/:id/unpublish")
    unpublish(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_PUBLISH);
        return this.entries.unpublish(req.apiToken.workspaceId, id);
    }

    /** Sign-off decisions recorded on an entry + the workspace approval policy. */
    @Get(":type/:id/reviews")
    reviews(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_READ);
        return this.entries.listReviews(req.apiToken.workspaceId, id);
    }

    /**
     * Record an approve / request-changes decision on an IN_REVIEW entry, the
     * same reviewer flow the studio uses. Enough distinct approvals flip the entry
     * to APPROVED; a request-changes sends it back to DRAFT and pings the author.
     * The review is attributed to the user who created the token, so the token
     * must have been minted from a signed-in account.
     */
    @Post(":type/:id/review")
    review(@Req() req: TokenReq, @Param("id") id: string, @Body() dto: AgentReviewDto) {
        requireScope(req, PERMISSIONS.CONTENT_PUBLISH);
        const reviewerId = req.apiToken.createdById;
        if (!reviewerId) {
            throw new ForbiddenException(
                "This token has no associated user to attribute the review to. Recreate it from a signed-in account, or PATCH status to APPROVED with a publish-scoped token instead.",
            );
        }
        return this.entries.recordReview(req.apiToken.workspaceId, id, reviewerId, dto.decision, dto.note);
    }

    /** Approve a published entry's pending draft (step 1 of Approve → Publish). */
    @Post(":type/:id/approve-draft")
    approveDraft(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_PUBLISH);
        return this.entries.approveDraft(req.apiToken.workspaceId, id, req.apiToken.createdById ?? undefined);
    }

    /** Discard a published entry's pending draft and revert to the live version. */
    @Post(":type/:id/discard-draft")
    discardDraft(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_UPDATE);
        return this.entries.discardDraft(req.apiToken.workspaceId, id);
    }

    @Delete(":type/:id")
    remove(@Req() req: TokenReq, @Param("id") id: string) {
        requireScope(req, PERMISSIONS.CONTENT_DELETE);
        return this.entries.remove(req.apiToken.workspaceId, id);
    }
}
