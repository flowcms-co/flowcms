import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Type } from "class-transformer";
import { IsArray, IsBoolean, IsInt, IsNumber, IsObject, IsOptional, IsString, Max, Min, ValidateNested } from "class-validator";
import { mergeBands, PERMISSIONS } from "@flowcms/shared";
import { CurrentUser, RequirePermissions } from "../../auth/decorators";
import type { AuthUser } from "../../auth/types";
import { FeatureGuard, RequireFeature } from "../../license/feature.guard";
import { LicenseService } from "../../license/license.service";
import { JobsService } from "../../jobs/jobs.service";
import { SimilarityService } from "./similarity.service";

export class BandsDto {
    @IsOptional() @IsNumber() @Min(0) @Max(1) greenMean?: number;
    @IsOptional() @IsNumber() @Min(0) @Max(1) redMean?: number;
    @IsOptional() @IsInt() @Min(0) greenWords?: number;
    @IsOptional() @IsInt() @Min(0) redWords?: number;
}

export class RuleDto {
    @IsString() contentTypeApiId!: string;
    @IsOptional() @IsString() groupByField?: string;
    @IsOptional() @IsString() hubField?: string;
    @IsOptional() @IsString() pathPrefix?: string;
    @IsArray() @IsString({ each: true }) maskFields!: string[];
    @IsArray() @IsString({ each: true }) excludeFields!: string[];
    @IsOptional() @IsBoolean() includeDrafts?: boolean;
    @IsOptional() @ValidateNested() @Type(() => BandsDto) bands?: BandsDto;
}

export class CheckDto {
    @IsObject() data!: Record<string, unknown>;
}

const KEY = /^[a-z0-9-]{1,64}$/;

/** Bands merged over the defaults must still make sense: green is stricter than red. */
export function checkBands(b: BandsDto | undefined) {
    const m = mergeBands(b);
    if (m.greenMean > m.redMean) throw new BadRequestException("The green overlap limit can't be above the red one.");
    if (m.redWords > m.greenWords) throw new BadRequestException("The red unique-words limit can't be above the green one.");
}

/** Repeated-text scores per cluster of pages. Scan and read are Community; editing rules is `similarity_meter`. */
@Controller("seo/similarity")
@RequirePermissions(PERMISSIONS.SEO_READ)
export class SimilarityController {
    constructor(private readonly similarity: SimilarityService, private readonly jobs: JobsService, private readonly license: LicenseService) {}

    @Get()
    async latest(@CurrentUser() user: AuthUser) {
        return this.similarity.latest(user.workspaceId, await this.license.has("similarity_meter"));
    }

    @Get("history")
    @UseGuards(FeatureGuard)
    @RequireFeature("similarity_meter")
    history(@CurrentUser() user: AuthUser, @Query("rule") rule?: string) {
        if (!rule) throw new BadRequestException("Say which rule: ?rule=<key>.");
        return this.similarity.history(user.workspaceId, rule);
    }

    /** Each clustered page's stored figure, for lists (Content Quality, Quick Suggestions). Community. */
    @Get("pages")
    pages(@CurrentUser() user: AuthUser) {
        return this.similarity.pages(user.workspaceId);
    }

    /** The editor badge. The closest page and shared passages need `similarity_meter`; the number and band do not. */
    @Get("page/:entryId")
    async page(@CurrentUser() user: AuthUser, @Param("entryId") entryId: string) {
        return this.similarity.pageView(user.workspaceId, entryId, await this.license.has("similarity_meter"));
    }

    /** The same, for the open draft (`data` over the saved copy), so editing shows its effect without a rescan. */
    @Post("page/:entryId/check")
    async check(@CurrentUser() user: AuthUser, @Param("entryId") entryId: string, @Body() dto: CheckDto) {
        return this.similarity.pageView(user.workspaceId, entryId, await this.license.has("similarity_meter"), dto.data);
    }

    @Post("scan")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    scan(@CurrentUser() user: AuthUser) {
        return this.jobs.enqueue(user.workspaceId, user.id, "seo.similarityScan", "Scan page similarity", {});
    }

    @Get("rules")
    rules(@CurrentUser() user: AuthUser) {
        return this.similarity.rules(user.workspaceId);
    }

    @Put("rules/:key")
    @UseGuards(FeatureGuard)
    @RequireFeature("similarity_meter")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    put(@CurrentUser() user: AuthUser, @Param("key") key: string, @Body() dto: RuleDto) {
        if (!KEY.test(key)) throw new BadRequestException("The rule key must be 1 to 64 characters: lowercase letters, digits and dashes.");
        checkBands(dto.bands);
        return this.similarity.upsertRule(user.workspaceId, key, { ...dto, groupByField: dto.groupByField ?? "", includeDrafts: dto.includeDrafts ?? true });
    }

    @Delete("rules/:key")
    @UseGuards(FeatureGuard)
    @RequireFeature("similarity_meter")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    remove(@CurrentUser() user: AuthUser, @Param("key") key: string) {
        return this.similarity.deleteRule(user.workspaceId, key);
    }
}
