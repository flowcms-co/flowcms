import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from "class-validator";
import { PERMISSIONS } from "@flowcms/shared";
import { CurrentUser, RequirePermissions } from "../auth/decorators";
import type { AuthUser } from "../auth/types";
import { FeatureGuard, RequireFeature } from "../license/feature.guard";
import { LicenseService } from "../license/license.service";
import { SeoService } from "./seo.service";
import { isFetchPrefix } from "./polite";
import { MAX_LINKS_LIMIT } from "./link-settings";

export const FETCH_PREFIX_RULE = "The audit fetch prefix must start with /, use only letters, digits, dots, dashes, underscores and slashes, and have no trailing slash, query string or spaces.";

class SuggestMetaDto {
    @IsString() path!: string;
    @IsString() title!: string;
    @IsOptional() @IsString() description?: string;
}

class SuggestSchemaDto {
    @IsString() path!: string;
    @IsString() title!: string;
    @IsOptional() @IsString() description?: string;
    @IsOptional() @IsString() body?: string;
    @IsOptional() @IsIn(["auto", "faq"]) kind?: "auto" | "faq";
}

class LearningDto {
    @IsIn(["meta", "schema"]) kind!: "meta" | "schema";
    @IsString() path!: string;
    @IsObject() after!: { title?: string; description?: string; type?: string };
}

class ConnectorDto {
    @IsOptional() @IsString() key?: string;
    @IsOptional() @IsString() login?: string;
    @IsOptional() @IsString() password?: string;
    @IsOptional() @IsString() baseUrl?: string;
    @IsOptional() @IsString() preset?: string;
    @IsOptional() @IsObject() fieldMap?: any;
}

class KeywordResearchDto {
    @IsArray() @IsString({ each: true }) terms!: string[];
}

class GenerateFileDto {
    @IsIn(["llms", "robots", "sitemap"]) kind!: "llms" | "robots" | "sitemap";
}

class FetchPrefixDto {
    @IsOptional() @IsString() prefix?: string;
}

const trimmed = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class BulkLink {
    @IsString() @MaxLength(64) targetId!: string;
    @Transform(trimmed) @IsString() @IsNotEmpty() @MaxLength(200) anchor!: string;
}

export class ApplyLinksDto {
    @IsString() @MaxLength(64) sourceId!: string;
    @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => BulkLink) links!: BulkLink[];
}

class DismissLinkDto {
    @IsString() @MaxLength(64) sourceId!: string;
    @IsString() @MaxLength(64) targetId!: string;
}

class LinkSettingsDto {
    @IsOptional() @IsBoolean() weeklyEmail?: boolean;
    @IsBoolean() enabled!: boolean;
    @IsInt() @Min(1) @Max(MAX_LINKS_LIMIT) maxLinks!: number;
    @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) neverIds!: string[];
    @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) neverPaths!: string[];
}

export class ApplyLinkDto {
    @IsString() @MaxLength(64) sourceId!: string;
    @IsString() @MaxLength(64) targetId!: string;
    @Transform(trimmed) @IsString() @IsNotEmpty() @MaxLength(200) anchor!: string;
}

@Controller("seo")
@RequirePermissions(PERMISSIONS.SEO_READ)
export class SeoController {
    constructor(private readonly seo: SeoService, private readonly license: LicenseService) {}

    @Get("summary")
    summary(@CurrentUser() user: AuthUser, @Query("days") days?: string) {
        const n = Math.min(Math.max(Number(days) || 30, 1), 365);
        return this.seo.summary(user.workspaceId, n);
    }

    /** The one canonical FlowCMS SEO Score (Visibility + Technical + Speed) shown everywhere. */
    @Get("score")
    score(@CurrentUser() user: AuthUser) {
        return this.seo.score(user.workspaceId);
    }

    @Get("keywords")
    keywords(@CurrentUser() user: AuthUser) {
        return this.seo.keywords(user.workspaceId);
    }

    @Get("top-pages")
    topPages(@CurrentUser() user: AuthUser) {
        return this.seo.topPages(user.workspaceId);
    }

    @Get("backlinks")
    backlinks(@CurrentUser() user: AuthUser) {
        return this.seo.backlinks(user.workspaceId);
    }

    @Get("cannibalization")
    cannibalization(@CurrentUser() user: AuthUser) {
        return this.seo.cannibalization(user.workspaceId);
    }

    @Get("clusters")
    clusters(@CurrentUser() user: AuthUser) {
        return this.seo.clusters(user.workspaceId);
    }

    /** The Link Assist target index (Enterprise `link_assist`). Express adds the ETag, so a repeat load is a 304. */
    @Get("link-targets")
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    linkTargets(@CurrentUser() user: AuthUser) {
        return this.seo.linkTargets(user.workspaceId);
    }

    /** The finder is Community. The Enterprise never-link list and density apply only with `link_assist`. */
    @Get("internal-links")
    async internalLinks(@CurrentUser() user: AuthUser) {
        return this.seo.internalLinks(user.workspaceId, await this.license.has("link_assist"));
    }

    /** Just the counts of the same (cached) result, for the Overview card. */
    @Get("internal-links/count")
    async internalLinksCount(@CurrentUser() user: AuthUser) {
        return this.seo.internalLinksCount(user.workspaceId, await this.license.has("link_assist"));
    }

    /** Link Assist settings. Anyone with SEO read sees them; saving needs `link_assist`. */
    @Get("link-assist/settings")
    linkSettings(@CurrentUser() user: AuthUser) {
        return this.seo.linkSettings(user.workspaceId);
    }

    @Put("link-assist/settings")
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    saveLinkSettings(@CurrentUser() user: AuthUser, @Body() dto: LinkSettingsDto) {
        return this.seo.saveLinkSettings(user.workspaceId, dto);
    }

    @Post("internal-links/apply")
    @RequirePermissions(PERMISSIONS.CONTENT_UPDATE)
    applyInternalLink(@CurrentUser() user: AuthUser, @Body() dto: ApplyLinkDto) {
        return this.seo.applyInternalLink(user.workspaceId, user.id, dto, { role: user.role, permissions: user.role.permissions });
    }

    /** Many links on one page in one draft save (Enterprise `link_assist`). */
    @Post("internal-links/apply-many")
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    @RequirePermissions(PERMISSIONS.CONTENT_UPDATE)
    applyInternalLinks(@CurrentUser() user: AuthUser, @Body() dto: ApplyLinksDto) {
        return this.seo.applyInternalLinks(user.workspaceId, user.id, dto, { role: user.role, permissions: user.role.permissions });
    }

    /** Never offer this link again, in the page, the finder or the weekly email (Enterprise `link_assist`). */
    @Post("internal-links/dismiss")
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    dismissLink(@CurrentUser() user: AuthUser, @Body() dto: DismissLinkDto) {
        return this.seo.dismissLink(user.workspaceId, dto.sourceId, dto.targetId);
    }

    @Post("internal-links/restore")
    @UseGuards(FeatureGuard)
    @RequireFeature("link_assist")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    restoreLink(@CurrentUser() user: AuthUser, @Body() dto: DismissLinkDto) {
        return this.seo.restoreLink(user.workspaceId, dto.sourceId, dto.targetId);
    }

    @Get("audit")
    audit(@CurrentUser() user: AuthUser, @Query("refresh") refresh?: string) {
        return this.seo.crawl(user.workspaceId, refresh === "1" || refresh === "true");
    }

    @Get("vitals")
    vitals(@CurrentUser() user: AuthUser, @Query("refresh") refresh?: string) {
        return this.seo.vitals(user.workspaceId, refresh === "1" || refresh === "true");
    }

    @Post("suggest-meta")
    @RequirePermissions(PERMISSIONS.AI_USE)
    suggestMeta(@CurrentUser() user: AuthUser, @Body() dto: SuggestMetaDto) {
        return this.seo.suggestMeta(user.workspaceId, user.id, {
            path: dto.path,
            title: dto.title,
            description: dto.description ?? "",
        });
    }

    @Post("suggest-schema")
    @RequirePermissions(PERMISSIONS.AI_USE)
    suggestSchema(@CurrentUser() user: AuthUser, @Body() dto: SuggestSchemaDto) {
        return this.seo.suggestSchema(user.workspaceId, user.id, {
            path: dto.path,
            title: dto.title,
            description: dto.description,
            body: dto.body,
            kind: dto.kind,
        });
    }

    @Post("learning")
    @RequirePermissions(PERMISSIONS.KNOWLEDGE_MANAGE)
    learning(@CurrentUser() user: AuthUser, @Body() dto: LearningDto) {
        return this.seo.recordLearning(user.workspaceId, { kind: dto.kind, path: dto.path, after: dto.after });
    }

    @Post("learning/refine")
    @RequirePermissions(PERMISSIONS.KNOWLEDGE_MANAGE)
    refine(@CurrentUser() user: AuthUser) {
        return this.seo.refineMemory(user.workspaceId, user.id);
    }

    // ─── BYO-key connectors ─────────────────────────────────────────────────

    @Get("connectors")
    connectors(@CurrentUser() user: AuthUser) {
        return this.seo.connectors(user.workspaceId);
    }

    @Post("connect/:provider")
    @RequirePermissions(PERMISSIONS.INTEGRATIONS_MANAGE)
    connect(@CurrentUser() user: AuthUser, @Param("provider") provider: "pagespeed" | "keyword_data" | "backlinks", @Body() dto: ConnectorDto) {
        return this.seo.connectConnector(user.workspaceId, user.id, provider, dto);
    }

    @Delete("connect/:provider")
    @RequirePermissions(PERMISSIONS.INTEGRATIONS_MANAGE)
    disconnect(@CurrentUser() user: AuthUser, @Param("provider") provider: "pagespeed" | "keyword_data" | "backlinks") {
        return this.seo.disconnectConnector(user.workspaceId, provider);
    }

    @Post("keyword-research")
    keywordResearch(@CurrentUser() user: AuthUser, @Body() dto: KeywordResearchDto) {
        return this.seo.keywordResearch(user.workspaceId, dto.terms);
    }

    // ─── AEO probe ──────────────────────────────────────────────────────────

    @Get("aeo")
    aeoGet(@CurrentUser() user: AuthUser) {
        return this.seo.aeoGet(user.workspaceId);
    }

    @Post("aeo")
    @RequirePermissions(PERMISSIONS.AI_USE)
    aeoProbe(@CurrentUser() user: AuthUser) {
        return this.seo.aeoProbe(user.workspaceId, user.id);
    }

    /** Test the audit fetch prefix (the stored one, or a candidate before saving). */
    @Post("fetch-prefix/test")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    testFetchPrefix(@CurrentUser() user: AuthUser, @Body() dto: FetchPrefixDto) {
        const candidate = dto.prefix?.trim();
        if (candidate && !isFetchPrefix(candidate)) throw new BadRequestException(FETCH_PREFIX_RULE);
        return this.seo.testFetchPrefix(user.workspaceId, candidate || undefined);
    }

    @Post("generate-file")
    @RequirePermissions(PERMISSIONS.AI_USE)
    generateFile(@CurrentUser() user: AuthUser, @Body() dto: GenerateFileDto) {
        return this.seo.generateFile(user.workspaceId, user.id, dto.kind);
    }
}
